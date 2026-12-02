/**
 * Turn a fresh clone of tosijs-platform into the start of someone else's
 * project. What they make is theirs, so nothing in it should read as ours:
 *
 * - our logos go (LICENSE-LOGOS lists them; a test keeps this list in step
 *   with it), and the site's own logo and favicon become a neutral
 *   placeholder from create-script/placeholder (call this before deleting
 *   create-script/);
 * - the sample posts lose the logo images they showed;
 * - package.json loses the library's identity (author, licence, repository,
 *   what it publishes) and becomes private;
 * - the README describes their project, not service-compris;
 * - the platform's Apache-2.0 licence stays with the code it covers, as
 *   LICENSE-tosijs-platform, so LICENSE is free for their own choice.
 *   LICENSE-CONTENT goes: CC0 content needs no notice.
 */
import fs from 'fs'
import path from 'path'

/** Files of ours a new project does not get. */
export const REMOVED = [
  'LICENSE-CONTENT',
  'LICENSE-LOGOS',
  'inconsequence-logo.sketch',
  'assets/service-compris.png',
  'public/logo.webp',
  'initial_state/storage/public/favicon.svg',
  'initial_state/storage/blog/tosi-favicon.png',
  'initial_state/storage/blog/react-tosijs.png',
]

/** Placeholder file → the site file it replaces. */
export const PLACEHOLDERS = {
  'logo.svg': 'public/logo.svg',
  'logo.png': 'public/logo.png',
  'favicon.ico': 'public/favicon.ico',
}

/** package.json fields that describe the service-compris library, not a site. */
export const LIBRARY_FIELDS = [
  'keywords',
  'homepage',
  'repository',
  'bugs',
  'license',
  'author',
  'files',
  'main',
  'types',
  'exports',
  'peerDependencies',
  'peerDependenciesMeta',
  'releaseDoctor',
]

const SEED_IMAGE = /<p><img src="\/stored\/blog\/(?:tosi-favicon|react-tosijs)\.png"[^>]*><\/p>/g

const readme = (projectName) => `# ${projectName}

A site built on [tosijs-platform](https://github.com/tonioloewald/tosijs-platform):
[tosijs](https://github.com/tonioloewald/tosijs) in the browser, Firebase behind it.

## Commands

\`\`\`bash
bun start              # dev server at https://localhost:8020
bun start-emulated     # with the Firebase emulators
bun seed               # seed the emulators from initial_state/
bun initial-deploy     # the first deploy; then \`bun run setup\` gives your admin account its roles
bun run deploy         # every deploy after that, checked from outside when it finishes
\`\`\`

\`public/logo.svg\`, \`public/logo.png\` and \`public/favicon.ico\` are placeholders: replace them
with your own.

## Licence

The tosijs-platform code this project started from is Apache-2.0
(\`LICENSE-tosijs-platform\`): keep that file with it. What you add is yours, to license as you
choose.
`

/**
 * @param {string} projectPath the fresh clone
 * @param {{ projectName: string }} options
 */
export function makeItTheirs(projectPath, { projectName }) {
  const at = (p) => path.join(projectPath, p)

  for (const [from, to] of Object.entries(PLACEHOLDERS)) {
    fs.copyFileSync(at(path.join('create-script/placeholder', from)), at(to))
  }
  for (const p of REMOVED) fs.rmSync(at(p), { force: true })
  const assets = at('assets')
  if (fs.existsSync(assets) && fs.readdirSync(assets).length === 0) fs.rmdirSync(assets)

  const posts = at('initial_state/firestore/blog%3Apost.json')
  if (fs.existsSync(posts)) {
    const docs = JSON.parse(fs.readFileSync(posts, 'utf8'))
    for (const doc of docs) {
      if (typeof doc.content === 'string') doc.content = doc.content.replace(SEED_IMAGE, '')
    }
    fs.writeFileSync(posts, JSON.stringify(docs, null, 2) + '\n')
  }

  const pkgPath = at('package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  for (const field of LIBRARY_FIELDS) delete pkg[field]
  pkg.description = 'A tosijs-platform site'
  pkg.private = true
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n')

  if (fs.existsSync(at('LICENSE'))) fs.renameSync(at('LICENSE'), at('LICENSE-tosijs-platform'))
  fs.writeFileSync(at('README.md'), readme(projectName))
}
