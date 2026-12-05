/**
 * The script the rooms-host deploy runs as root on the shared preview box
 * (0.4.0 review S5). The staging check runs here for real, with this machine's
 * bash, mktemp, find and sha256sum; the rest is checked for syntax and for
 * never naming a fixed path in /tmp.
 */
import { describe, test, expect } from 'bun:test'
import { spawnSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { createHash } from 'crypto'
import { MAKE_STAGE, STAGE_CHECK, STAGE_PATTERN, STAGED_BINARY, remoteScript } from './rooms-host-remote'

const bash = (script: string, args: string[] = []) => {
  const r = spawnSync('bash', ['-s', ...args], { input: script, encoding: 'utf8' })
  return { code: r.status, out: r.stdout.trim(), err: r.stderr.trim() }
}

const BINARY = 'pretend executable\n'
const SHA = createHash('sha256').update(BINARY).digest('hex')

/** A stage as the deploy makes one, holding the upload. */
function makeStage(): string {
  const { out } = bash(MAKE_STAGE)
  expect(out).toMatch(STAGE_PATTERN)
  writeFileSync(`${out}/${STAGED_BINARY}`, BINARY)
  return out
}

const check = (stage: string, sha = SHA) => bash(`set -eu\n${STAGE_CHECK}\necho checked`, [stage, sha])

describe('the staging check', () => {
  test('passes a private folder holding the executable that was built, and removes it on exit', () => {
    const stage = makeStage()
    expect(check(stage)).toEqual({ code: 0, out: 'checked', err: '' })
    expect(existsSync(stage)).toBe(false)
  })

  test('refuses an upload that is not what was built, and still cleans up', () => {
    const stage = makeStage()
    const r = check(stage, createHash('sha256').update('something else').digest('hex'))
    expect(r.code).toBe(1)
    expect(r.err).toContain('is not the executable that was built')
    expect(existsSync(stage)).toBe(false)
  })

  test('refuses a malformed sha256 instead of trusting the tool to', () => {
    for (const sha of ['', '0000', SHA.toUpperCase(), `${SHA}0`, `${SHA.slice(0, 63)};`]) {
      const stage = makeStage()
      expect(check(stage, sha).code).toBe(1)
      rmSync(stage, { recursive: true, force: true })
    }
  })

  test('refuses a folder not shaped like a stage, and leaves it alone', () => {
    const elsewhere = bash('mktemp -d').out
    try {
      writeFileSync(`${elsewhere}/${STAGED_BINARY}`, BINARY)
      const r = check(elsewhere)
      expect(r.code).toBe(1)
      expect(r.err).toContain('not a staging folder')
      expect(existsSync(elsewhere)).toBe(true)
    } finally {
      rmSync(elsewhere, { recursive: true, force: true })
    }
  })

  test('refuses a stage others can enter, and leaves it alone', () => {
    const stage = makeStage()
    try {
      chmodSync(stage, 0o755)
      const r = check(stage)
      expect(r.code).toBe(1)
      expect(r.err).toContain('is not a private folder of this user')
      expect(existsSync(stage)).toBe(true)
    } finally {
      rmSync(stage, { recursive: true, force: true })
    }
  })

  test('refuses an upload that is a link, even to the right bytes', () => {
    const stage = makeStage()
    const real = `${stage}.real`
    mkdirSync(real, { mode: 0o700 })
    try {
      rmSync(`${stage}/${STAGED_BINARY}`)
      writeFileSync(`${real}/x`, BINARY)
      symlinkSync(`${real}/x`, `${stage}/${STAGED_BINARY}`)
      expect(check(stage).code).toBe(1)
    } finally {
      rmSync(stage, { recursive: true, force: true })
      rmSync(real, { recursive: true, force: true })
    }
  })
})

describe('the whole remote script', () => {
  const script = remoteScript({
    unit: '[Unit]\nDescription=test\n',
    fragment: 'rooms.example {\n}\n',
    port: 5101,
    healthMark: '"commit":"abc"',
    commit: 'abc',
  })

  test('parses', () => {
    const r = spawnSync('bash', ['-n'], { input: script, encoding: 'utf8' })
    expect(r.stderr).toBe('')
    expect(r.status).toBe(0)
  })

  test('starts with the staging check, and names no fixed path in /tmp', () => {
    expect(script.startsWith(`set -eu\n${STAGE_CHECK}`)).toBe(true)
    const tmpPaths = script.split('\n').filter((line) => line.includes('/tmp/'))
    expect(tmpPaths).toEqual(['  /tmp/tosijs-rooms.??????????) ;;'])
  })

  test('installs the executable as root, never moving the upload into place', () => {
    expect(script).toContain(`install -o root -g root -m 755 "$STAGE/${STAGED_BINARY}" /opt/tosijs-rooms/tosijs-rooms-host.new`)
    expect(script).not.toMatch(/mv [^\n]*\$STAGE\/tosijs-rooms-host /)
  })
})
