/**
 * Game rooms, relay-only (D26): players' machines run the game, and the host
 * passes their messages to the room's other members.
 *
 * Transport-neutral. A host binds it to its own sockets
 * (`adapters/bun/rooms-socket.ts`); this module sees only text in and text out,
 * so the rules below are the same on every host and testable without one.
 *
 * ## The protocol (JSON text messages)
 *
 *   client → { type: 'join', room, token }    first message, within JOIN_TIMEOUT_MS
 *   host   → { type: 'joined', room, you, members }
 *          | { type: 'refused', reason }       then the host closes
 *   client → { type: 'send', data }
 *   host   → { type: 'message', from, data }   to every OTHER member
 *          | { type: 'presence', joined | left }
 *          | { type: 'limited', reason }       a message was dropped
 *
 * A browser cannot set headers on a WebSocket, so the token travels in the
 * join message rather than as a Bearer header.
 *
 * ## Permissions are checked once, at join (SOVEREIGN.md §D)
 *
 * `authorizeJoin` decides; after that a member's messages are not checked one
 * by one. The room is the boundary, so removing a member must close their
 * connection: `revoke`.
 *
 * ## Limits
 *
 * Every room caps message size and messages per second, so a member cannot
 * flood the others, and a host's bandwidth stays bounded. A room may ask for
 * lower limits than the host's, never higher.
 *
 * The rate is per MEMBER, not per socket: every connection a uid holds in a
 * room draws on one bucket, and a uid may hold only a few connections (0.4.0
 * review S1: one member on 200 sockets delivered 6000 messages in one tick).
 * Sockets that have not joined yet are capped per address, so nobody can hold
 * hundreds of them open waiting.
 */

export interface RoomLimits {
  /** The largest message accepted, in bytes of its UTF-8 text. */
  messageBytes: number
  /** Sustained messages per second per member; a burst of up to one second's worth is allowed. */
  perSecond: number
}

/** The host's ceiling, and the limits a room gets when it asks for none. */
export const HOST_LIMITS: RoomLimits = { messageBytes: 4096, perSecond: 30 }

export const JOIN_TIMEOUT_MS = 5000

/** How many connections one uid may hold: in one room, and in all rooms together. */
export interface ConnectionCaps {
  perMemberInRoom: number
  perUid: number
  /** Sockets from one address that have not joined yet. */
  pendingPerAddress: number
}

export const CONNECTION_CAPS: ConnectionCaps = { perMemberInRoom: 4, perUid: 16, pendingPerAddress: 20 }

/** Close codes, in the range RFC 6455 leaves to applications. */
export const CLOSE = {
  refused: 4403,
  revoked: 4401,
  protocol: 4400,
  tooBig: 1009,
  joinTimeout: 4408,
} as const

export type JoinDecision = { ok: true; uid: string; limits?: Partial<RoomLimits> } | { ok: false; reason: string }

/** Who may join which room: the host's membership check. */
export type AuthorizeJoin = (room: string, token: string) => Promise<JoinDecision>

/** One socket, as the relay sees it. */
export interface Connection {
  send(text: string): void
  close(code: number, reason: string): void
  /** Where it came from, for the cap on sockets waiting to join; omitted, it is not capped. */
  address?: string
}

/** What the transport tells the relay about one connection. */
export interface ConnectionHandle {
  receive(text: string): void
  closed(): void
}

export interface RelayOptions {
  authorizeJoin: AuthorizeJoin
  hostLimits?: RoomLimits
  caps?: Partial<ConnectionCaps>
  /** Milliseconds; injectable so the rate limit is testable. */
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown
  clearTimer?: (timer: unknown) => void
}

export interface Relay {
  connect(conn: Connection): ConnectionHandle
  /** Close one member's connections to a room (they were removed), or everyone's (it was closed). */
  revoke(room: string, uid?: string): void
  /** Connected members of a room, for tests and diagnostics. */
  members(room: string): string[]
}

/** One member's rate in one room, shared by all their connections there. */
interface Bucket {
  tokens: number
  refilledAt: number
}

interface Member {
  conn: Connection
  uid: string
  room: string
  limits: RoomLimits
  bucket: Bucket
}

const bytes = (text: string) => Buffer.byteLength(text, 'utf8')

/** A room's limits: what it asked for, never above the host's. */
export function effectiveLimits(asked: Partial<RoomLimits> | undefined, host: RoomLimits): RoomLimits {
  const pick = (value: unknown, ceiling: number) =>
    typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.min(value, ceiling) : ceiling
  return {
    messageBytes: pick(asked?.messageBytes, host.messageBytes),
    perSecond: pick(asked?.perSecond, host.perSecond),
  }
}

export function createRelay(options: RelayOptions): Relay {
  const hostLimits = options.hostLimits ?? HOST_LIMITS
  const now = options.now ?? Date.now
  const setTimer = options.setTimer ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>))
  const rooms = new Map<string, Set<Member>>()
  const caps: ConnectionCaps = { ...CONNECTION_CAPS, ...options.caps }
  const buckets = new Map<string, Bucket>()
  const bucketKey = (room: string, uid: string) => `${room}\u0000${uid}`
  const perUid = new Map<string, number>()
  const pending = new Map<string, number>()
  const connectionsIn = (room: string, uid: string) => [...(rooms.get(room) ?? [])].filter((m) => m.uid === uid).length

  // A join whose membership check was in flight when its member was removed,
  // or its room closed, must not complete (0.4.0 review C1). Joins and revokes
  // take tickets from one counter; a join is refused if its room or member was
  // revoked after it started. A record needs to outlive only a join in flight,
  // and none outlives JOIN_TIMEOUT_MS, so each is dropped after that.
  let ticket = 0
  const revokedAt = new Map<string, number>()
  const noteRevoked = (key: string) => {
    const at = ++ticket
    revokedAt.set(key, at)
    setTimer(() => {
      if (revokedAt.get(key) === at) revokedAt.delete(key)
    }, JOIN_TIMEOUT_MS * 2)
  }
  const revokedSince = (started: number, room: string, uid: string) =>
    (revokedAt.get(room) ?? 0) > started || (revokedAt.get(bucketKey(room, uid)) ?? 0) > started

  const json = (conn: Connection, message: Record<string, unknown>) => conn.send(JSON.stringify(message))

  const broadcast = (member: Member, message: Record<string, unknown>) => {
    const text = JSON.stringify(message)
    for (const other of rooms.get(member.room) ?? []) if (other !== member) other.conn.send(text)
  }

  const uidsIn = (room: string) => [...new Set([...(rooms.get(room) ?? [])].map((m) => m.uid))]

  const leave = (member: Member) => {
    const set = rooms.get(member.room)
    if (!set?.delete(member)) return
    if (!set.size) rooms.delete(member.room)
    const held = (perUid.get(member.uid) ?? 1) - 1
    if (held > 0) perUid.set(member.uid, held)
    else perUid.delete(member.uid)
    // Only a uid's last connection leaving is a departure.
    if (!uidsIn(member.room).includes(member.uid)) {
      buckets.delete(bucketKey(member.room, member.uid))
      broadcast(member, { type: 'presence', left: member.uid })
    }
  }

  // A token bucket: refills at perSecond, holds at most one second's worth.
  // One per member per room, so a second socket is not a second allowance.
  const allow = (member: Member) => {
    const t = now()
    const b = member.bucket
    b.tokens = Math.min(member.limits.perSecond, b.tokens + ((t - b.refilledAt) / 1000) * member.limits.perSecond)
    b.refilledAt = t
    if (b.tokens < 1) return false
    b.tokens -= 1
    return true
  }

  return {
    connect(conn) {
      let member: Member | null = null
      let joining = false
      let gone = false

      // Waiting to join counts against the address until it joins or goes.
      const address = conn.address
      let waiting = false
      const stopWaiting = () => {
        if (!waiting || address === undefined) return
        waiting = false
        const left = (pending.get(address) ?? 1) - 1
        if (left > 0) pending.set(address, left)
        else pending.delete(address)
      }
      if (address !== undefined) {
        if ((pending.get(address) ?? 0) >= caps.pendingPerAddress) {
          gone = true
          // After connect returns, so a transport that reports the close at
          // once already holds the handle it reports it to.
          queueMicrotask(() => conn.close(CLOSE.refused, 'too many connections waiting to join'))
          return { receive: () => undefined, closed: () => undefined }
        }
        pending.set(address, (pending.get(address) ?? 0) + 1)
        waiting = true
      }

      const timer = setTimer(() => {
        if (!member && !gone) conn.close(CLOSE.joinTimeout, 'join timed out')
      }, JOIN_TIMEOUT_MS)

      const join = async (room: string, token: string) => {
        joining = true
        const started = ++ticket
        let decision: JoinDecision
        try {
          decision = await options.authorizeJoin(room, token)
        } catch {
          decision = { ok: false, reason: 'could not check membership' }
        }
        if (gone) return
        if (!decision.ok) {
          json(conn, { type: 'refused', reason: decision.reason })
          conn.close(CLOSE.refused, decision.reason)
          return
        }
        const uid = decision.uid
        if (revokedSince(started, room, uid)) {
          const reason = 'removed from the room'
          json(conn, { type: 'refused', reason })
          conn.close(CLOSE.revoked, reason)
          return
        }
        if (connectionsIn(room, uid) >= caps.perMemberInRoom || (perUid.get(uid) ?? 0) >= caps.perUid) {
          const reason = 'too many connections'
          json(conn, { type: 'refused', reason })
          conn.close(CLOSE.refused, reason)
          return
        }
        clearTimer(timer)
        stopWaiting()
        const limits = effectiveLimits(decision.limits, hostLimits)
        const key = bucketKey(room, uid)
        if (!buckets.has(key)) buckets.set(key, { tokens: limits.perSecond, refilledAt: now() })
        member = { conn, uid, room, limits, bucket: buckets.get(key) as Bucket }
        perUid.set(uid, (perUid.get(uid) ?? 0) + 1)
        const arriving = !uidsIn(room).includes(member.uid)
        if (!rooms.has(room)) rooms.set(room, new Set())
        rooms.get(room)?.add(member)
        json(conn, { type: 'joined', room, you: member.uid, members: uidsIn(room) })
        if (arriving) broadcast(member, { type: 'presence', joined: member.uid })
      }

      return {
        receive(text) {
          if (gone) return
          // Revoked: out of the room already, though the socket may not have closed yet.
          if (member && !rooms.get(member.room)?.has(member)) return
          if (member && bytes(text) > member.limits.messageBytes) {
            conn.close(CLOSE.tooBig, `messages are limited to ${member.limits.messageBytes} bytes`)
            return
          }
          // Before joining, nothing is relayed; the join itself is small.
          if (!member && bytes(text) > hostLimits.messageBytes) {
            conn.close(CLOSE.tooBig, 'join message too large')
            return
          }
          let message: { type?: unknown; room?: unknown; token?: unknown; data?: unknown }
          try {
            message = JSON.parse(text)
          } catch {
            conn.close(CLOSE.protocol, 'messages are JSON')
            return
          }
          if (!member) {
            if (joining || message?.type !== 'join' || typeof message.room !== 'string' || !message.room || typeof message.token !== 'string') {
              if (!joining) conn.close(CLOSE.protocol, 'the first message is a join')
              return
            }
            void join(message.room, message.token)
            return
          }
          if (message?.type !== 'send') {
            conn.close(CLOSE.protocol, `unknown message type`)
            return
          }
          if (!allow(member)) {
            json(conn, { type: 'limited', reason: `at most ${member.limits.perSecond} messages a second` })
            return
          }
          broadcast(member, { type: 'message', from: member.uid, data: message.data })
        },
        closed() {
          if (gone) return
          gone = true
          clearTimer(timer)
          stopWaiting()
          if (member) leave(member)
          member = null
        },
      }
    },

    revoke(room, uid) {
      noteRevoked(uid === undefined ? room : bucketKey(room, uid))
      for (const member of [...(rooms.get(room) ?? [])]) {
        if (uid !== undefined && member.uid !== uid) continue
        // Out of the room now, not when the socket finishes closing.
        leave(member)
        member.conn.close(CLOSE.revoked, uid === undefined ? 'the room was closed' : 'removed from the room')
      }
    },

    members: (room) => uidsIn(room),
  }
}
