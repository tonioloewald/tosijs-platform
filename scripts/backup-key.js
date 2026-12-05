#!/usr/bin/env bun

/**
 * The off-site backup's key (#4835). Make it once per project on the Mac that
 * runs the backups, then keep a copy in your password manager: the login
 * Keychain does not sync, so that copy is what survives losing this Mac.
 *
 *   bun run backup:key           make the key; refuses when there is one
 *   bun run backup:key --check   is there one? (exit 0 yes, 1 no)
 *   bun run backup:key --copy    put it on the clipboard, for the password manager
 *
 * None of these prints the key.
 */

import { execFileSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'

import { BackupKeyError, KEYCHAIN_SERVICE, createBackupKey, hasBackupKey, readBackupKey } from './backup-crypto.js'

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const projectId = JSON.parse(fs.readFileSync(path.join(projectRoot, '.firebaserc'), 'utf-8')).projects?.default
const has = (n) => process.argv.includes(`--${n}`)
const where = `Keychain item "${KEYCHAIN_SERVICE}", account "${projectId}"`

try {
  if (has('check')) {
    const there = hasBackupKey(projectId)
    console.log(there ? `backup key: present (${where})` : `backup key: none for ${projectId}. Make one: bun run backup:key`)
    process.exit(there ? 0 : 1)
  }
  if (has('copy')) {
    execFileSync('pbcopy', { input: readBackupKey(projectId).key })
    console.log(`The backup key for ${projectId} is on the clipboard. Paste it into your password manager, then copy something else.`)
    process.exit(0)
  }
  await createBackupKey(projectId)
  console.log(
    `Made the backup key for ${projectId} (${where}).\n\n` +
      'Now keep a copy in your password manager: bun run backup:key --copy puts it on the\n' +
      'clipboard. The login Keychain does not sync, so without that copy, losing this Mac\n' +
      'loses every sealed archive.'
  )
} catch (e) {
  if (!(e instanceof BackupKeyError)) throw e
  console.error(`backup-key: ${e.message}`)
  process.exit(1)
}
