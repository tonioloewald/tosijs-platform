/**
 * The email port (#4840): how the host sends a message, such as a sign-in code.
 *
 * The provider is chosen later (the owner, 2026-12-05). Until then a host
 * names its sender in its functions/.env.<alias>:
 *
 *   EMAIL_SENDER=test   messages go to `system:outbox` in the host's database,
 *                       for whoever holds the datastore to read
 *                       (scripts/read-outbox.js). Fine for a sandbox or a host
 *                       still being built. Not for real users: anyone with the
 *                       datastore can read their codes.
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

/** Messages kept in the host's own database instead of sent. */
export function testEmailSender(store: Pick<DataStore, 'set'>, now: () => Date = () => new Date()): EmailSender {
  return {
    name: 'test',
    async send(message) {
      const at = now().toJSON()
      // Sortable by time, unguessable besides.
      const id = `${at.replace(/[^0-9]/g, '')}-${randomBytes(6).toString('hex')}`
      await store.set(`${OUTBOX_COLLECTION}/${id}`, { ...message, at, sender: 'test' })
    },
  }
}

/** The sender `EMAIL_SENDER` names, or null (nothing is sent). */
export function emailSenderFrom(env: Record<string, string | undefined>, store: Pick<DataStore, 'set'>): EmailSender | null {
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
