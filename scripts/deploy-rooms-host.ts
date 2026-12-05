#!/usr/bin/env bun
/**
 * Deploy the rooms host (functions/src/adapters/bun/rooms-host.ts) to the
 * preview box, the one `tosijs-tunnel` uses (D26: rooms v1 does not use Firebase).
 *
 *   bun scripts/deploy-rooms-host.ts         # DRY RUN: builds, shows the plan, changes nothing
 *   bun scripts/deploy-rooms-host.ts --go    # deploy
 *
 * The box is `PREVIEW_HOST` (source ~/local-secrets/tosijs-preview.env; never
 * print or commit it). What it touches there, and nothing else:
 *
 *   /opt/tosijs-rooms/tosijs-rooms-host        the executable (Bun inside); the last one kept as .prev
 *   /var/lib/tosijs-rooms/                     host.db and guest-secret, owned by the service user
 *   /etc/systemd/system/tosijs-rooms.service   runs it as `tosijs-rooms`, on 127.0.0.1:5101
 *   /srv/preview/_sites/tosijs-rooms.caddy     routes https://rooms.dev.tosijs.net to it
 *
 * Other projects share that Caddy, so the fragment is validated before the
 * reload and removed again (the previous one restored) if the config does not
 * parse: one bad fragment would fail every project's reload. The upload goes
 * through a private staging folder, checked by sha256 (rooms-host-remote.ts). A new binary
 * that does not answer /health with this commit is rolled back to .prev.
 * The commit is built into the executable, so a stale binary or another
 * service on the port cannot pass for it; a dirty tree is refused, since its
 * commit would not describe what was built. Then scripts/verify-rooms.ts
 * plays a short game through the public address: guests, a room, a message
 * each way, a refusal, the close.
 */
import { $ } from 'bun'
import { MAKE_STAGE, STAGE_PATTERN, STAGED_BINARY, remoteScript } from './rooms-host-remote'

const HOSTNAME = 'rooms.dev.tosijs.net'
const PORT = 5101
const BINARY = 'build/rooms-host/tosijs-rooms-host'
const go = process.argv.includes('--go')
const target = process.env.PREVIEW_HOST
if (!target) {
  console.error('PREVIEW_HOST is not set: . ~/local-secrets/tosijs-preview.env first')
  process.exit(2)
}
const commit = (await $`git rev-parse --short=12 HEAD`.text()).trim()
if (go && (await $`git status --porcelain`.text()).trim()) {
  console.error('the working tree has uncommitted changes: commit them first, so the deployed commit describes the binary')
  process.exit(2)
}
/** What the new host's /health must answer (rooms-host.ts HEALTH). */
const HEALTH_MARK = `"service":"tosijs-rooms","commit":"${commit}"`

const UNIT = `[Unit]
Description=tosijs-platform rooms host (D26)
After=network-online.target
Wants=network-online.target

[Service]
User=tosijs-rooms
Group=tosijs-rooms
ExecStart=/opt/tosijs-rooms/tosijs-rooms-host --data /var/lib/tosijs-rooms --port ${PORT} --host 127.0.0.1
Restart=always
RestartSec=2
MemoryMax=256M
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ReadWritePaths=/var/lib/tosijs-rooms
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
CapabilityBoundingSet=
LockPersonality=true

[Install]
WantedBy=multi-user.target
`

// No preview_site import: that gates on the invite cookie, and rooms are
// called by games and agents. The host itself requires a guest token.
const FRAGMENT = `# Written by tosijs-platform scripts/deploy-rooms-host.ts. Do not hand-edit.
${HOSTNAME} {
	# The host reads at most 4 KB of body (rooms-host.ts ROOMS_BODY_LIMIT).
	request_body {
		max_size 16KB
	}
	reverse_proxy 127.0.0.1:${PORT}
	log {
		output file /var/log/caddy/rooms.log {
			roll_size 10MiB
			roll_keep 3
		}
	}
}
`

console.log('building the executable…')
await $`bun run build:rooms-host --define ${`ROOMS_HOST_COMMIT=${JSON.stringify(commit)}`}`.quiet()
const size = (Bun.file(BINARY).size / 1e6).toFixed(0)

console.log(`\nplan (${go ? 'GO' : 'DRY RUN'}):
  upload   ${BINARY} (${size} MB, commit ${commit}) → /opt/tosijs-rooms/tosijs-rooms-host (previous kept as .prev)
  service  tosijs-rooms.service as user tosijs-rooms, 127.0.0.1:${PORT}, data /var/lib/tosijs-rooms
  route    https://${HOSTNAME} → 127.0.0.1:${PORT} (/srv/preview/_sites/tosijs-rooms.caddy, validated before reload)`)
if (!go) {
  console.log('\nDRY RUN: nothing changed. Run again with --go to deploy.')
  process.exit(0)
}

// A private folder of its own on the box, never a fixed name in its shared
// /tmp (0.4.0 review S5; rooms-host-remote.ts says why). The remote script
// checks the upload against this sha256 before installing it, and removes the
// folder when it is done.
const sha256 = new Bun.CryptoHasher('sha256').update(await Bun.file(BINARY).arrayBuffer()).digest('hex')
const stage = (await $`ssh ${target} ${MAKE_STAGE}`.text()).trim()
if (!STAGE_PATTERN.test(stage)) {
  console.error('the box did not make a staging folder')
  process.exit(1)
}
const upload = await $`scp -q ${BINARY} ${`${target}:${stage}/${STAGED_BINARY}`}`.nothrow()
if (upload.exitCode !== 0) {
  await $`ssh ${target} rm -rf ${stage}`.nothrow()
  process.exit(upload.exitCode)
}
const remote = remoteScript({ unit: UNIT, fragment: FRAGMENT, port: PORT, healthMark: HEALTH_MARK, commit })
const result = await $`ssh ${target} bash -s ${stage} ${sha256} < ${new Response(remote)}`.nothrow()
if (result.exitCode !== 0) process.exit(result.exitCode)

let healthy = false
for (let i = 0; i < 20 && !healthy; i++) {
  healthy = await fetch(`https://${HOSTNAME}/health`).then(
    async (r) => r.ok && (await r.text()).includes(HEALTH_MARK),
    () => false
  )
  if (!healthy) await Bun.sleep(1500)
}
if (!healthy) {
  console.log(`the service runs, but https://${HOSTNAME}/health does not answer as commit ${commit} yet (certificate?)`)
  process.exit(1)
}
console.log(`live: https://${HOSTNAME} (commit ${commit})\n`)
// /health says the right executable answers; this says it works through
// Caddy the way a game uses it (scripts/verify-rooms.ts).
const verified = await $`bun ${`${import.meta.dir}/verify-rooms.ts`} ${`https://${HOSTNAME}`}`.nothrow()
process.exit(verified.exitCode)
