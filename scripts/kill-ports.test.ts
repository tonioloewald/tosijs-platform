/**
 * kill-ports stops only what this repo starts (0.4.0 review V3).
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { test, expect } from 'bun:test'
// @ts-ignore - a .js script
import { isOurs } from './kill-ports.js'

test('the emulators and our Bun hosts are ours', () => {
  for (const command of [
    'java -Dgoogle.cloud_firestore.debug_log_level=FINE -jar /Users/x/.cache/firebase/emulators/cloud-firestore-emulator-v1.19.7.jar --host 127.0.0.1 --port 8080',
    'node /Users/x/.npm/_npx/abc/node_modules/.bin/firebase emulators:start --only auth,functions,firestore',
    'bun functions/src/adapters/bun/serve.ts --data .local',
    'bun /repo/functions/src/adapters/bun/rooms-host.ts --data /tmp/x --port 5101',
  ]) {
    expect([command, isOurs(command)]).toEqual([command, true])
  }
})

test('anything else on those ports is not', () => {
  for (const command of [
    '/usr/bin/python3 -m http.server 8080',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --type=renderer',
    'node /Users/x/other-project/server.js',
    'bun run dev.ts',
  ]) {
    expect([command, isOurs(command)]).toEqual([command, false])
  }
})
