#!/usr/bin/env bun
/*
The doc site, https://service-compris.tosijs.net (service-compris-site.config.ts).

  bun run site          build, then serve it at https://localhost:8789 (with test checklists)
  bun run build:site    build into docs/ and exit

docs/ is the generated site GitHub Pages serves from main: commit it after a
build, and never edit it by hand.
*/
import siteConfig from '../service-compris-site.config'
import { buildSite, devServer } from 'tosijs-ui/site'

if (process.argv.includes('--build')) {
  process.exit((await buildSite(siteConfig)) ? 0 : 1)
}
// The dev server builds once on start and rebuilds on change.
await devServer(siteConfig, { build: () => buildSite(siteConfig) })
