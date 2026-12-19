/**
 * The email port (#4840): how the host sends a message, such as a sign-in code.
 *
 * The provider is chosen later (the owner, 2026-12-05). Until then a host
 * names its sender in its functions/.env.<alias>:
 *
 *   EMAIL_SENDER=test   messages go to `system:outbox` in the host's database,
 *                       for whoever holds the datastore to read
 *                       (scripts/read-outbox.js), and only for as long as the
 *                       code in one is good (OUTBOX_KEEP_MS). Fine for a sandbox
 *                       or a host still being built. Not for real users: anyone
 *                       with the datastore can read their codes, and anyone at
 *                       all can make the host keep an address for a while.
 *
 * Unset, the host sends nothing, and email sign-in answers that it is not set
 * up. A real provider becomes another value here.
 */
import { randomBytes } from 'crypto'
import type { DataStore } from './datastore'
import { log } from './log'

export interface EmailMessage {
  to: string
  subject: string
  text: string
}

export interface EmailSender {
  /** Which sender, for the endpoint's answer and the logs (never a secret). */
  name: string
  send(message: EmailMessage): Promise<void>
}

export const OUTBOX_COLLECTION = 'system:outbox'

/**
 * How long the test sender keeps a message: longer than any code one carries
 * (a sign-in code is good for five minutes), so a tester can read it, and no
 * longer. Until #5171 the outbox kept every message for good, address and code
 * together, and nothing removed them, not even deleting the account.
 *
 * Two things remove a message. Each send first deletes those past their time,
 * on any datastore. And `expireAt` is a date that Firestore's TTL policy
 * (firestore.indexes.json) deletes on its own, usually within a day, so a host
 * that stops sending still ends up empty.
 */
export const OUTBOX_KEEP_MS = 15 * 60_000

/** At most this many old messages go per send, so one send stays cheap. */
const SWEEP_BATCH = 100

type OutboxStore = Pick<DataStore, 'set' | 'query' | 'delete'>

/** Delete the messages kept longer than OUTBOX_KEEP_MS. Never fails a send. */
export async function sweepOutbox(store: OutboxStore, now: Date): Promise<number> {
  try {
    const cutoff = new Date(now.getTime() - OUTBOX_KEEP_MS).toJSON()
    const old = await store.query(OUTBOX_COLLECTION, {
      orderBy: 'at asc',
      lessThan: { field: 'at', value: cutoff },
      limit: SWEEP_BATCH,
    })
    for (const doc of old) await store.delete(doc.path)
    return old.length
  } catch (e) {
    log.error(`the test email sender could not sweep ${OUTBOX_COLLECTION}: ${e instanceof Error ? e.message : String(e)}`)
    return 0
  }
}

/** Messages kept in the host's own database instead of sent, for OUTBOX_KEEP_MS. */
export function testEmailSender(store: OutboxStore, now: () => Date = () => new Date()): EmailSender {
  return {
    name: 'test',
    async send(message) {
      const when = now()
      await sweepOutbox(store, when)
      const at = when.toJSON()
      // Sortable by time, unguessable besides.
      const id = `${at.replace(/[^0-9]/g, '')}-${randomBytes(6).toString('hex')}`
      // A Date, not its string: Firestore's TTL policy acts only on a timestamp.
      // SQLite keeps the string, and the sweep above reads `at` on both.
      const expireAt = new Date(when.getTime() + OUTBOX_KEEP_MS)
      await store.set(`${OUTBOX_COLLECTION}/${id}`, { ...message, at, expireAt, sender: 'test' })
    },
  }
}

/** The sender `EMAIL_SENDER` names, or null (nothing is sent). */
export function emailSenderFrom(env: Record<string, string | undefined>, store: OutboxStore): EmailSender | null {
  const name = env.EMAIL_SENDER?.trim()
  if (!name) return null
  if (name === 'test') return testEmailSender(store)
  log.error(`EMAIL_SENDER=${JSON.stringify(name)} is not a sender this host knows (only "test" so far); sending nothing`)
  return null
}

let sender: EmailSender | null = null

export const setEmailSender = (s: EmailSender | null): EmailSender | null => {
  const previous = sender
  sender = s
  return previous
}

export const emailSender = (): EmailSender | null => sender
