/**
 * /authorize's start hands back the approval code its consent page shows
 * (#5132), through the real endpoint on the Bun host.
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { serveLocal, type LocalHost } from '../adapters/bun/serve'
import { sha256Base64Url, userCodeFor } from './authorize'

describe('/authorize: the code start returns is the one the consent page shows (#5132)', () => {
  let dir = ''
  let host: LocalHost
  const authorize = () => `${host.url}/demo-local/us-central1/authorize`
  const begin = async () => {
    const res = await fetch(`${authorize()}?action=start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label: 'laptop × repo',
        caveats: { roles: ['author'] },
        codeChallenge: sha256Base64Url('v'.repeat(43)),
        mode: 'poll',
      }),
    })
    expect(res.status).toBe(200)
    return (await res.json()) as { requestId: string; consentUrl: string; userCode: string }
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'authorize-code-'))
    host = await serveLocal({ dataDir: dir, port: 0 })
  })
  afterAll(async () => {
    await host?.close()
    rmSync(dir, { recursive: true, force: true })
  })

  test("each request's code is on its own page, and a request started elsewhere shows a different one", async () => {
    const mine = await begin()
    const theirs = await begin()
    expect(mine.userCode).toBe(userCodeFor(mine.requestId))
    expect(theirs.userCode).not.toBe(mine.userCode)
    const page = await (await fetch(`${authorize()}?request=${mine.requestId}`)).text()
    expect(page).toContain(`<code>${mine.userCode}</code>`)
    expect(page).not.toContain(theirs.userCode)
  })
})
