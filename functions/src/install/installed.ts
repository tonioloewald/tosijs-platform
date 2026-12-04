/**
 * Installed collections, read from the datastore (#5, #7).
 *
 * This is what makes `/install` do anything: the grant and manifest records it
 * writes become live collection configs here, compiled through exactly the same
 * `compileCollection` the platform's own seeded configs go through.
 *
 * ## Why platform collections still come from compiled TypeScript
 *
 * `collectionsFor()` consults the registry ONLY for a namespaced path. A bare
 * name — `post`, `role`, `config` — short-circuits straight to `COLLECTIONS`
 * with no read at all.
 *
 * That is deliberate sequencing (D18), not an accident of implementation. The
 * seeded configs in `seed-configs.ts` are proven equivalent to the TypeScript
 * they replace and are ready to swap in, but swapping them puts a live blog's
 * every request behind a datastore read and a compile step, in the same change
 * that first exposes install to a third party. Doing them separately means a
 * failure in either one is attributable. Until then the blog's hot path is
 * byte-for-byte what it was.
 *
 * ## Fail-closed, per library
 *
 * A grant whose manifest document is missing contributes NOTHING rather than
 * some partial config — that library's collections become unavailable and the
 * loss is logged. Every other library is unaffected, per the isolation
 * `compileStored` already provides.
 *
 * ## The namespace rule is re-checked HERE, not just at install
 *
 * `refuseDeclaration` runs again on load. Install-time validation protects
 * against a bad manifest arriving through the endpoint; this protects against
 * one arriving any other way — a direct datastore write, a record installed
 * before the rule tightened, a restored backup. Without it, planting a manifest
 * whose collections map contains the bare key `role` would let an installed
 * library shadow the collection that defines everyone's authority. The map is
 * ALSO merged platform-last so a bare name could not win even if it slipped
 * through; two independent defences, because this one is worth two.
 */

import { log } from '../log'
import type { Store } from '../collections/store'
import { dataStore, onDataStoreChange } from '../datastore'

import {
  CollectionRegistry,
  type ConfigSource,
  type StoredCollectionConfig,
} from '../collections/registry'
import { COLLECTIONS } from '../collections'
import type { CollectionMap } from '../collections/access'
import {
  NAMESPACE_SEPARATOR,
  isReservedCollection,
  refuseDeclaration,
} from '../collections/namespace'
import { readEpoch } from './install-store'
import {
  PLATFORM_REGISTRY_COLLECTION,
  extraPlatformConfigs,
  missingPlatformConfigs,
  platformConfigsFrom,
  platformFromRegistry,
} from './platform-configs'
import { PLATFORM_HOOKS } from '../collections/hooks'
import type { Grant } from './apply'
import type { Manifest } from './manifest'

/** One active grant paired with the manifest it names. */
export interface InstalledPair {
  grant: Grant
  /** null when the manifest document is missing. */
  manifest: Manifest | null
}

/**
 * Turn grants + manifests into stored configs. Pure — this is the part with
 * decisions in it, so it is the part that gets tested without Firebase.
 */
export function configsFromInstalled(
  pairs: InstalledPair[],
  onError: (message: string) => void = () => undefined
): StoredCollectionConfig[] {
  const configs: StoredCollectionConfig[] = []
  for (const { grant, manifest } of pairs) {
    if (!grant.activeVersion) continue
    if (!manifest) {
      onError(
        `registry: grant "${grant.name}" names version ${grant.activeVersion} ` +
          `but that manifest is missing — its collections are unavailable`
      )
      continue
    }
    for (const [name, collection] of Object.entries(
      manifest.collections ?? {}
    )) {
      const refused = refuseDeclaration(grant.name, name)
      if (refused) {
        onError(
          `registry: refusing "${name}" from "${grant.name}": ${refused.message}`
        )
        continue
      }
      configs.push({
        name,
        namespace: grant.name,
        collection,
        version: grant.activeVersion,
      })
    }
  }
  return configs
}

export interface InstalledSourceDeps {
  store: Pick<Store, 'get' | 'query'>
  log: { error: (message: string) => void }
}

export class InstalledConfigSource implements ConfigSource {
  constructor(private deps: InstalledSourceDeps) {}

  async load(): Promise<StoredCollectionConfig[]> {
    const { store, log } = this.deps
    // Everything except a revoked tombstone. A revoked grant's row survives so
    // a re-install restores the same library to the same collections, but it
    // must not contribute config.
    //
    // `pending` MUST be included. A pending grant is a live install whose
    // UPGRADE is parked waiting on a human — it still names `activeVersion`,
    // and that version is still in force. Filtering to `active` alone meant
    // asking for one new capability took the whole library offline until
    // somebody clicked approve, which turns a safety prompt into an outage and
    // would teach every operator to approve without reading.
    const grants = await store.query('grant', {
      oneOf: { field: 'status', values: ['active', 'pending'] },
      orderBy: '~',
    })

    const pairs: InstalledPair[] = await Promise.all(
      grants.map(async (doc) => {
        const grant = doc.data as unknown as Grant
        if (!grant.activeVersion) return { grant, manifest: null }
        const snapshot = await store.get(`manifest/${grant.name}@${grant.activeVersion}`)
        return {
          grant,
          manifest: snapshot.exists ? (snapshot.data as unknown as Manifest) : null,
        }
      })
    )
    const installed = configsFromInstalled(pairs, (m) => log.error(m))
    if (!platformFromRegistry()) return installed

    // The platform's own configs, stored as data (D19). One load, one epoch,
    // one snapshot with the installed libraries: a rule change anywhere is a
    // single consistent view everywhere.
    const platform = await store.query(PLATFORM_REGISTRY_COLLECTION, { orderBy: '~' })
    const configs = platformConfigsFrom(
      platform.map((d) => ({ id: d.path.split('/').pop() as string, data: d.data })),
      (m) => log.error(m)
    )
    // Missing is not an error the design can recover from on its own — that
    // collection is simply inaccessible — so it must at least be LOUD. An
    // unseeded registry (switch flipped before seeding) shows up here as every
    // platform name at once.
    for (const name of missingPlatformConfigs(configs)) {
      log.error(
        `platform registry: no config for "${name}" — it is INACCESSIBLE. ` +
          'Run: bun scripts/seed-registry.js --alias <alias> --apply'
      )
    }
    for (const name of extraPlatformConfigs(configs)) {
      log.error(
        `platform registry: "${name}" is stored but not in PLATFORM_CONFIGS — ` +
          'it IS being served. Remove it, or add it to the code, deliberately.'
      )
    }
    return [...configs, ...installed]
  }

  async epoch(): Promise<number> {
    return readEpoch(this.deps.store)
  }
}

export const installedRegistry = new CollectionRegistry(
  new InstalledConfigSource({ store: dataStore, log }),
  { onError: (message) => log.warn(message) }
)
// Its configs were read from the store that was installed: a new one starts over.
onDataStoreChange(() => installedRegistry.invalidate())

/**
 * Platform collections spread LAST, so they always win — an installed config
 * can never shadow `role`, `post` or `config`, whatever a manifest says.
 *
 * Reserved-namespace keys (`system:*`) are DROPPED, not merely outranked: the
 * platform registers none of them, so there is nothing to win with, and a
 * batch merges the maps of every collection it touches — one planted key would
 * ride along with any legitimate write.
 */
export const mergePlatformLast = (installed: CollectionMap): CollectionMap => {
  const out: CollectionMap = {}
  for (const [key, config] of Object.entries(installed)) {
    if (!isReservedCollection(key)) out[key] = config
  }
  return { ...out, ...COLLECTIONS }
}

/**
 * The collection map to use for one request.
 *
 * Without `PLATFORM_CONFIGS_FROM_REGISTRY`, a bare name returns `COLLECTIONS`
 * ITSELF — the same object, no copy, no read. That identity is what guarantees
 * a live blog's request path is unchanged until the switch is deliberately
 * thrown (D19). With it, every name — bare or namespaced — resolves from the
 * registry, and the compiled `COLLECTIONS` are no longer consulted at all.
 */
/**
 * The registry's map with the platform's side-effect hooks attached (D19).
 *
 * Memoised per snapshot map, so a request pays one lookup, not a copy: the
 * registry returns the same object until it reloads.
 */
const hooked = new WeakMap<CollectionMap, CollectionMap>()
export function withPlatformHooks(map: CollectionMap): CollectionMap {
  const cached = hooked.get(map)
  if (cached) return cached
  const out: CollectionMap = {}
  for (const [key, config] of Object.entries(map)) {
    // Reserved keys are dropped here too, for the same reason as the merge.
    if (isReservedCollection(key)) continue
    // By EXACT name, so a library's `virta:post` never inherits the blog's
    // cache invalidation because the names end alike. Namespaced names are
    // hooked too: the blog's collections are `blog:post` and `blog:page`
    // (D28), and only the manifest named `blog` may declare those (D15).
    const hooks = PLATFORM_HOOKS[key]
    out[key] = hooks ? { ...config, ...hooks } : config
  }
  hooked.set(map, out)
  return out
}

export async function collectionsFor(
  collectionPath: string
): Promise<CollectionMap> {
  // A reserved namespace is the platform's, like a bare name — and the
  // platform registers none of it, so it is unreachable. Checked here as well
  // as at install and load: a planted registry entry must not reopen it.
  const reserved = isReservedCollection(collectionPath.split('/')[0])

  if (platformFromRegistry()) {
    // D19: bare names come from the registry too. A reserved path resolves
    // against the same map, from which every `system:*` key has been dropped
    // — so it is denied, exactly as before.
    return withPlatformHooks(await installedRegistry.collections())
  }

  if (!collectionPath.includes(NAMESPACE_SEPARATOR) || reserved) {
    return COLLECTIONS
  }
  // Hooked here too: without the registry switch an installed collection
  // would otherwise lose its side effects (the blog cache, render on store).
  return withPlatformHooks(mergePlatformLast(await installedRegistry.collections()))
}
