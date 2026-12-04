# After-action reports

Newest first. Facts, not analysis (tosijs-coding-practices releasing.md step 10).

## 0.4.0 — 2026-12-04

- Went well: staged by the OIDC workflow on the first real run after a green dry run, approved,
  and verified (`latest` → 0.4.0, `beta` untouched). A registry install imports the main entry,
  and the asset manager imports once its optional peers are installed. The backup, the
  loewald.com deploy, the rooms host deploy and three GitHub advisories all went out before the
  tag.
- Didn't: the first dry run failed. A rooms test got 429 on Linux CI, because rate limits are
  process-wide and CI's file order spent loopback's budget first. It passed on macOS in every run.
- Surprised: CI's `npm install` printed that the pinned tjs-lang 0.14.0 was deprecated for a
  security advisory (GHSA-q4jm-6mqc-w3g2); it was moved to 0.14.2 before the tag. The site size
  recorded at the tag (1359 KB gz) counted stale chunks in `dist/`; the real figure is 857 KB,
  corrected after the tag.
- Friction: approval sat staged for about an hour; the workflow's wait outlasted it.
- Cycle: dry run red (429) → each test gets its own address → green.

## 0.2.1 — 2026-09-26

- Went well: both virta-reported fixes landed with live evidence. A 5-way same-id race gave
  exactly one 200, one `_seq`, and a 409 on a changed rewrite. The provenance ceremony caught an
  inconsistency the first fix introduced, where a human and their agent were named differently.
  Staged to served in about 3 minutes.
- Didn't: the #28 fix took three reviews. The first found that `derive:principal` still used
  `userIds[0]`, and that the name could fall back to an email. The second found that `/claim` named
  owners' role documents after their email, so "curated when owned" published it. The third had 0
  blockers.
- Surprised: the email exposure predates 0.2.1 (0.2.0 already published a claimed owner's email),
  and the audit found one email-named role document on virta.
- Friction: the owner's `_by.name` decision was needed mid-release, since no default was safe.
- Cycle: correctness/security B2 → the remediation was incomplete (it missed /claim) → the fix
  was moved to where `_by` is produced → cleared.

## 0.2.0 — 2026-09-26

- Went well: the first publish through the shared OIDC + staged workflow. It was staged,
  2FA-approved about 7.5 minutes later, and verified: published bytes equal the staged tarball,
  `latest` → 0.2.0, and the registry smoke test passed. Live checks (emulator 53/0 with the
  switch on, sandbox 17 + 94) were run and recorded before the tag.
- Didn't: the first real run failed at Stage with E401. The npm Trusted Publisher entry named a
  different repo from the one publishing (`tosijs-platform`). Nothing reached npm.
- Surprised: `functions/package-lock.json` can't be made `npm ci`-clean (an npm napi-rs
  binding bug), and committing it would likely break Cloud Build deploys. The emulator silently
  loaded the production switch file and made every platform collection inaccessible until its
  registry was seeded.
- Friction: the template assumed `build` is the package build, and a dry run on a tag always
  fails reconciliation. Both are now filed on or fixed in tosijs-coding-practices.
- Cycle: the publish-flow review blocked on version metadata, which reappeared as the consumer
  review's docs blocker in the same files. Remediated once; the re-review found 0 blockers.

## 0.3.0 — 2026-09-30

- **What shipped:** storage areas (`/blob`), Node 22, SSR/social-preview fixes. `latest` on npm; verify-only run green; deployed to loewald.com (functions, storage.rules, hosting).
- **What went wrong:** the first review BLOCKed on two security holes in new code, and two remediations each BLOCKed again (loop flag). Each round re-proved "areas are unreachable" for the readers in view: `/stored` (Admin SDK) was missed until an inventory of every bucket reader was made. Separately, Hosting silently replaced function-set CSP headers. That was found only by testing through Hosting, not the function URL.
- **What to keep:** inventory every reader/writer before claiming an invariant holds as a class; allowlists over denylists for legacy readers; live checks must name the path they exercise (function URL vs Hosting); a positive control makes a 404 meaningful.
- **Process note:** the staged publish's approval landed after the 60-minute window; verify_only completed it.
