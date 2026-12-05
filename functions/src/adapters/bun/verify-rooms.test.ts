/**
 * scripts/verify-rooms.ts, the live check `deploy-rooms-host.ts --go` runs
 * after a deploy, run here against a rooms host in this process: it passes
 * on a working host and fails on something that is not one, so a check that
 * cannot fail never guards a deploy.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveRooms, type RoomsHost } from './rooms-host'

const SCRIPT = join(import.meta.dir, '../../../../scripts/verify-rooms.ts')

/** Asynchronously: the host answering it runs in this process. */
async function verify(url: string): Promise<{ code: number; out: string }> {
  // Its own address: rate limits and room budgets are process-wide.
  const proc = Bun.spawn(['bun', SCRIPT, url], {
    env: { ...process.env, VERIFY_ROOMS_FORWARDED_FOR: '2001:db8:7e57::1' },
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()])
  return { code: await proc.exited, out: out + err }
}

describe('verify-rooms.ts', () => {
  let dir = ''
  let host: RoomsHost
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'verify-rooms-'))
    host = await serveRooms({ dataDir: join(dir, 'data'), port: 0 })
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test('passes every step on a working rooms host', async () => {
    const { code, out } = await verify(host.url)
    expect(out).toContain('ok  a message reaches the creator')
    expect(out).toContain('ok  a guest who is not a member is refused')
    expect(out).toContain('ok  closing it ends both connections')
    expect(out).toContain('rooms host verified')
    expect(code).toBe(0)
  }, 30_000)

  test('fails on something that is not a rooms host', async () => {
    const other = Bun.serve({ port: 0, fetch: () => new Response('not here', { status: 404 }) })
    try {
      const { code, out } = await verify(`http://127.0.0.1:${other.port}`)
      expect(out).toContain('FAILED')
      expect(code).toBe(1)
    } finally {
      other.stop(true)
    }
  }, 30_000)
})
