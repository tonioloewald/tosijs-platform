/**
 * The test email sender keeps a message only while the code in it is good
 * (#5171).
 *
 * Until #5171 it kept every message in `system:outbox` for good: the address
 * and the code together. Nothing removed them, not even deleting the account,
 * and anyone can make the host keep one, since `/signin`'s `send` is public.
 *
 * Run: cd functions && bun test src/email.test.ts
 */
import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'fs'
import { join } from 'path'
import { MemoryStore } from './collections/store'
import { OUTBOX_COLLECTION, OUTBOX_KEEP_MS, sweepOutbox, testEmailSender } from './email'
import { CODE_TTL_MS } from './signin'

const message = (to: string) => ({ to, subject: 'Your code', text: 'Your code is 123456' })
const outbox = async (store: MemoryStore) =>
  (await store.query(OUTBOX_COLLECTION, { orderBy: '~' })).map((doc) => doc.data.to)

describe('the test sender keeps a message only while its code is good (#5171)', () => {
  test('longer than a sign-in code lasts, so a tester can read it, and not much longer', () => {
    expect(OUTBOX_KEEP_MS).toBeGreaterThan(CODE_TTL_MS)
    expect(OUTBOX_KEEP_MS).toBeLessThanOrEqual(60 * 60_000)
  })

  test('each message carries a Date, expireAt, for the datastore to delete it by', async () => {
    // What the sender hands the store. Firestore keeps a Date as a timestamp,
    // which its TTL policy needs; MemoryStore and SQLite keep its string.
    const store = new MemoryStore()
    const written: Record<string, unknown>[] = []
    const watching = {
      query: store.query.bind(store),
      delete: store.delete.bind(store),
      set: async (path: string, data: Record<string, unknown>) => {
        written.push(data)
        await store.set(path, data)
      },
    }
    const when = new Date('2026-12-19T10:00:00.000Z')
    await testEmailSender(watching, () => when).send(message('ada@example.test'))
    expect(written).toHaveLength(1)
    expect(written[0].at).toBe(when.toJSON())
    expect(written[0].expireAt).toBeInstanceOf(Date)
    expect((written[0].expireAt as Date).getTime()).toBe(when.getTime() + OUTBOX_KEEP_MS)
  })

  test("a send deletes the messages past their time, and keeps the ones a tester may still need", async () => {
    const store = new MemoryStore()
    let now = Date.parse('2026-12-19T10:00:00.000Z')
    const sender = testEmailSender(store, () => new Date(now))
    await sender.send(message('old@example.test'))
    now += 60_000
    await sender.send(message('recent@example.test'))
    now += OUTBOX_KEEP_MS
    await sender.send(message('new@example.test'))
    // old is 16 minutes old and gone; recent is exactly OUTBOX_KEEP_MS old and stays until the next send.
    expect((await outbox(store)).sort()).toEqual(['new@example.test', 'recent@example.test'])
  })

  test('messages kept before #5171, which have no expireAt, go too', async () => {
    const store = new MemoryStore()
    await store.set(`${OUTBOX_COLLECTION}/legacy`, { ...message('legacy@example.test'), at: '2026-12-01T00:00:00.000Z', sender: 'test' })
    expect(await sweepOutbox(store, new Date('2026-12-19T10:00:00.000Z'))).toBe(1)
    expect(await outbox(store)).toEqual([])
  })

  test('a sweep that fails never stops the code being sent', async () => {
    const store = new MemoryStore()
    const failing = {
      set: store.set.bind(store),
      delete: store.delete.bind(store),
      query: async () => {
        throw new Error('the datastore is down')
      },
    }
    await testEmailSender(failing).send(message('ada@example.test'))
    expect(await outbox(store)).toEqual(['ada@example.test'])
  })

  test("Firestore deletes them on its own too: firestore.indexes.json has a TTL policy on system:outbox's expireAt", () => {
    const indexes = JSON.parse(readFileSync(join(import.meta.dir, '..', '..', 'firestore.indexes.json'), 'utf-8'))
    expect(indexes.fieldOverrides).toContainEqual({ collectionGroup: OUTBOX_COLLECTION, fieldPath: 'expireAt', ttl: true, indexes: [] })
  })
})
