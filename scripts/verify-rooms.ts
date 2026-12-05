#!/usr/bin/env bun
/**
 * Check a running rooms host from outside, the way a game uses it (D26, D27).
 *
 *   bun scripts/verify-rooms.ts                          # https://rooms.dev.tosijs.net
 *   bun scripts/verify-rooms.ts http://127.0.0.1:5101    # any rooms host
 *
 * `/health` proves the right executable answers; this proves it works through
 * whatever is in front of it (TLS and Caddy's WebSocket upgrade on the
 * preview box): two guests are minted, one makes a room and the other joins
 * it with the room's code, both connect over the socket, a message goes each
 * way, a guest who is not a member is refused, and closing the room ends
 * both connections. The room is closed whatever happens, so a run leaves
 * nothing behind but two expired guest tokens. `deploy-rooms-host.ts --go`
 * runs it after the health check; exit 0 means every step passed.
 *
 * It spends 1 of the 20 rooms an hour one address may make.
 */
const base = (process.argv[2] ?? 'https://rooms.dev.tosijs.net').replace(/\/$/, '')
const STEP_MS = 10_000
// For the test that runs this against an in-process host, whose rate limits
// it shares (behind Caddy the header is replaced, so it changes nothing).
const forwarded = process.env.VERIFY_ROOMS_FORWARDED_FOR
const headers = (token?: string): Record<string, string> => ({
  'Content-Type': 'application/json',
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
  ...(forwarded ? { 'X-Forwarded-For': forwarded } : {}),
})

type Message = Record<string, unknown>
const within = <T>(what: string, p: Promise<T>): Promise<T> =>
  Promise.race([p, new Promise<T>((_, fail) => setTimeout(() => fail(new Error(`${what}: no answer in ${STEP_MS / 1000}s`)), STEP_MS))])

async function call(method: string, path: string, token?: string, body?: unknown): Promise<{ status: number; data: any }> {
  const res = await fetch(`${base}${path}`, { method, headers: headers(token), ...(body ? { body: JSON.stringify(body) } : {}) })
  const text = await res.text()
  let data: unknown = text
  try {
    data = JSON.parse(text)
  } catch {
    // not JSON: kept as text for the message
  }
  return { status: res.status, data }
}

function expect(ok: boolean, what: string, got?: unknown): void {
  if (!ok) throw new Error(`${what}${got === undefined ? '' : ` (got ${JSON.stringify(got).slice(0, 200)})`}`)
  console.log(`  ok  ${what}`)
}

interface Client {
  next(type: string): Promise<Message>
  send(message: unknown): void
  closed: Promise<number>
  close(): void
}

function connect(token: string, room: string): Promise<Client> {
  return new Promise((ready, fail) => {
    const ws = new WebSocket(`${base.replace(/^http/, 'ws')}/rooms`)
    const seen: Message[] = []
    const waiting: Array<{ type: string; done: (m: Message) => void }> = []
    const closed = new Promise<number>((done) => ws.addEventListener('close', (e) => done(e.code)))
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(String(e.data)) as Message
      const i = waiting.findIndex((w) => w.type === m.type)
      if (i >= 0) waiting.splice(i, 1)[0].done(m)
      else seen.push(m)
    })
    ws.addEventListener('error', () => fail(new Error(`could not open ${base.replace(/^http/, 'ws')}/rooms`)))
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({ type: 'join', room, token }))
      ready({
        next: (type) => {
          const i = seen.findIndex((m) => m.type === type)
          if (i >= 0) return Promise.resolve(seen.splice(i, 1)[0])
          return within(`a "${type}" message`, new Promise<Message>((done) => waiting.push({ type, done })))
        },
        send: (m) => ws.send(JSON.stringify(m)),
        closed,
        close: () => ws.close(),
      })
    })
  })
}

async function main(): Promise<void> {
  console.log(`verifying the rooms host at ${base}`)
  const health = await call('GET', '/health')
  expect(health.status === 200 && health.data?.service === 'tosijs-rooms', `health answers (commit ${health.data?.commit})`, health.data)

  const guest = async (name: string) => {
    const r = await call('POST', '/guest', undefined, { name })
    expect(r.status === 201 && typeof r.data?.token === 'string', `a guest is minted (${name})`, r.data)
    return r.data as { uid: string; token: string }
  }
  const a = await guest('verify a')
  const b = await guest('verify b')
  const c = await guest('verify c')

  const made = await call('POST', '/room', a.token, { maxMembers: 2 })
  expect(made.status === 201 && typeof made.data?.id === 'string', 'a room is made', made.data)
  const room = made.data as { id: string; code: string }
  const sockets: Client[] = []
  try {
    const joined = await call('PUT', '/room', b.token, { id: room.id, code: room.code })
    expect(joined.status === 200, 'the second guest joins with the code', joined.data)

    const sa = await within('connecting', connect(a.token, room.id))
    sockets.push(sa)
    expect((await sa.next('joined')).you === a.uid, 'the creator is connected')
    const sb = await within('connecting', connect(b.token, room.id))
    sockets.push(sb)
    const members = (await sb.next('joined')).members as string[]
    expect(members?.length === 2 && members.includes(a.uid) && members.includes(b.uid), 'the second guest is connected, and sees both', members)
    expect((await sa.next('presence')).joined === b.uid, 'the creator sees the second guest arrive')

    sb.send({ type: 'send', data: { ping: 1 } })
    const toA = await sa.next('message')
    expect(toA.from === b.uid && (toA.data as Message)?.ping === 1, 'a message reaches the creator', toA)
    sa.send({ type: 'send', data: 'pong' })
    const toB = await sb.next('message')
    expect(toB.from === a.uid && toB.data === 'pong', 'and one comes back', toB)

    const outsider = await within('connecting', connect(c.token, room.id))
    sockets.push(outsider)
    expect((await outsider.next('refused')).type === 'refused', 'a guest who is not a member is refused')

    const closedRoom = await call('DELETE', `/room?id=${encodeURIComponent(room.id)}`, a.token)
    expect(closedRoom.status === 200, 'the creator closes the room', closedRoom.data)
    room.id = ''
    const codes = await within('the connections ending', Promise.all([sa.closed, sb.closed]))
    expect(codes.every((code) => code >= 4000), `closing it ends both connections (${codes.join(', ')})`, codes)
  } finally {
    for (const s of sockets) s.close()
    if (room.id) await call('DELETE', `/room?id=${encodeURIComponent(room.id)}`, a.token).catch(() => undefined)
  }
}

main().then(
  () => {
    console.log('rooms host verified')
    process.exit(0)
  },
  (e) => {
    console.error(`FAILED: ${e instanceof Error ? e.message : e}`)
    process.exit(1)
  }
)
