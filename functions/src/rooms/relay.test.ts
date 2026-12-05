/**
 * The relay's rules (D26), with fake connections and a fake clock: who gets
 * in, who hears what, and the limits.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { createRelay, effectiveLimits, CLOSE, HOST_LIMITS, CONNECTION_CAPS, type AuthorizeJoin } from './relay'

// A token is the uid; "ROOM" admits ada, bob and cy.
const members: AuthorizeJoin = async (room, token) =>
  room === 'ROOM' && ['ada', 'bob', 'cy'].includes(token) ? { ok: true, uid: token } : { ok: false, reason: 'not a member of this room' }

function setup(authorizeJoin: AuthorizeJoin = members) {
  let clock = 0
  const timers: Array<() => void> = []
  const relay = createRelay({
    authorizeJoin,
    now: () => clock,
    setTimer: (fn) => timers.push(fn),
    clearTimer: () => undefined,
  })
  const connect = (address?: string) => {
    const sent: Array<Record<string, unknown>> = []
    const closes: Array<[number, string]> = []
    const handle = relay.connect({
      send: (text) => sent.push(JSON.parse(text)),
      close: (code, reason) => {
        closes.push([code, reason])
        handle.closed()
      },
      ...(address !== undefined ? { address } : {}),
    })
    return { sent, closes, handle, say: (m: unknown) => handle.receive(JSON.stringify(m)) }
  }
  const join = async (token: string, room = 'ROOM', address?: string) => {
    const c = connect(address)
    c.say({ type: 'join', room, token })
    await Promise.resolve()
    await Promise.resolve()
    return c
  }
  return { relay, connect, join, tick: (ms: number) => (clock += ms), fireTimers: () => timers.forEach((t) => t()) }
}

describe('joining', () => {
  test('a member joins and is told who is there; the others hear they arrived', async () => {
    const { join } = setup()
    const ada = await join('ada')
    const bob = await join('bob')
    expect(ada.sent).toEqual([
      { type: 'joined', room: 'ROOM', you: 'ada', members: ['ada'] },
      { type: 'presence', joined: 'bob' },
    ])
    expect(bob.sent).toEqual([{ type: 'joined', room: 'ROOM', you: 'bob', members: ['ada', 'bob'] }])
  })

  test('anyone not on the list is refused and disconnected', async () => {
    const { join, relay } = setup()
    const eve = await join('eve')
    expect(eve.sent).toEqual([{ type: 'refused', reason: 'not a member of this room' }])
    expect(eve.closes).toEqual([[CLOSE.refused, 'not a member of this room']])
    expect(relay.members('ROOM')).toEqual([])
  })

  test('a membership check that fails refuses; it never lets the caller in', async () => {
    const { join } = setup(async () => {
      throw new Error('datastore down')
    })
    const ada = await join('ada')
    expect(ada.closes[0][0]).toBe(CLOSE.refused)
  })

  test('the first message must be a join', () => {
    const { connect } = setup()
    const c = connect()
    c.say({ type: 'send', data: 'hi' })
    expect(c.closes).toEqual([[CLOSE.protocol, 'the first message is a join']])
  })

  test('a connection that never joins is closed', () => {
    const { connect, fireTimers } = setup()
    const c = connect()
    fireTimers()
    expect(c.closes).toEqual([[CLOSE.joinTimeout, 'join timed out']])
  })
})

describe('relaying', () => {
  test('a message reaches every other member, not the sender, and not other rooms', async () => {
    const { join } = setup(async (room, token) => ({ ok: true, uid: token }))
    const ada = await join('ada')
    const bob = await join('bob')
    const cy = await join('cy', 'OTHER')
    ada.say({ type: 'send', data: { x: 1, y: 2 } })
    expect(bob.sent.at(-1)).toEqual({ type: 'message', from: 'ada', data: { x: 1, y: 2 } })
    expect(ada.sent.filter((m) => m.type === 'message')).toEqual([])
    expect(cy.sent.filter((m) => m.type === 'message')).toEqual([])
  })

  test('the sender is who joined, whatever the message claims', async () => {
    const { join } = setup()
    const ada = await join('ada')
    const bob = await join('bob')
    ada.say({ type: 'send', from: 'bob', data: 'forged' })
    expect(bob.sent.at(-1)).toEqual({ type: 'message', from: 'ada', data: 'forged' })
  })

  test('leaving is announced; a second connection of the same member is not a second arrival', async () => {
    const { join } = setup()
    const ada = await join('ada')
    const bob1 = await join('bob')
    const bob2 = await join('bob')
    expect(ada.sent.filter((m) => m.type === 'presence')).toEqual([{ type: 'presence', joined: 'bob' }])
    bob1.handle.closed()
    expect(ada.sent.at(-1)).toEqual({ type: 'presence', joined: 'bob' })
    bob2.handle.closed()
    expect(ada.sent.at(-1)).toEqual({ type: 'presence', left: 'bob' })
  })

  test('a removed member is out at once: their next message reaches no one', async () => {
    const { join, relay } = setup()
    const ada = await join('ada')
    const bob = await join('bob')
    // A transport whose close is slow: the socket is still open after revoke.
    const slow = bob.handle
    relay.revoke('ROOM', 'bob')
    expect(bob.closes).toEqual([[CLOSE.revoked, 'removed from the room']])
    expect(ada.sent.at(-1)).toEqual({ type: 'presence', left: 'bob' })
    slow.receive(JSON.stringify({ type: 'send', data: 'still here?' }))
    expect(ada.sent.filter((m) => m.type === 'message')).toEqual([])
    expect(relay.members('ROOM')).toEqual(['ada'])
  })
})

describe('limits', () => {
  test('a room may lower the host limits, never raise them', () => {
    expect(effectiveLimits({ messageBytes: 100, perSecond: 1e6 }, HOST_LIMITS)).toEqual({ messageBytes: 100, perSecond: HOST_LIMITS.perSecond })
    expect(effectiveLimits({ messageBytes: -1, perSecond: NaN }, HOST_LIMITS)).toEqual(HOST_LIMITS)
    expect(effectiveLimits(undefined, HOST_LIMITS)).toEqual(HOST_LIMITS)
  })

  test('an oversized message closes the connection', async () => {
    const { join } = setup(async (room, token) => ({ ok: true, uid: token, limits: { messageBytes: 64 } }))
    const ada = await join('ada')
    const bob = await join('bob')
    ada.say({ type: 'send', data: 'x'.repeat(100) })
    expect(ada.closes).toEqual([[CLOSE.tooBig, 'messages are limited to 64 bytes']])
    expect(bob.sent.filter((m) => m.type === 'message')).toEqual([])
  })

  test('past the rate, messages are dropped and the sender told; the rate refills', async () => {
    const { join, tick } = setup(async (room, token) => ({ ok: true, uid: token, limits: { perSecond: 5 } }))
    const ada = await join('ada')
    const bob = await join('bob')
    for (let i = 0; i < 8; i++) ada.say({ type: 'send', data: i })
    expect(bob.sent.filter((m) => m.type === 'message').map((m) => m.data)).toEqual([0, 1, 2, 3, 4])
    expect(ada.sent.filter((m) => m.type === 'limited')).toHaveLength(3)
    tick(400) // two messages' worth at 5 a second
    for (let i = 8; i < 11; i++) ada.say({ type: 'send', data: i })
    expect(bob.sent.filter((m) => m.type === 'message').map((m) => m.data)).toEqual([0, 1, 2, 3, 4, 8, 9])
  })
})

/** Every microtask queued so far has run: refusals and joins are sent in them. */
const settled = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

describe('one member cannot multiply their allowance with sockets (0.4.0 review S1)', () => {
  test('every connection a member holds in a room draws on one rate', async () => {
    const { join } = setup(async (room, token) => ({ ok: true, uid: token, limits: { perSecond: 5 } }))
    const bob = await join('bob')
    const sockets = await Promise.all([1, 2, 3, 4].map(() => join('ada')))
    // 4 sockets x 5 messages: one member's 5 get through, not 20.
    for (const s of sockets) for (let i = 0; i < 5; i++) s.say({ type: 'send', data: i })
    expect(bob.sent.filter((m) => m.type === 'message')).toHaveLength(5)
  })

  test('a member holds at most a few connections in a room, and a few more across rooms', async () => {
    const { join } = setup(async (room, token) => ({ ok: true, uid: token }))
    const held = await Promise.all(Array.from({ length: CONNECTION_CAPS.perMemberInRoom }, () => join('ada')))
    expect(held.every((c) => c.closes.length === 0)).toBe(true)
    const extra = await join('ada')
    expect(extra.closes).toEqual([[CLOSE.refused, 'too many connections']])
    // A connection that left frees its place.
    held[0].handle.closed()
    expect((await join('ada')).closes).toEqual([])
    // Across rooms, the per-uid cap: try past it (0.5.0 review: the loop used
    // to stop exactly at the cap, so a missing cap passed).
    const rooms = Math.ceil(CONNECTION_CAPS.perUid / CONNECTION_CAPS.perMemberInRoom) + 1
    const cy: Array<Awaited<ReturnType<typeof join>>> = []
    for (let r = 1; r <= rooms; r++) {
      for (let i = 0; i < CONNECTION_CAPS.perMemberInRoom; i++) cy.push(await join('cy', `R${r}`))
    }
    await settled()
    expect(cy.filter((c) => c.closes.length === 0)).toHaveLength(CONNECTION_CAPS.perUid)
    expect(cy.filter((c) => c.closes.length > 0).every((c) => c.closes[0][0] === CLOSE.refused)).toBe(true)
    // Leaving gives the place back (the cap's count goes down as well as up).
    cy.find((c) => c.closes.length === 0)!.handle.closed()
    const again = await join('cy', `R${rooms + 1}`)
    await settled()
    expect(again.closes).toEqual([])
  })

  test('connecting and leaving many times leaks no place', async () => {
    const { join, connect } = setup(async (room, token) => ({ ok: true, uid: token }))
    for (let i = 0; i < CONNECTION_CAPS.perUid + 4; i++) {
      const c = await join('dee', `R${i % 3}`)
      await settled()
      expect({ i, closes: c.closes }).toEqual({ i, closes: [] })
      c.handle.closed()
    }
    for (let i = 0; i < CONNECTION_CAPS.pendingPerAddress + 5; i++) {
      const c = connect('198.51.100.72')
      await settled()
      expect({ i, closes: c.closes }).toEqual({ i, closes: [] })
      c.handle.closed()
    }
  })

  test('sockets waiting to join are capped per address; a join frees its place', async () => {
    const { connect } = setup()
    const waiting = Array.from({ length: CONNECTION_CAPS.pendingPerAddress }, () => connect('198.51.100.70'))
    expect(waiting.every((c) => c.closes.length === 0)).toBe(true)
    const refused = connect('198.51.100.70')
    await Promise.resolve()
    expect(refused.closes).toEqual([[CLOSE.refused, 'too many connections waiting to join']])
    // Another address is not affected. Each check waits for the microtask a
    // refusal is sent in (0.5.0 review: read at once, these could not fail).
    const other = connect('198.51.100.71')
    await settled()
    expect(other.closes).toEqual([])
    // One that joins is no longer waiting, so there is room again.
    waiting[0].say({ type: 'join', room: 'ROOM', token: 'ada' })
    await settled()
    const afterJoin = connect('198.51.100.70')
    await settled()
    expect(afterJoin.closes).toEqual([])
    // One that leaves without joining frees its place too.
    waiting[1].handle.closed()
    const afterLeave = connect('198.51.100.70')
    await settled()
    expect(afterLeave.closes).toEqual([])
    // And the address is full again.
    const full = connect('198.51.100.70')
    await settled()
    expect(full.closes).toEqual([[CLOSE.refused, 'too many connections waiting to join']])
  })
})

describe('a join in flight when its member is removed does not complete (0.4.0 review C1)', () => {
  const deferred = () => {
    const pending: Array<() => void> = []
    const authorize: AuthorizeJoin = (room, token) =>
      new Promise((done) => pending.push(() => done({ ok: true, uid: token })))
    return { authorize, release: () => pending.splice(0).forEach((f) => f()) }
  }
  const settle = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve()
  }

  test('removed while the membership check runs: refused, not joined', async () => {
    const d = deferred()
    const { connect, relay } = setup(d.authorize)
    const ada = connect()
    ada.say({ type: 'join', room: 'ROOM', token: 'ada' })
    relay.revoke('ROOM', 'ada')
    d.release()
    await settle()
    expect(relay.members('ROOM')).toEqual([])
    expect(ada.closes).toEqual([[CLOSE.revoked, 'removed from the room']])
  })

  test('the room closed while the check runs: refused too', async () => {
    const d = deferred()
    const { connect, relay } = setup(d.authorize)
    const bob = connect()
    bob.say({ type: 'join', room: 'ROOM', token: 'bob' })
    relay.revoke('ROOM')
    d.release()
    await settle()
    expect(relay.members('ROOM')).toEqual([])
    expect(bob.closes[0]?.[0]).toBe(CLOSE.revoked)
  })

  test('someone else removed does not stop a join, and a join after the removal works', async () => {
    const d = deferred()
    const { connect, relay } = setup(d.authorize)
    const cy = connect()
    cy.say({ type: 'join', room: 'ROOM', token: 'cy' })
    relay.revoke('ROOM', 'ada')
    d.release()
    await settle()
    expect(relay.members('ROOM')).toEqual(['cy'])
    const ada = connect()
    ada.say({ type: 'join', room: 'ROOM', token: 'ada' })
    d.release()
    await settle()
    expect(relay.members('ROOM').sort()).toEqual(['ada', 'cy'])
  })
})
