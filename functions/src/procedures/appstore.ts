/**
 * Verifying what the App Store signed (#4842), with Apple's own library
 * (`@apple/app-store-server-library`), never by hand.
 *
 * A notification (`signedPayload`) or a transaction posted by the app at
 * purchase (`signedTransaction`) is a JWS. Apple's `SignedDataVerifier` checks
 * its x5c chain up to the pinned root (Apple Root CA - G3, below), Apple's
 * certificate OIDs, the signature, the bundle id, the environment and, in
 * Production, the app's Apple ID. With online checks (the default here) it
 * also asks Apple's OCSP responder whether the certificates were revoked, and
 * checks their dates against now.
 *
 * Only Production and Sandbox are accepted: the library skips verification for
 * Xcode and LocalTesting data, so those never reach it.
 */
import { createHash, X509Certificate } from 'crypto'
import { Environment, SignedDataVerifier, VerificationException, VerificationStatus } from '@apple/app-store-server-library'
import type { AppStoreCapability, AppStoreEnvironment } from './kinds'

/**
 * Apple Root CA - G3, the root Apple signs App Store data under. Taken from
 * the macOS system root store and checked against the SHA-256 fingerprint
 * Apple publishes at https://www.apple.com/certificateauthority/ (a test
 * pins it). It expires 2039-04-30.
 */
export const APPLE_ROOT_CA_G3_BASE64 =
  'MIICQzCCAcmgAwIBAgIILcX8iNLFS5UwCgYIKoZIzj0EAwMwZzEbMBkGA1UEAwwSQXBwbGUgUm9v' +
  'dCBDQSAtIEczMSYwJAYDVQQLDB1BcHBsZSBDZXJ0aWZpY2F0aW9uIEF1dGhvcml0eTETMBEGA1UE' +
  'CgwKQXBwbGUgSW5jLjELMAkGA1UEBhMCVVMwHhcNMTQwNDMwMTgxOTA2WhcNMzkwNDMwMTgxOTA2' +
  'WjBnMRswGQYDVQQDDBJBcHBsZSBSb290IENBIC0gRzMxJjAkBgNVBAsMHUFwcGxlIENlcnRpZmlj' +
  'YXRpb24gQXV0aG9yaXR5MRMwEQYDVQQKDApBcHBsZSBJbmMuMQswCQYDVQQGEwJVUzB2MBAGByqG' +
  'SM49AgEGBSuBBAAiA2IABJjpLz1AcqTtkyJygRMc3RCV8cWjTnHcFBbZDuWmBSp3ZHtfTjjTuxxE' +
  'tX/1H7YyYl3J6YRbTzBPEVoA/VhYDKX1DyxNB0cTddqXl5dvMVztK517IDvYuVTZXpmkOlEKMaNC' +
  'MEAwHQYDVR0OBBYEFLuw3qFYM4iapIqZ3r6966/ayySrMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0P' +
  'AQH/BAQDAgEGMAoGCCqGSM49BAMDA2gAMGUCMQCD6cHEFl4aXTQY2e3v9GwOAEZLuN+yRhHFD/3m' +
  'eoyhpmvOwgPUnPWTxnS4at+qIxUCMG1mihDK1A3UT82NQz60imOlM27jbdoXt2QfyFMm+YhidDkL' +
  'F1vLUagM6BgD56KyKA=='

/** Apple's published SHA-256 fingerprint for G3. */
export const APPLE_ROOT_CA_G3_SHA256 = '63:34:3A:BF:B8:9A:6A:03:EB:B5:7E:9B:3F:5F:A7:BE:7C:4F:5C:75:6F:30:17:B3:A8:C4:88:C3:65:3E:91:79'

export const appleRoots = (): Buffer[] => [Buffer.from(APPLE_ROOT_CA_G3_BASE64, 'base64')]

/** A DER certificate's SHA-256 fingerprint, in the colon form Apple publishes. */
export const fingerprintOf = (der: Buffer): string => new X509Certificate(der).fingerprint256

/** What a verified notification or transaction says, in Apple's own field names and values. */
export interface AppStoreVerified {
  environment: AppStoreEnvironment
  notificationType: string | null
  subtype: string | null
  notificationUUID: string | null
  /** When Apple signed the notification (or, for a transaction alone, the transaction), in ms. */
  signedDate: number
  transaction: {
    appAccountToken: string | null
    productId: string | null
    type: string | null
    originalTransactionId: string | null
    transactionId: string | null
    purchaseDate: number | null
    expiresDate: number | null
    revocationDate: number | null
    revocationReason: number | null
    inAppOwnershipType: string | null
  } | null
  renewal: { autoRenewStatus: number | null } | null
}

export interface AppStoreVerifier {
  notification(signedPayload: string): Promise<AppStoreVerified>
  transaction(signedTransaction: string): Promise<AppStoreVerified>
}

/** A payload that did not verify; `reason` is Apple's status name, never the payload. */
export class AppStoreRefusal extends Error {
  constructor(readonly reason: string) {
    super(`the App Store payload did not verify (${reason})`)
    this.name = 'AppStoreRefusal'
  }
}

const statusName = (e: unknown): string =>
  e instanceof VerificationException ? (VerificationStatus[e.status] ?? 'FAILURE') : 'FAILURE'

const orNull = <T>(v: T | undefined): T | null => (v === undefined ? null : v)

function transactionFacts(t: Record<string, unknown>): NonNullable<AppStoreVerified['transaction']> {
  const str = (k: string) => (typeof t[k] === 'string' ? (t[k] as string) : null)
  const num = (k: string) => (typeof t[k] === 'number' ? (t[k] as number) : null)
  return {
    appAccountToken: str('appAccountToken'),
    productId: str('productId'),
    type: str('type'),
    originalTransactionId: str('originalTransactionId'),
    transactionId: str('transactionId'),
    purchaseDate: num('purchaseDate'),
    expiresDate: num('expiresDate'),
    revocationDate: num('revocationDate'),
    revocationReason: num('revocationReason'),
    inAppOwnershipType: str('inAppOwnershipType'),
  }
}

/**
 * Apple's verifier for one `appstore` capability: one SignedDataVerifier per
 * environment it accepts, tried in turn (a wrong environment is the only
 * failure that moves on to the next). `roots` and `online` are for tests.
 */
export function appleVerifier(cap: AppStoreCapability, { roots = appleRoots(), online = true }: { roots?: Buffer[]; online?: boolean } = {}): AppStoreVerifier {
  const verifiers = cap.environments.map((env) => ({
    env,
    v: new SignedDataVerifier(
      roots,
      online,
      env === 'Production' ? Environment.PRODUCTION : Environment.SANDBOX,
      cap.bundleId,
      env === 'Production' ? cap.appAppleId : undefined
    ),
  }))

  async function first<T>(attempt: (v: SignedDataVerifier) => Promise<T>): Promise<{ env: AppStoreEnvironment; v: SignedDataVerifier; decoded: T }> {
    let reason = 'INVALID_ENVIRONMENT'
    for (const { env, v } of verifiers) {
      try {
        return { env, v, decoded: await attempt(v) }
      } catch (e) {
        reason = statusName(e)
        if (reason !== 'INVALID_ENVIRONMENT') break
      }
    }
    throw new AppStoreRefusal(reason)
  }

  const nested = async <T>(decode: () => Promise<T>): Promise<T> => {
    try {
      return await decode()
    } catch (e) {
      throw new AppStoreRefusal(statusName(e))
    }
  }

  return {
    async notification(signedPayload) {
      const { env, v, decoded } = await first((v) => v.verifyAndDecodeNotification(signedPayload))
      const data = decoded.data
      const transaction = data?.signedTransactionInfo
        ? transactionFacts((await nested(() => v.verifyAndDecodeTransaction(data.signedTransactionInfo as string))) as unknown as Record<string, unknown>)
        : null
      const renewal = data?.signedRenewalInfo
        ? await nested(() => v.verifyAndDecodeRenewalInfo(data.signedRenewalInfo as string))
        : null
      return {
        environment: env,
        notificationType: orNull(decoded.notificationType as string | undefined),
        subtype: orNull(decoded.subtype as string | undefined),
        notificationUUID: orNull(decoded.notificationUUID),
        signedDate: decoded.signedDate ?? 0,
        transaction,
        renewal: renewal ? { autoRenewStatus: typeof renewal.autoRenewStatus === 'number' ? renewal.autoRenewStatus : null } : null,
      }
    },
    async transaction(signedTransaction) {
      const { env, decoded } = await first((v) => v.verifyAndDecodeTransaction(signedTransaction))
      return {
        environment: env,
        notificationType: null,
        subtype: null,
        notificationUUID: null,
        signedDate: decoded.signedDate ?? 0,
        transaction: transactionFacts(decoded as unknown as Record<string, unknown>),
        renewal: null,
      }
    },
  }
}

/** One verifier per capability declaration, so Apple's certificate cache lasts the instance. */
const cached = new Map<string, AppStoreVerifier>()
export function verifierFor(cap: AppStoreCapability): AppStoreVerifier {
  const key = createHash('sha256').update(JSON.stringify([cap.bundleId, cap.appAppleId ?? null, cap.environments])).digest('hex')
  let v = cached.get(key)
  if (!v) {
    v = appleVerifier(cap)
    cached.set(key, v)
  }
  return v
}
