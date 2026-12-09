# After-action reports

Newest first. Facts, not analysis (tosijs-coding-practices releasing.md step 10).

## 0.8.2 — 2026-12-09

- Went well: the owner's rule ("not to expose our security rules to someone
  who is violating them") went from a remark to D35 in one session. Native
  checked each changed answer against the app before the tag, and the app
  needed nothing. The review drove the owner's SQL-injection example through
  `/docs` and found it already holds.
- Didn't: B1 was mine. Adding an "Unreleased" section replaced the
  `## 0.8.1` heading instead of adding above it, so 0.8.1's entry read as
  0.8.2's and went out on the doc site. A version-stamps test and a new
  release-doctor check (practices f890468) now catch it. The first fix also
  missed a sibling catch 25 lines below (m1), and the headline claimed a
  host-wide property that only five endpoints met (M1).
- Surprised: the dry run takes `-f tag=main` before tagging. Given the tag,
  it fails before the tag exists and fails "tags ahead of npm" after.
- Friction: I chained the tag and the real publish onto a dry run without
  checking its result. The dry run had failed. I cancelled the real run in
  its build job, before it could stage. Check each step's result before the
  next one starts.
- Cycle: pre-tag review BLOCK (B1, docs), cleared by its test and Tier 0, as
  v17 says, with no model re-review. Deferred: #5069 to #5075.

## 0.8.1 — 2026-12-09

- Went well: running the store suite against the Firestore emulator, not
  only memory and SQLite, found two refusals the size docs don't spell out: a
  1,048,487-byte limit on one string at any depth (single-field 1 MiB test
  documents failed it), and the emulator's "maximum entity size" wording for a
  merge. The public-surface test caught a new rejection reason in the published
  write pipeline (a patch must not widen it), so the check moved to `/doc` and
  the commit. The tarball import caught a stale `dist-lib` file;
  `build:lib` now clears `dist-lib` first.
- Didn't: the fix for M1 (narrowing the refusal regex) brought in a quadratic
  regex, the #5008 class again, and the re-review caught it (m1). The guard
  also broke MemoryStore's transaction write order (M3) before the review
  found it. A test faked a Timestamp with a plain object, so it hid the
  reference-shape undercount (M2).
- Surprised: JSON under 1 MB can be over 1 MiB stored, because every number
  is 8 bytes. The value limit binds strings and bytes, not a map or an array
  as a whole.
- Friction: refusing on SQLite and memory what they used to store is breaking
  for local hosts. release-doctor flagged it as breaking in a patch, and the
  CHANGELOG records why it stays a patch.
- Cycle: pre-tag review GO_WITH_FOLLOWUPS (M1–M5 fixed before the tag); the
  re-review of those fixes GO_WITH_FOLLOWUPS (m1 fixed). No BLOCK. Deferred:
  #5056–#5060. Transparent overflow to storage is held for later, per the owner.

## 0.8.0 — 2026-12-08

- Went well: four features the consumer asked for mid-release (link previews,
  QR pairing, account deletion, a sign-in link) were each designed with the
  owner first (D32, D33) and verified live on the sandbox before the consumer
  wired its side. The owner's own review question (should an install link show
  the proposal before sign-in?) found a real exposure going back to 0.4.0.
- Didn't: B1, a quadratic scanner on anonymous input: the fourth recurrence of
  that class (#5008 is the class gate). The session-end mechanism drew four
  findings in a row (M2, F2, FB2, R1) before its single redeem-side check
  settled it; each fix was right and still left a door the next review found.
  An edit of mine crossed the consumer's deploy from the shared checkout; it
  redeployed from the commit.
- Surprised: two security fixes' ranges were wider than the review guessed
  (#4898 back to 0.2.0, #4888 to 0.3.0), found by checking against the tags.
  `cleanUrls` redirects `/index.html`, which the sandbox check (a GitHub Pages
  site) couldn't show.
- Friction: three review passes (full, then two scoped) for one release, each
  over code written after the last; running each in a pinned worktree kept
  their bases fixed while fixes continued on main.
- Cycle: B1 blocked; its remediation held, and both re-reviews found majors in
  code they hadn't seen before (FB2, R1), not in the B1 fix itself.

## 0.7.0 — 2026-12-06

- Went well: the owner's design question (a bespoke App Store endpoint, or stored ajs) was
  settled before code, as D30, and the first universal-endpoint piece shipped with its own
  install gate (D12). Live checks went through the real deploy each time: the lazy `/run` and
  the B1 refusal were both confirmed in Cloud Functions, and the new predeploy hook ran inside a
  real deploy. The two gates the reviews had skipped (emulator conformance, the token-gated
  live-site checks) were run before the tag instead of carried.
- Didn't: B1. tjs-lang's VM merges its stateful core atoms into every VM, and `capabilities: {}`
  gates only some of them. The design said "exactly its capabilities" and no test pinned the
  atom table the VM actually exposed. F1 came from new feature code (#4871), merged after the
  first review and caught by the re-review: a revocation that lands before a claim had nowhere
  to go.
- Surprised: Apple staff's forum answer that each family member's transaction has its own
  originalTransactionId, contradicting what the consumer believed (and what the design would
  otherwise have keyed on). The owner reframed shared hosts mid-release (D31): sharing came from
  Blaze's project limit, not from design.
- Friction: four consumer requests arrived during the release (claims, family sharing, feed
  refusals, a derive-order bug). Building them on a separate worktree kept the running review's
  basis stable, at the cost of a second review pass.
- Cycle: B1 blocked; its remediation held, and the re-review found one major in code it had not
  seen before (F1), not in the remediation.

## 0.6.0 — 2026-12-06

- Went well: the feature was proved on the sandbox before review. A second, shared host stood
  beside the sandbox's own, and each host's deploys were checked to leave the other's
  functions, rules, indexes and data alone. The claim and the first install ran on the shared
  host, which has no Hosting. The reviews then found what the sandbox couldn't: a takeover by
  function name, which the sandbox missed only because the test host picked another region.
- Didn't: BETA.md asserted that the firebase CLI refuses another codebase's function, and it
  doesn't. The first remediation fixed one caller of five (M1 reached deploy.js only), and its
  tests pinned helpers instead of call sites, so reverting a call site stayed green. Each
  mistake became a class test.
- Surprised: firebase-tools files an existing function into the deploying codebase by name
  before it reads the label. And the .env grammar, Auth claims and the default compute account
  are all project-wide doors a shared host can walk through.
- Friction: three reviews (pre-tag BLOCK, re-review GO_WITH_FOLLOWUPS, then the re-review's
  majors fixed with counterfactuals run). The production deploy is blocked by the auto-mode
  classifier, so the owner runs it.
- Cycle: B1 plus M1 to M4 → a149c52 → re-review: no blocker, five majors in the remediation's
  own guards → one shared guard (hostRefusal) and one pre-deploy check (preDeployRefusals),
  with call sites pinned → 796e723.
- Found along the way: revoking a human reaches their agent tokens seconds late on the live
  sandbox (#4846). Roles claims outlive role removal: 0 stale in production, many in the
  sandbox (#4851).

## 0.5.0 — 2026-12-05

- Went well: the pre-tag review earned its cost. It found a regression the 0.4.0 remediation
  had just shipped to production (a482ff4's shared ceiling per Hosting edge), two fail-open
  shapes in the headline feature's grants and an existence oracle; each was fixed as a class
  with a test that fails on revert, and the re-review cleared all three. The interim limiter
  fix went to loewald.com within the hour, at the owner's go. Firestore conformance ran on an
  emulator at another port (39/39) after three reviews in a row skipped it.
- Didn't: the limiter fix was deployed before the review that found its flaw; a bystander test
  stopped at 5 requests of a 60 ceiling. A merged main once failed preflight and was pushed,
  because `preflight | tail` hid the exit status (fixed within minutes).
- Surprised: Firebase Hosting reaches a function from Google's own addresses, not Fastly's,
  though Fastly serves its front. The owner's choice ("check the edge's own address") held;
  the range list followed the measurement (1873 hosted requests, all in goog.json less
  cloud.json). A test's addresses collided with another file's through the process-wide limiter.
- Friction: four reviews of one release (pre-tag, re-review, plus 0.4.0's two follow-up passes)
  and a long follow-up list; the second-range items were done in a worktree while the review
  ran, so HEAD never moved under it.
- Cycle: B1 in a remediation → STOP flag → measured first, then a class fix (trust anchor, not
  a shared limit) → re-review GO_WITH_FOLLOWUPS with one major (the refresh never ran) → fixed.
- Shipped: staged, 2FA-approved and verified by the workflow (`latest` → 0.5.0; a registry
  install imports and runs the pipeline under Node). loewald.com deployed from 05107bc, with hosted
  traffic confirmed classified hosted; the rooms host from 25f557a, its new live check 14/14 on the
  staging script's first run. Four advisories published after both.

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
