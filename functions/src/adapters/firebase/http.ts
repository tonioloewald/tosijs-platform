/**
 * The HTTP port (`http.ts`) on Cloud Functions: a handler becomes a v2
 * `onRequest` function, always deployed publicly invocable. Our own RBAC
 * decides what a caller may DO (endpoint-options.ts says why this is set in
 * code, on every deploy).
 *
 * `secrets` names the secrets the endpoint reads (secrets.ts); Cloud Functions
 * mounts only the ones a function declares. `timeoutSeconds` raises the
 * default 60-second request limit for an endpoint that needs longer.
 *
 * Every function runs in the host's region (`HOST_REGION`, #4844). It is read
 * from the environment, not a deploy parameter: the CLI hands the host's
 * `.env` to the code it inspects at deploy, and a parameter missing from that
 * file would stop the deploy at a prompt.
 */
import { onRequest } from 'firebase-functions/v2/https'
import { defineSecret } from 'firebase-functions/params'
import { PUBLIC_ENDPOINT } from '../../endpoint-options'
import { regionFrom } from '../../../shared/region'
import type { HttpRequest, HttpResponse } from '../../http'
import type { Endpoint } from '../../kernel'

export const firebaseEndpoint = ({ handler, secrets, timeoutSeconds, memory, concurrency }: Endpoint) =>
  onRequest(
    {
      ...PUBLIC_ENDPOINT,
      region: regionFrom(process.env),
      ...(secrets?.length ? { secrets: secrets.map((name) => defineSecret(name)) } : {}),
      ...(timeoutSeconds ? { timeoutSeconds } : {}),
      ...(memory ? { memory } : {}),
      ...(concurrency ? { concurrency } : {}),
    },
    // Since 7.4, firebase-functions types its request and response with
    // Express 5's types, while the port (http.ts) uses Express 4's, matching
    // the `express` this package depends on. The types differ only by what
    // Express 5 removed (`req.param()`, `res.sendfile()`), which no handler
    // calls, so these casts are the one place the two type versions meet.
    (req, res) => handler(req as unknown as HttpRequest, res as unknown as HttpResponse)
  )
