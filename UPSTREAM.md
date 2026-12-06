# Upstream asks live on the virta board

Findings this repo depends on in other projects are tracked on the virta board, in the
`tosijs-platform` project. If the upstream project is itself on the board, they are filed in
that project. A repo that is not on the board still gets a GitHub issue, because filing a board
task for it would enroll it. The previous contents are archived in
`reference/archive/UPSTREAM-2026-09-26.md`.

## Drafted, waiting for the owner to file

### firebase-tools: a deploy silently takes over another codebase's function of the same name and region

For GitHub `firebase/firebase-tools`, from tosijs-platform's 0.6.0 review (B1;
`reviews/0.6.0-pre-tag-review.md`). Only the owner files in another project.
The guard that works around it is `functionTakeovers` in `scripts/sandbox-lib.js`;
drop that guard when upstream refuses this itself.

> **Deploying a codebase silently updates and relabels an existing 2nd-gen function owned by another codebase**
>
> firebase-tools 15.38.1. Two codebases in one project, each exporting an HTTPS function with the
> same id, deployed to the same region:
>
> 1. `firebase deploy --only functions:app` (codebase `app`) creates `doc` in `us-central1`.
> 2. `firebase deploy --only functions:host --force` (codebase `host`, also exporting `doc`, same region).
>
> Expected: step 2 refuses, because `doc` belongs to codebase `app`.
> Actual: step 2 plans an **update** of `doc`, deploys codebase `host`'s code to it, and relabels it
> `firebase-functions-codebase: host`, with no prompt or warning. Codebase `app`'s next deploy takes it back.
>
> Where (as read at 15.38.1):
> - `groupEndpointsByCodebase` (`deploy/functions/functionsDeployHelper.js:126-143`) files existing
>   functions into the deploying codebase by `projects/<p>/locations/<region>/functions/<id>` before
>   it looks at the codebase label;
> - `validate.endpointsAreUnique` (`validate.js:197`) compares only the codebases inside one deploy;
> - `checkForIllegalUpdate` refuses only a change of trigger type or generation;
> - `cloudfunctionsv2.js:286` writes the deploying codebase's label.
>
> Suggested fix: in `prepare` or `validate`, refuse (or at least prompt without `--force`) when an
> existing endpoint with the same name carries another codebase's label.
