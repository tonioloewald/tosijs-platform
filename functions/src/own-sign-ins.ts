/**
 * The ways a person signs in, as they manage them (D34, #5035), through
 * `/signin`. A sign-in is a way to act as its person, so who may add, remove or
 * authorise one is decided here and nowhere else:
 *
 *   { action: "sign-ins" }              → { signIns: [{ id, how, address?, device?, since, current, authorised? }] }
 *   { action: "unlink", email | signIn } → { unlinked: true }
 *   { action: "authorise", signIn }     → { authorised: true }
 *   { action: "withdraw", signIn }      → { withdrawn: true }
 *
 * and adding one, `verify` with `link: true` (signin.ts), which calls `link`.
 *
 * - **Never automatic, never a move.** An address is added only by proving it,
 *   from a session that asked to. One that is somebody's already is refused
 *   (409 `address-taken`) whoever they are: no joining by a matching address.
 * - **Not from a paired device,** or an agent's token. A phished pairing could
 *   otherwise let itself back in after it was found out.
 * - **A weaker sign-in can't remove a stronger one.** Somebody who takes over an
 *   old address you once attached must not be able to shut you out.
 * - **Someone who can use a role from this session** must also have signed in
 *   within the last few minutes. Asked only then: asked of someone whose role
 *   this session can't see, it would say there was one (D35), and what they add
 *   gets no more than the session already has.
 * - **An added sign-in reaches what the person holds and their weak roles.**
 *   Strong ones need it authorised, from a sign-in that is, or, when none is
 *   yet, from the strongest there is.
 *
 * A session that is none of the owner's but as strong as theirs (a second
 * Google account, taken over) can tell from a refusal here that another
 * sign-in is protected. It can't do anything about it.
 */
import type { Handler } from './http'
import type { DataStore } from './datastore'
import type { IdentityProvider } from './identity'
import { signInOf, type UserRoles } from './collections/roles'
import { atLeast, levelOfAccount, type SignInLevel } from './auth/sign-in-level'
import type { Act } from './auth/requirements'
import { addLinkedSignIn, forgetSignIn, personOf, setAuthorised, signInRecords, withPerson } from './persons'
import { forgetAccountPairings } from './pairing'
import { recordSessionsEnded } from './sessions-ended'
import { refusedAct } from './requirements'
import { fail } from './errors'
import { log } from './log'

type Res = Parameters<Handler>[1]

export const OWN_SIGN_IN_ACTIONS = ['sign-ins', 'unlink', 'authorise', 'withdraw']

export interface OwnSignInDeps {
  store: Pick<DataStore, 'transaction' | 'query' | 'delete' | 'get' | 'set'>
  identity: () => IdentityProvider
  now?: () => number
  /** What an unfit sign-in is told (signin.ts NOT_THIS_SIGNIN). */
  refusal: string
}

/** `ada@example.org` → `a…@example.org`: enough to know one's own by. */
export const masked = (email: string): string => email.replace(/^(.)[^@]*@/, '$1…@')

const HOW: Record<string, string> = { 'google.com': 'Google', 'apple.com': 'Apple', 'microsoft.com': 'Microsoft', 'github.com': 'GitHub', phone: 'phone' }

const STRONGER = 'that sign-in is stronger than this one: sign in with it, or with one as strong, to change it'

export function ownSignIns(deps: OwnSignInDeps) {
  const { store } = deps
  const clock = () => (deps.now ?? Date.now)()

  /**
   * The caller's uid when this session may change how its person signs in, or
   * null with the answer already sent.
   */
  const mayManage = (who: UserRoles, res: Res, act: Act | null): string | null => {
    const uid = who.principal?.uid
    if (!uid) {
      fail(res, 401, 'unauthenticated', 'sign in first')
      return null
    }
    if (who.token || !atLeast(signInOf(who).level, 'basic')) {
      log.info(`signin: ${who.token ? "an agent's token" : `a sign-in at ${signInOf(who).level}`} was refused for account ${uid}`)
      fail(res, 403, 'forbidden', deps.refusal)
      return null
    }
    // Changing one's sign-ins needs a fresh one only of someone whose role this
    // session can use (`_id`: principal.ts leaves none otherwise). Authorising
    // needs it of everyone, so its refusal tells nobody that a role is there.
    if (act === 'change-sign-ins' ? who._id !== undefined && refusedAct(res, act, who) : act !== null && refusedAct(res, act, who)) return null
    return uid
  }

  /** The caller's sign-ins with what Firebase says of each account. */
  const mine = async (uid: string) => {
    const person = await personOf(store, uid)
    const records = person ? await signInRecords(store, person) : []
    const provider = deps.identity()
    return Promise.all(
      records.map(async (record) => {
        const account = (await provider.describe?.(record.uid)) ?? null
        const level: SignInLevel = record.paired ? 'paired' : levelOfAccount(account ?? { providers: [] })
        return { ...record, person, account, level }
      })
    )
  }

  /** Before spending a code, and again after: may this session add a way in? */
  const mayLink = (who: UserRoles, res: Res): string | null => mayManage(who, res, 'change-sign-ins')

  /**
   * The address is proven, and `account` is its Firebase user: add it to the
   * caller's person. `asked`: when the request came, so one from a session that
   * ended while it ran adds nothing.
   */
  const link = async (res: Res, who: UserRoles, account: string, asked: number): Promise<void> => {
    const from = who.principal?.uid as string
    await withPerson(store, who)
    const outcome = await addLinkedSignIn(store, { from, provenAt: asked, uid: account })
    if (outcome.status === 'taken') {
      log.info(`signin: account ${from} proved an address that is somebody else's sign-in; nothing changed`)
      fail(res, 409, 'address-taken', 'that address already signs in to another account')
      return
    }
    if (outcome.status === 'ended') {
      fail(res, 401, 'unauthenticated', 'this session ended: sign in again')
      return
    }
    log.info(`signin: ${outcome.status === 'already' ? 'already linked' : 'linked'}: sign-in ${account}, by ${from}`)
    res.status(200).json({ linked: true })
  }

  /**
   * End a sign-in for good: its sessions, its account and its place on the
   * person. The end is recorded first, so what it could do stops even if the
   * provider then fails; asking again finishes the rest.
   */
  const remove = async (uid: string): Promise<void> => {
    const provider = deps.identity() as Required<Pick<IdentityProvider, 'endSessions' | 'deleteUser'>>
    await recordSessionsEnded(store, uid, clock())
    await provider.endSessions(uid)
    await forgetAccountPairings(store, uid)
    await provider.deleteUser(uid)
    await forgetSignIn(store, uid)
  }

  /**
   * An address's holder has just taken its account over from whoever made it
   * without proving the address (identity.ts signInByEmail). Its maker may have
   * other ways into the same person since (#5063, #5035), which ending that
   * account's sessions doesn't reach:
   *
   * - **An address they did prove:** the person is theirs. The account leaves
   *   it, and its holder starts with nothing, as anyone new does. Neither gets
   *   what is the other's.
   * - **Only devices they paired:** those go, and the account keeps its person,
   *   as it did before a paired device was a sign-in of its own.
   */
  const takenOver = async (uid: string): Promise<void> => {
    const person = await personOf(store, uid)
    if (!person) return
    const others = (await signInRecords(store, person)).filter((s) => s.uid !== uid)
    if (others.some((s) => !s.paired)) {
      await forgetSignIn(store, uid)
      log.info(`signin: account ${uid} was taken over by its address's holder, and left the person whose other sign-in is proven`)
      return
    }
    for (const { uid: device } of others) await recordSessionsEnded(store, device, clock())
    for (const { uid: device } of others) await remove(device)
    if (others.length) log.info(`signin: account ${uid} was taken over by its address's holder: ${others.length} devices paired to it are removed`)
  }

  const act = async (res: Res, action: string, who: UserRoles, body: Record<string, unknown>, normalise: (email: unknown) => string | null): Promise<void> => {
    const provider = deps.identity()
    if (!provider.describe || !provider.endSessions || !provider.deleteUser) {
      fail(res, 404, 'not-found', 'managing sign-ins is not available on this host')
      return
    }

    if (action === 'sign-ins') {
      const uid = mayManage(who, res, null)
      if (!uid) return
      const all = await mine(uid)
      // Whether one is authorised is shown only by one that is: to another it would say there is a role (D35).
      const shows = all.some((s) => s.uid === uid && s.authorised)
      res.status(200).json({
        signIns: all.map((s) => ({
          id: s.uid,
          how: s.paired ? 'paired device' : (HOW[s.account?.providers.find((p) => HOW[p]) ?? ''] ?? 'email'),
          ...(s.account?.email && !s.paired ? { address: masked(s.account.email) } : {}),
          ...(s.device ? { device: s.device } : {}),
          since: s.since,
          current: s.uid === uid,
          ...(shows ? { authorised: s.authorised } : {}),
        })),
      })
      return
    }

    const uid = mayManage(who, res, action === 'unlink' ? 'change-sign-ins' : 'authorise-sign-in')
    if (!uid) return
    const all = await mine(uid)
    const me = all.find((s) => s.uid === uid)
    const address = action === 'unlink' && body.signIn === undefined ? normalise(body.email) : null
    if (address === null && typeof body.signIn !== 'string') {
      fail(res, 400, 'bad-request', action === 'unlink' ? 'email, or signIn: the id "sign-ins" gave' : 'signIn: the id "sign-ins" gave')
      return
    }
    const target = all.find((s) => (address === null ? s.uid === body.signIn : !s.paired && normalise(s.account?.email) === address))
    if (!me || !target) {
      fail(res, 404, 'not-found', 'you have no such sign-in')
      return
    }

    if (action === 'unlink') {
      if (target.uid === uid) {
        fail(res, 409, 'conflict', "that is how you're signed in now: sign in another way to remove it")
        return
      }
      // The caller's own isn't a paired one, so it is always left as a way in.
      if (!target.paired && (!atLeast(signInOf(who).level, target.level) || (target.authorised && !me.authorised))) {
        fail(res, 403, 'forbidden', STRONGER)
        return
      }
      await remove(target.uid)
      log.info(`signin: sign-in ${target.uid} removed by ${uid}`)
      res.status(200).json({ unlinked: true })
      return
    }

    // By one that is authorised; or, when none is yet, by the strongest there is
    // (D34). The act needs a provider sign-in, which nothing an account shows
    // here outranks; a passkey will (#5039).
    if (!me.authorised && !(action === 'authorise' && !all.some((s) => s.authorised))) {
      log.info(`signin: ${action} refused for account ${uid}: it is not authorised itself`)
      fail(res, 403, 'forbidden', deps.refusal)
      return
    }
    if (target.paired) {
      fail(res, 409, 'conflict', "a paired device can't be authorised: sign in on it yourself")
      return
    }
    if (!(await setAuthorised(store, target.person as string, target.uid, action === 'authorise', clock()))) {
      fail(res, 409, 'conflict', 'that is the only one authorised: authorise another first')
      return
    }
    log.info(`signin: sign-in ${target.uid} ${action === 'authorise' ? 'authorised' : 'withdrawn'} by ${uid}`)
    res.status(200).json(action === 'authorise' ? { authorised: true } : { withdrawn: true })
  }

  return { act, link, mayLink, takenOver }
}
