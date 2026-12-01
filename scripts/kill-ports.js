#!/usr/bin/env bun
/**
 * `bun run kill-ports`: free the emulator ports in firebase.json (UI, functions,
 * hosting, Firestore, auth, storage), which `serve:local` also uses (5001).
 *
 * Only processes LISTENING on those ports, and only ours: the Firebase
 * emulators (firebase-tools and its Java emulators) and this repo's Bun hosts.
 * Anything else listening there is named and left alone, and the script exits
 * 1, so `start-emulated` stops with a reason instead of failing later.
 * It used to be `lsof -ti:<ports> | xargs kill -9`, which also killed every
 * CLIENT connected to a port (browser tabs on serve:local included) and
 * whatever unrelated server held one (0.4.0 review V3).
 *
 * Each process gets TERM, and KILL only if it is still there 3 s later.
 * Every process signalled is printed.
 */
import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'

const root = join(import.meta.dir, '..')
const emulators = JSON.parse(readFileSync(join(root, 'firebase.json'), 'utf8')).emulators ?? {}
const ports = Object.values(emulators)
  .map((e) => (e && typeof e === 'object' ? e.port : undefined))
  .filter((p) => Number.isInteger(p))

/** Whether a command line is one this repo starts on those ports. */
export const isOurs = (command) =>
  /firebase|emulator|adapters\/bun\/(serve|rooms-host)\.ts/i.test(command)

const listeners = (port) => {
  try {
    return execFileSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map(Number)
  } catch {
    return [] // lsof exits 1 when nothing matches
  }
}

const commandOf = (pid) => {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

if (import.meta.main) {
  const ours = new Map()
  let foreign = 0
  for (const port of ports) {
    for (const pid of listeners(port)) {
      const command = commandOf(pid)
      if (isOurs(command)) ours.set(pid, { port, command })
      else {
        foreign++
        console.error(`port ${port}: pid ${pid} is not ours, left running: ${command.slice(0, 120)}`)
      }
    }
  }
  for (const [pid, { port, command }] of ours) {
    console.log(`port ${port}: stopping pid ${pid}: ${command.slice(0, 120)}`)
    try {
      process.kill(pid, 'SIGTERM')
    } catch {}
  }
  if (ours.size) {
    await Bun.sleep(3000)
    for (const [pid] of ours) {
      if (alive(pid)) {
        console.log(`pid ${pid} still running after TERM: KILL`)
        try {
          process.kill(pid, 'SIGKILL')
        } catch {}
      }
    }
  }
  if (foreign) {
    console.error(`${foreign} port(s) held by other programs: stop them yourself, or use other ports`)
    process.exit(1)
  }
}
