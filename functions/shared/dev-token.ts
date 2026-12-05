/**
 * The claims a dev identity token carries (`bun run serve:local` only), read
 * without checking its signature: the host checks it. A token is
 * `dev.` + base64url(JSON claims) + `.` + the host's HMAC (0.4.0 review S7);
 * the client reads the claims to show who it is signed in as.
 *
 * Shared by the client (src/firebase.ts) and its test, so the format has one
 * reader (0.5.0 re-review: the client still decoded the unsigned format).
 */
export const DEV_TOKEN_PREFIX = 'dev.'

export function devTokenClaims(token: string): Record<string, unknown> | null {
  if (!token.startsWith(DEV_TOKEN_PREFIX)) return null
  const payload = token.slice(DEV_TOKEN_PREFIX.length).split('.')[0]
  try {
    const claims = JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
    return claims && typeof claims === 'object' && !Array.isArray(claims) ? claims : null
  } catch {
    return null
  }
}
