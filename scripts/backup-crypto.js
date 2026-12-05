/**
 * What leaves this machine is sealed (#4835).
 *
 * The off-site archive and the file blobs mirrored beside it go to iCloud Drive
 * and Google Drive, which hold the keys to what they store. So they leave as
 * AES-256-GCM ciphertext (tosijs-encrypt's byte API, `<name>.tjse`) under one
 * key per project, kept in this Mac's login Keychain as a generic password
 * (service `tosijs-platform-backup`, account = the project id).
 *
 * Symmetric, with no key exchange: there is nothing for a quantum computer to
 * attack, and the key never travels.
 *
 * **The login Keychain does not sync.** A key made by `security` lives on this
 * Mac only, so the copy in a password manager is what survives losing it, and
 * every restore path also takes the key on stdin (`--key-stdin`).
 */

import { execFileSync } from 'child_process'
import fs from 'fs'
import { decryptBytes, encryptBytes, generateKey } from 'tosijs-encrypt'

export const SEALED = '.tjse'
export const KEYCHAIN_SERVICE = 'tosijs-platform-backup'

/** `security`'s exit status for "no such item" (errSecItemNotFound). */
const NOT_FOUND = 44

export class BackupKeyError extends Error {}

const missing = (projectId) =>
  new BackupKeyError(
    `no backup key for ${projectId} in the Keychain. Make one, once: bun run backup:key`
  )

/** The project's backup key from the login Keychain. Throws BackupKeyError when there is none or the Keychain refuses. */
export function readBackupKey(projectId) {
  let out
  try {
    out = execFileSync(
      'security',
      ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', projectId, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
    )
  } catch (e) {
    if (e.status === NOT_FOUND) throw missing(projectId)
    throw new BackupKeyError(
      `the Keychain would not give up the backup key for ${projectId} (security exited ${e.status}; is the login keychain locked?)`
    )
  }
  const key = out.trim()
  if (!key) throw missing(projectId)
  return { key }
}

/** Is there a key? Never reads it out. */
export function hasBackupKey(projectId) {
  try {
    execFileSync('security', ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', projectId], {
      stdio: 'ignore',
    })
    return true
  } catch {
    return false
  }
}

/**
 * Make the project's key and store it. Refuses when one exists: replacing it
 * would make every archive sealed under the old one unreadable. The key goes to
 * `security` on stdin (`security -i`), never in an argument list, where any
 * process could read it.
 */
export async function createBackupKey(projectId) {
  if (hasBackupKey(projectId)) {
    throw new BackupKeyError(`${projectId} already has a backup key; it is not replaced`)
  }
  const { key } = await generateKey()
  execFileSync('security', ['-i'], {
    input: `add-generic-password -s ${KEYCHAIN_SERVICE} -a ${projectId} -T /usr/bin/security -w ${key}\n`,
    stdio: ['pipe', 'ignore', 'pipe'],
  })
  // `security -i` need not report a failed command in its exit status, so look.
  if (!hasBackupKey(projectId)) throw new BackupKeyError('the Keychain did not keep the new key')
}

/** A key pasted or piped in (a new Mac, restoring from the password manager's copy). */
export const keyFromText = (text) => {
  const key = String(text).trim()
  if (!key) throw new BackupKeyError('no key on stdin')
  return { key }
}

const writePrivate = (dest, bytes) => {
  // Through a temporary name, so a sync client never uploads half a file under the real one.
  const tmp = `${dest}.partial`
  fs.writeFileSync(tmp, bytes, { mode: 0o600 })
  fs.renameSync(tmp, dest)
}

/** Seal `src` into `dest`. */
export async function sealFile(src, dest, key) {
  writePrivate(dest, await encryptBytes(fs.readFileSync(src), key))
}

/** A sealed file's contents. Throws on a wrong key or a damaged file. */
export const openBytes = async (src, key) => decryptBytes(fs.readFileSync(src), key)

/** Open a sealed `src` into `dest`. Throws on a wrong key or a damaged file, writing nothing. */
export async function openFile(src, dest, key) {
  writePrivate(dest, await openBytes(src, key))
}

/**
 * Mirror one content-addressed blob into a destination: sealed when there is a
 * key, plain when there isn't (`--plaintext`). A blob already there in either
 * form is left alone, so the public images mirrored in the clear before sealing
 * began are not sent again. Returns whether it copied.
 */
export async function mirrorBlob(src, dst, key) {
  if (fs.existsSync(dst) || fs.existsSync(dst + SEALED)) return false
  if (key) await sealFile(src, dst + SEALED, key)
  else writePrivate(dst, fs.readFileSync(src))
  return true
}
