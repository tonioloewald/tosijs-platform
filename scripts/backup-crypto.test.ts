/**
 * Sealed off-site backups (#4835), end to end: the archive step, the morning
 * check, the key command and the restore tool, each run as the nightly job runs
 * it, in a scratch HOME. `security` and `pbcopy` are stand-ins on PATH, so no
 * test touches this Mac's Keychain or clipboard; the stand-in logs every
 * argument list it gets, which is how the key is shown never to travel in one.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test'
import { execFileSync } from 'child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, resolve } from 'path'
import { generateKey } from 'tosijs-encrypt'
import { SEALED, mirrorBlob, openBytes, openFile, sealFile } from './backup-crypto.js'

const ROOT = resolve(import.meta.dir, '..')
// The scripts read the project id from .firebaserc, which is gitignored: a CI
// checkout has none (the 0.6.0 publish dry run failed here). Supply one for the
// run when it is missing, and never touch a real one.
const RC = join(ROOT, '.firebaserc')
const madeRc = !existsSync(RC)
if (madeRc) writeFileSync(RC, JSON.stringify({ projects: { default: 'ci-backup-test' } }))
const PROJECT = JSON.parse(readFileSync(RC, 'utf8')).projects.default
const scratch = mkdtempSync(join(tmpdir(), 'sealed-backup-'))
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true })
  if (madeRc) rmSync(RC, { force: true })
})

// A stand-in for macOS `security`: items live in $FAKE_KEYCHAIN, one per line.
const FAKE_SECURITY = `#!/bin/sh
store="$FAKE_KEYCHAIN"
echo "$*" >> "$store.argv"
case "$1" in
  -i)
    while read -r cmd rest; do
      set -- $rest; s=""; a=""; w=""
      while [ $# -gt 0 ]; do case "$1" in -s) s=$2; shift 2;; -a) a=$2; shift 2;; -w) w=$2; shift 2;; *) shift;; esac; done
      echo "$s $a $w" >> "$store"
    done; exit 0;;
  find-generic-password)
    shift; s=""; a=""; w=0
    while [ $# -gt 0 ]; do case "$1" in -s) s=$2; shift 2;; -a) a=$2; shift 2;; -w) w=1; shift;; *) shift;; esac; done
    [ -n "$FAKE_KEYCHAIN_LOCKED" ] && exit 36
    line=$(grep "^$s $a " "$store" 2>/dev/null | head -1)
    [ -z "$line" ] && exit 44
    [ $w = 1 ] && echo "\${line##* }"
    exit 0;;
esac
exit 1
`
const bin = join(scratch, 'bin')
mkdirSync(bin)
writeFileSync(join(bin, 'security'), FAKE_SECURITY)
writeFileSync(join(bin, 'pbcopy'), '#!/bin/sh\ncat > "$FAKE_KEYCHAIN.clipboard"\n')
chmodSync(join(bin, 'security'), 0o755)
chmodSync(join(bin, 'pbcopy'), 0o755)

let home: string
let keychain: string
let backupRoot: string
const SNAP = '2026-12-06T01-00-05Z'
const BLOB = 'ab' + 'c'.repeat(30) // a 32-hex md5-shaped name
const blobBytes = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31) % 256)

const env = (extra: Record<string, string> = {}) => ({
  ...process.env,
  HOME: home,
  PATH: `${bin}:${process.env.PATH}`,
  FAKE_KEYCHAIN: keychain,
  ...extra,
})

const run = (script: string, args: string[] = [], extra: Record<string, string> = {}, input?: string) => {
  const r = Bun.spawnSync(['bun', join(ROOT, 'scripts', script), ...args], {
    cwd: ROOT,
    env: env(extra),
    stdin: input === undefined ? 'ignore' : new TextEncoder().encode(input),
  })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
}

const putKey = (key: string) => writeFileSync(keychain, `tosijs-platform-backup ${PROJECT} ${key}\n`)

beforeEach(() => {
  home = mkdtempSync(join(scratch, 'home-'))
  keychain = join(home, 'keychain')
  backupRoot = join(home, 'Backups', 'tosijs-platform', PROJECT)
  // One complete snapshot with content and a contact-details collection, and one blob.
  const snap = join(backupRoot, SNAP)
  mkdirSync(join(snap, 'blog:post'), { recursive: true })
  mkdirSync(join(snap, 'role'), { recursive: true })
  writeFileSync(join(snap, 'blog:post', 'hello.json'), '{"title":"hello"}')
  writeFileSync(join(snap, 'role', 'ada.json'), '{"contact":"secret"}')
  writeFileSync(join(snap, 'manifest.json'), JSON.stringify({ complete: true, takenAt: new Date().toISOString() }))
  mkdirSync(join(backupRoot, 'storage', 'objects', 'ab'), { recursive: true })
  writeFileSync(join(backupRoot, 'storage', 'objects', 'ab', BLOB), blobBytes)
})

const opened = async (file: string, key: { key: string }) => Buffer.from(await openBytes(file, key))
const tarListing = (gz: Buffer) => {
  const f = join(home, 'listing.tar.gz')
  writeFileSync(f, gz)
  return execFileSync('tar', ['-tzf', f], { encoding: 'utf8' })
}

describe('archive-backup seals what leaves the machine', () => {
  test('the archive and the blobs arrive sealed, open with the key, and leave nothing behind', async () => {
    const key = await generateKey()
    putKey(key.key)
    const dest = join(home, 'dest')
    const r = run('archive-backup.js', ['--to', dest, '--quiet'])
    expect(r.code).toBe(0)

    const dir = join(dest, 'tosijs-platform-backups', PROJECT)
    expect(readdirSync(dir).filter((f) => f.endsWith('.tjse'))).toEqual([`${PROJECT}-${SNAP}.tar.gz.tjse`])
    const archive = join(dir, `${PROJECT}-${SNAP}.tar.gz.tjse`)
    expect(readFileSync(archive).subarray(0, 4).toString()).toBe('TJSE')
    const listing = tarListing(await opened(archive, key))
    expect(listing).toContain(`${SNAP}/blog:post/hello.json`)
    expect(listing).not.toContain(`${SNAP}/role`)

    const blob = join(dir, 'storage-objects', 'ab', BLOB + SEALED)
    expect(existsSync(join(dir, 'storage-objects', 'ab', BLOB))).toBe(false)
    expect(new Uint8Array(await opened(blob, key))).toEqual(blobBytes)

    expect(readdirSync(backupRoot).filter((f) => f.includes('.tar.gz'))).toEqual([])
    expect(readFileSync(`${keychain}.argv`, 'utf8')).not.toContain(key.key)
  })

  test('no key: no archive, nothing copied, and it says how to make one', () => {
    const dest = join(home, 'dest')
    const r = run('archive-backup.js', ['--to', dest, '--quiet'])
    expect(r.code).toBe(1)
    expect(r.err).toContain('bun run backup:key')
    expect(existsSync(dest)).toBe(false)
  })

  test('a locked Keychain is a refusal too, never a plaintext fallback', async () => {
    putKey((await generateKey()).key)
    const dest = join(home, 'dest')
    const r = run('archive-backup.js', ['--to', dest, '--quiet'], { FAKE_KEYCHAIN_LOCKED: '1' })
    expect(r.code).toBe(1)
    expect(r.err).toContain('locked')
    expect(existsSync(dest)).toBe(false)
  })

  test('--plaintext archives in the clear, and says so', () => {
    const dest = join(home, 'dest')
    const r = run('archive-backup.js', ['--to', dest, '--plaintext'])
    expect(r.code).toBe(0)
    expect(r.out).toContain('NO (--plaintext)')
    const dir = join(dest, 'tosijs-platform-backups', PROJECT)
    expect(readdirSync(dir).filter((f) => f.includes('.tar.gz'))).toEqual([`${PROJECT}-${SNAP}.tar.gz`])
    expect(new Uint8Array(readFileSync(join(dir, 'storage-objects', 'ab', BLOB)))).toEqual(blobBytes)
  })

  test('pruning counts plain and sealed archives together, oldest first', async () => {
    putKey((await generateKey()).key)
    const dir = join(home, 'dest', 'tosijs-platform-backups', PROJECT)
    mkdirSync(dir, { recursive: true })
    for (const day of ['01', '02', '03']) writeFileSync(join(dir, `${PROJECT}-2026-12-${day}T01-00-05Z.tar.gz`), 'old')
    writeFileSync(join(dir, 'not-ours.tar.gz'), 'left alone')
    expect(run('archive-backup.js', ['--to', join(home, 'dest'), '--keep', '2', '--quiet']).code).toBe(0)
    expect(readdirSync(dir).filter((f) => f.includes('.tar.gz')).sort()).toEqual([
      `${PROJECT}-2026-12-03T01-00-05Z.tar.gz`,
      `${PROJECT}-${SNAP}.tar.gz.tjse`,
      'not-ours.tar.gz',
    ])
  })
})

describe('the sealing helpers', () => {
  test('a sealed file opens with its key, not another, and a failed open writes nothing', async () => {
    const key = await generateKey()
    const src = join(home, 'plain.bin')
    writeFileSync(src, blobBytes)
    await sealFile(src, src + SEALED, key)
    expect(readFileSync(src + SEALED).length).toBe(blobBytes.length + 33)
    await openFile(src + SEALED, join(home, 'back.bin'), key)
    expect(new Uint8Array(readFileSync(join(home, 'back.bin')))).toEqual(blobBytes)
    await expect(openFile(src + SEALED, join(home, 'wrong.bin'), await generateKey())).rejects.toThrow()
    expect(existsSync(join(home, 'wrong.bin'))).toBe(false)
    expect(existsSync(join(home, 'wrong.bin.partial'))).toBe(false)
  })

  test('a blob already mirrored in the clear is not sent again sealed', async () => {
    const src = join(home, 'blob')
    writeFileSync(src, blobBytes)
    writeFileSync(join(home, 'mirrored'), blobBytes)
    expect(await mirrorBlob(src, join(home, 'mirrored'), await generateKey())).toBe(false)
    expect(existsSync(join(home, 'mirrored' + SEALED))).toBe(false)
  })
})

describe('backup-key', () => {
  test('makes a key through stdin, refuses to replace it, and copies without printing', () => {
    const made = run('backup-key.js')
    expect(made.code).toBe(0)
    const key = readFileSync(keychain, 'utf8').trim().split(' ').pop()!
    expect(key.length).toBe(44) // base64 of 32 bytes
    expect(readFileSync(`${keychain}.argv`, 'utf8')).not.toContain(key)
    expect(made.out + made.err).not.toContain(key)

    expect(run('backup-key.js', ['--check']).code).toBe(0)
    const again = run('backup-key.js')
    expect(again.code).toBe(1)
    expect(again.err).toContain('not replaced')
    expect(readFileSync(keychain, 'utf8').trim().split('\n')).toHaveLength(1)

    const copy = run('backup-key.js', ['--copy'])
    expect(copy.code).toBe(0)
    expect(readFileSync(`${keychain}.clipboard`, 'utf8')).toBe(key)
    expect(copy.out + copy.err).not.toContain(key)
  })

  test('--check says when there is none', () => {
    expect(run('backup-key.js', ['--check']).code).toBe(1)
  })
})

describe('decrypt-backup', () => {
  test('opens a file and a folder with the Keychain key, and a pasted key on a new Mac', async () => {
    const key = await generateKey()
    const folder = join(home, 'restored', 'ab')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(home, 'b'), blobBytes)
    await sealFile(join(home, 'b'), join(folder, BLOB + SEALED), key)

    // A new Mac: no Keychain item, the password manager's copy on stdin.
    const fresh = run('decrypt-backup.js', [join(home, 'restored'), '--key-stdin'], {}, `${key.key}\n`)
    expect(fresh.code).toBe(0)
    expect(new Uint8Array(readFileSync(join(folder, BLOB)))).toEqual(blobBytes)
    expect(existsSync(join(folder, BLOB + SEALED))).toBe(true) // the sealed copy is kept

    putKey(key.key)
    const again = run('decrypt-backup.js', [join(folder, BLOB + SEALED)])
    expect(again.out).toContain('already open 1')
  })

  test('the wrong key fails the run and writes nothing', async () => {
    const folder = join(home, 'restored')
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(home, 'b'), blobBytes)
    await sealFile(join(home, 'b'), join(folder, 'x' + SEALED), await generateKey())
    const r = run('decrypt-backup.js', [folder, '--key-stdin'], {}, (await generateKey()).key)
    expect(r.code).toBe(1)
    expect(existsSync(join(folder, 'x'))).toBe(false)
  })
})

describe('backup-check opens the newest archive', () => {
  const icloud = () => join(home, 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'tosijs-platform-backups', PROJECT)
  const healthy = () => {
    writeFileSync(join(backupRoot, 'status.json'), JSON.stringify({ ok: true, lastSuccess: new Date().toISOString(), steps: [] }))
    mkdirSync(icloud(), { recursive: true })
  }
  const sealedArchive = async (key: { key: string }) => {
    const gz = join(home, 'a.tar.gz')
    execFileSync('tar', ['-czf', gz, '-C', backupRoot, SNAP])
    await sealFile(gz, join(icloud(), `${PROJECT}-${SNAP}.tar.gz.tjse`), key)
  }

  test('healthy when it opens with the Keychain key', async () => {
    healthy()
    const key = await generateKey()
    await sealedArchive(key)
    putKey(key.key)
    const r = run('backup-check.js')
    expect(r.out).toContain('iCloud: the newest archive opens with the Keychain key')
    expect(r.code).toBe(0)
  })

  test("a problem when it doesn't open: the key there is not the one it was sealed with", async () => {
    healthy()
    await sealedArchive(await generateKey())
    putKey((await generateKey()).key)
    const r = run('backup-check.js')
    expect(r.err).toContain('iCloud: the newest archive does not open with the Keychain key')
    expect(r.code).toBe(1)
  })

  test('a problem when there is no key to open it with', async () => {
    healthy()
    await sealedArchive(await generateKey())
    const r = run('backup-check.js')
    expect(r.err).toContain('bun run backup:key')
    expect(r.code).toBe(1)
  })

  test('a problem when the newest archive is plain', () => {
    healthy()
    writeFileSync(join(icloud(), `${PROJECT}-${SNAP}.tar.gz`), 'plain')
    const r = run('backup-check.js')
    expect(r.err).toContain('the newest archive is not sealed')
    expect(r.code).toBe(1)
  })
})
