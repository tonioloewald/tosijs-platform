/**
 * Game rooms on the Bun host (D26): WebSockets at `/rooms`, relayed by
 * `rooms/relay.ts`, membership read by `rooms/membership.ts`.
 *
 * `ws` here is Bun's built-in implementation, which is why it is in no
 * package.json. This file runs only on the Bun host; Cloud Functions cannot
 * hold a socket open, and the Firebase backend is Realtime Database.
 */
import type { IncomingMessage, Server } from 'http'
import { WebSocketServer } from 'ws'
import { createRelay, HOST_LIMITS, type Relay, type RelayOptions } from '../../rooms/relay'
import { roomMembership } from '../../rooms/membership'
import { setRoomRevoker } from '../../rooms/rooms'
import { rateLimitKeys } from '../../utilities'

export const ROOMS_PATH = '/rooms'

export interface RoomSockets {
  relay: Relay
  close(): void
}

export interface RoomSocketOptions extends Partial<RelayOptions> {
  /** Refuse a handshake: why, or null to accept (serve.ts: loopback-guard.ts). */
  refuseUpgrade?: (req: IncomingMessage) => string | null
}

export function mountRoomSockets(server: Server, options: RoomSocketOptions = {}): RoomSockets {
  const { refuseUpgrade, ...relayOptions } = options
  const relay = createRelay({ authorizeJoin: roomMembership, ...relayOptions })
  // Removing a member through /room closes their connection here.
  const previousRevoker = setRoomRevoker((room, uid) => relay.revoke(room, uid))
  // An oversized frame is refused while it arrives, not after it is buffered.
  const wss = new WebSocketServer({ noServer: true, maxPayload: (relayOptions.hostLimits ?? HOST_LIMITS).messageBytes })

  server.on('upgrade', (req, socket, head) => {
    if (new URL(req.url ?? '/', 'http://host').pathname !== ROOMS_PATH) {
      socket.destroy()
      return
    }
    if (refuseUpgrade?.(req)) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      return
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const handle = relay.connect({
        send: (text) => ws.send(text),
        close: (code, reason) => ws.close(code, reason),
        // The cap on sockets waiting to join is per address: the one the proxy
        // in front appended (Caddy, on the rooms host), else the socket's own.
        address: rateLimitKeys(req.headers as Record<string, unknown>, req.socket.remoteAddress).connecting,
      })
      ws.on('message', (data, isBinary) => {
        // Text frames only: the protocol is JSON.
        if (isBinary) ws.close(4400, 'messages are JSON text')
        else handle.receive(String(data))
      })
      ws.on('close', () => handle.closed())
      ws.on('error', () => handle.closed())
    })
  })

  return {
    relay,
    close: () => {
      for (const ws of wss.clients) ws.terminate()
      wss.close()
      setRoomRevoker(previousRevoker)
    },
  }
}
