import * as path from 'path'
import { statSync, readFileSync } from 'fs'
import { watch } from 'chokidar'
import { gzipSync } from 'zlib'
import { checklistHandler, checklistDirFor } from 'tosijs-ui/site'
import { CHECKLIST_ENDPOINT_SNIPPET } from 'tosijs-ui/checklist-client'

const PROJECT_ROOT = import.meta.dir

const PUBLIC_DIR = path.resolve(PROJECT_ROOT, 'public')
// The dev server builds ONLY here. `dist/` is what `firebase deploy` uploads,
// and this server used to rebuild it on every change, with whatever project
// the checkout pointed at. A deploy switches that project and rebuilds
// `dist/`, so a running dev server raced it: on 2026-11-27 the two deleted
// each other's files and the deploy failed, and the other outcome was a
// production upload of a client built for the sandbox.
const BUILD_DIR = path.resolve(PROJECT_ROOT, 'build')

const isSPA = true

let isBuilding = false
let buildQueued = false
let lastBuildFailed = false

async function build() {
  if (isBuilding) {
    buildQueued = true
    return
  }

  isBuilding = true
  console.time('build')

  try {
    const result = await Bun.build({
      entrypoints: ['./src/index.ts'],
      outdir: './build',
      sourcemap: 'linked',
      minify: true,
      // tosijs-ui lazily imports tjs-lang (live-example) and codemirror; without
      // splitting Bun inlines those dynamic imports into the entry bundle.
      splitting: true,
      // The test checklist panel, in this build only (src/index.ts).
      define: { __TOSI_CHECKLIST__: 'true' },
    })
    if (!result.success) {
      if (!lastBuildFailed) {
        console.error('Build to /build failed')
        for (const message of result.logs) {
          console.error(message)
        }
      }
      lastBuildFailed = true
      return
    }
    console.timeEnd('build')

    // Show bundle size with gzip
    const bundlePath = path.join(BUILD_DIR, 'index.js')
    try {
      const bundleContent = readFileSync(bundlePath)
      const gzipped = gzipSync(bundleContent)
      const rawSize = (bundleContent.length / 1024).toFixed(1)
      const gzipSize = (gzipped.length / 1024).toFixed(1)
      console.log(`  index.js: ${rawSize} KB (${gzipSize} KB gzipped)`)
    } catch (e) {
      // Ignore if file doesn't exist
    }

    if (lastBuildFailed) {
      console.log('Build recovered')
    }
    lastBuildFailed = false
  } finally {
    isBuilding = false
    if (buildQueued) {
      buildQueued = false
      build()
    }
  }
}

// The client imports from all three (0.4.0 review C5: only ./src was watched).
watch(['./src', './extensions', './functions/shared']).on('change', build)

build()

// Every page this server sends says it can be asked for the checklist.
function markForChecklist(html: string): string {
  return html.replace('<head>', `<head>${CHECKLIST_ENDPOINT_SNIPPET}`)
}

function serveFromDir(config: {
  directory: string
  path: string
}): Response | null {
  let basePath = path.join(config.directory, config.path)
  const suffixes = ['', '.html', 'index.html']

  for (const suffix of suffixes) {
    try {
      const pathWithSuffix = path.join(basePath, suffix)
      const stat = statSync(pathWithSuffix)
      if (stat && stat.isFile()) {
        if (pathWithSuffix.endsWith('.html')) {
          return new Response(markForChecklist(readFileSync(pathWithSuffix, 'utf8')), {
            headers: { 'Content-Type': 'text/html; charset=utf-8' },
          })
        }
        return new Response(Bun.file(pathWithSuffix))
      }
    } catch (err) {}
  }

  return null
}

const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

// The test checklist an agent posts (`tosijs-checklist post checks.json`) and
// the owner answers on any page of this server (practices testing.md).
// This machine only: the list and its answers are the owner's, and this
// server listens on every interface.
const checklist = checklistHandler({
  dir: checklistDirFor(PROJECT_ROOT),
  admit: (request) => LOOPBACK.has(server.requestIP(request)?.address ?? ''),
})

const server = Bun.serve({
  port: 8020,
  tls: {
    key: Bun.file('./tls/key.pem'),
    cert: Bun.file('./tls/certificate.pem'),
  },
  async fetch(request) {
    let reqPath = new URL(request.url).pathname
    console.log(request.method, reqPath)

    const answered = await checklist(request)
    if (answered) return answered

    if (reqPath === '/') reqPath = '/index.html'

    // check public
    const publicResponse = serveFromDir({
      directory: PUBLIC_DIR,
      path: reqPath,
    })
    if (publicResponse) return publicResponse

    // check /.build
    const buildResponse = serveFromDir({ directory: BUILD_DIR, path: reqPath })
    if (buildResponse) return buildResponse

    if (isSPA) {
      const spaResponse = serveFromDir({
        directory: PUBLIC_DIR,
        path: '/index.html',
      })
      console.log(spaResponse)
      if (spaResponse) return spaResponse
    }
    return new Response('File not found', {
      status: 404,
    })
  },
})

console.log(`Listening on https://localhost:${server.port}`)
