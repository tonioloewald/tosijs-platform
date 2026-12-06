# Upstream asks live on the virta board

Findings this repo depends on in other projects are tracked on the virta board, in the
`tosijs-platform` project. If the upstream project is itself on the board, they are filed in
that project. A repo that is not on the board still gets a GitHub issue, because filing a board
task for it would enroll it. The previous contents are archived in
`reference/archive/UPSTREAM-2026-09-26.md`.

## Filed

### firebase-tools: a deploy silently takes over another codebase's function of the same name and region

**Filed 2026-12-06:** https://github.com/firebase/firebase-tools/issues/11670 (board #4850),
from tosijs-platform's 0.6.0 review (B1; `reviews/0.6.0-pre-tag-review.md`).

The review found it by reading the firebase-tools 15.38.1 source. Before filing, it was
reproduced on the sandbox: two throwaway codebases in europe-west2, and the function was
deleted afterwards. The second codebase's deploy updated and relabelled the first's function
with no prompt or warning, **even without `--force`**. The issue has the repro and the code
references.

The guard that works around it is `functionTakeovers` in `scripts/sandbox-lib.js`, run by
`deploy.js` and the provisioner before any deploy. Drop the guard only once a released
firebase-tools refuses this itself, and check that against a live repro.
