/**
 * The limits D27 (DECISIONS.md) names, by value (0.4.0 review E2). Anyone can
 * mint a guest, "so the limits do the work": a change to one of these is a
 * change to that decision, so make it there first, then here.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { test, expect } from 'bun:test'
import { MAX_OPEN_ROOMS, ROOM_LIFETIME_MS } from './rooms'
import { GUEST_LIFETIME_MS } from '../adapters/local/guest-identity'
import { DEFAULT_RATE_LIMIT } from '../utilities'
import { SWEEP_EVERY_MS } from '../adapters/bun/rooms-host'

const HOUR = 3600_000

test("D27's limits", () => {
  expect({
    openRoomsPerGuest: MAX_OPEN_ROOMS,
    roomLifetimeHours: ROOM_LIFETIME_MS / HOUR,
    guestTokenHours: GUEST_LIFETIME_MS / HOUR,
    requestsPerMinute: DEFAULT_RATE_LIMIT.maxRequests * (60_000 / DEFAULT_RATE_LIMIT.windowMs),
    sweepEveryHours: SWEEP_EVERY_MS / HOUR,
  }).toEqual({
    openRoomsPerGuest: 5,
    roomLifetimeHours: 24,
    guestTokenHours: 24,
    requestsPerMinute: 100,
    sweepEveryHours: 1,
  })
})
