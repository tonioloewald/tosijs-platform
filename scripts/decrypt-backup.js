#!/usr/bin/env bun

/**
 * Open sealed backups (#4835): an off-site archive, or a folder of mirrored
 * blobs copied back from iCloud Drive or Google Drive.
 *
 *   bun run backup:decrypt <file.tjse | folder>...
 *   bun run backup:decrypt <...> --key-stdin    # key pasted or piped in (a new Mac)
 *   bun run backup:decrypt <...> --out <dir>    # write the opened files there
 *
 * Each `<name>.tjse` opens to `<name>` beside it (or in --out), and the sealed
 * file is kept. A file that is already open is skipped. A wrong key or a
 * damaged file writes nothing and fails the run. The key comes from the login
 * Keychain unless `--key-stdin`; it is never printed.
 */

import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

import { BackupKeyError, SEALED, keyFromText, openFile, readBackupKey } from './backup-crypto.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const projectId = JSON.parse(fs.readFileSync(path.join(projectRoot, '.firebaserc'), 'utf-8')).projects?.default

const args = process.argv.slice(2)
const outAt = args.indexOf('--out')
const out = outAt === -1 ? null : args[outAt + 1]
const targets = args.filter((a, i) => !a.startsWith('--') && (outAt === -1 || i !== outAt + 1))

if (!targets.length) {
  console.error('usage: bun run backup:decrypt <file.tjse | folder>... [--key-stdin] [--out <dir>]')
  process.exit(1)
}

let key
try {
  key = args.includes('--key-stdin') ? keyFromText(fs.readFileSync(0, 'utf8')) : readBackupKey(projectId)
} catch (e) {
  if (!(e instanceof BackupKeyError)) throw e
  console.error(`decrypt-backup: ${e.message}\n  (on a new Mac, pass the password manager's copy with --key-stdin)`)
  process.exit(1)
}

const sealedFiles = (p) =>
  fs.statSync(p).isDirectory()
    ? fs.readdirSync(p).flatMap((name) => sealedFiles(path.join(p, name)))
    : p.endsWith(SEALED)
      ? [p]
      : []

let opened = 0
let skipped = 0
const failed = []
for (const target of targets) {
  for (const file of sealedFiles(target)) {
    const dest = path.join(out ?? path.dirname(file), path.basename(file, SEALED))
    if (fs.existsSync(dest)) {
      skipped++
      continue
    }
    try {
      if (out) fs.mkdirSync(out, { recursive: true, mode: 0o700 })
      await openFile(file, dest, key)
      opened++
    } catch (e) {
      failed.push(`${file}: ${e.message}`)
    }
  }
}

console.log(`opened ${opened}, already open ${skipped}, failed ${failed.length}`)
for (const f of failed.slice(0, 5)) console.error(`  ${f}`)
process.exit(failed.length ? 1 : 0)
