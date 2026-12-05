/*
Doc-site configuration for service-compris: https://service-compris.tosijs.net

Built by `scripts/site.ts` with tosijs-ui/site's `buildSite` into `docs/`,
which GitHub Pages serves from `main`. `docs/` is OUTPUT, wiped on every
build: the sources are the markdown files named below. loewald.com is a host
that runs the platform; this site documents the platform itself.
*/

import { readFileSync } from 'fs'
import { defineSiteConfig } from 'tosijs-ui/site'
import pkg from './package.json'

// One list of accepted advisories, each with its reason and expiry: release-
// doctor's (package.json releaseDoctor.auditExemptions), not a second copy.
const exemptions = pkg.releaseDoctor.auditExemptions as Record<string, { reason: string; expires: string }>

export default defineSiteConfig({
  name: 'service-compris',
  description:
    'A JSON manifest becomes collections, schemas and access rules on a running host: Firebase, or one Bun process on SQLite.',
  baseUrl: 'https://service-compris.tosijs.net',
  host: 'github-pages',
  favicon: '/service-compris.png',
  logo: 'service-compris.png',

  // tosijs-ui's doc site is 8787 and tosijs-product's 8788; loewald.com's dev
  // server is 8020.
  port: 8789,

  projectLinks: {
    tosijs: 'https://tosijs.net',
    github: 'https://github.com/tonioloewald/tosijs-platform',
  },
  navbarLinks: [
    { href: 'https://tosijs.net', label: 'tosijs', icon: 'tosi' },
    { href: 'https://ui.tosijs.net', label: 'tosijs-ui', icon: 'tosi' },
    { href: 'https://github.com/tonioloewald/tosijs-platform', label: 'github', icon: 'github' },
    { href: 'https://www.npmjs.com/package/service-compris', label: 'npmjs', icon: 'npm' },
  ],

  // Prose and reference, so a code fence is an illustration: nothing runs, and
  // an html or css fence is never injected into the page.
  liveExamples: 'no-code',

  // What the site publishes, file by file, so nothing internal rides along
  // (reviews/, the roadmap's working notes, reference/archive and design).
  docPaths: [
    'README.md',
    'BETA.md',
    'CHANGELOG.md',
    'DECISIONS.md',
    // FIRESTORE_API, BLOG_COMPONENT and PAGE_COMPONENT describe the model before
    // the pivot (hierarchical roles, COLLECTIONS.post, page.ts) and stay off the
    // site until they are rewritten (0.5.0 review M2). The rest carry a banner.
    'reference/CLOUD_FUNCTIONS.md',
    'reference/ESM_MODULES.md',
    'reference/PREFETCH.md',
    'reference/GEN_ENDPOINT.md',
    'reference/STORED_ENDPOINT.md',
    'reference/SCHEMA_VALIDATION.md',
  ],
  // The intermediate corpus goes in the gitignored build directory.
  docsJson: 'build/site-docs.json',

  // The build writes llms.txt at the PROJECT ROOT, then copies it into the
  // site, so by default it replaces the hand-written one there (it did, once;
  // the version-stamp test caught it). Handing it our own file keeps that file
  // authoritative, serves it at /llms.txt, and leaves the tree clean.
  llmsTxt: () => readFileSync('llms.txt', 'utf8'),

  // The logo (CC BY 4.0, LICENSE-LOGOS) at the web root.
  staticDirs: ['site'],

  audit: {
    allow: Object.entries(exemptions).map(([advisory, { reason, expires }]) => ({ advisory, reason, expires })),
  },
})
