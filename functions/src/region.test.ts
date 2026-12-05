/**
 * A host chooses its functions' region (#4844): HOST_REGION decides where every
 * function deploys, and the client finds the emulator's path from its config.
 */
import { afterEach, describe, expect, test } from 'bun:test'
import { DEFAULT_REGION, functionsBase, isRegion, regionFrom, regionOfBase } from '../shared/region'
import { firebaseEndpoint } from './adapters/firebase/http'
import { ENDPOINTS } from './kernel'

const regionOf = (fn: unknown) => (fn as { __endpoint: { region: string[] } }).__endpoint.region

describe('regionFrom', () => {
  test('us-central1 when the host names none, so hosts made before #4844 stay where they are', () => {
    expect(regionFrom({})).toBe('us-central1')
    expect(regionFrom({ HOST_REGION: '  ' })).toBe(DEFAULT_REGION)
  })

  test('the region a host names', () => {
    expect(regionFrom({ HOST_REGION: 'europe-west1' })).toBe('europe-west1')
    expect(regionFrom({ HOST_REGION: ' asia-northeast1 ' })).toBe('asia-northeast1')
  })

  test('a malformed region fails the deploy rather than deploy somewhere nobody chose', () => {
    for (const bad of ['eu', 'europe west1', 'EUROPE-WEST1', 'europe-west1; rm', 'nam5']) {
      expect(() => regionFrom({ HOST_REGION: bad })).toThrow('not a region')
    }
    expect(isRegion('us-east4')).toBe(true)
  })
})

describe('every function deploys to the host region', () => {
  const saved = process.env.HOST_REGION
  afterEach(() => {
    if (saved === undefined) delete process.env.HOST_REGION
    else process.env.HOST_REGION = saved
  })

  test('HOST_REGION reaches every endpoint the kernel lists', () => {
    process.env.HOST_REGION = 'europe-west1'
    for (const [name, endpoint] of Object.entries(ENDPOINTS)) {
      expect([name, regionOf(firebaseEndpoint(endpoint))]).toEqual([name, ['europe-west1']])
    }
  })

  test('unset, they deploy where they always have', () => {
    delete process.env.HOST_REGION
    expect(regionOf(firebaseEndpoint(ENDPOINTS.doc))).toEqual(['us-central1'])
  })
})

describe('URLs in a region', () => {
  test('a functions base URL', () => {
    expect(functionsBase('p-1', 'europe-west1')).toBe('https://europe-west1-p-1.cloudfunctions.net')
    expect(functionsBase('p-1')).toBe('https://us-central1-p-1.cloudfunctions.net')
  })

  test("the region a client config's PRODUCTION_BASE names, for its emulator path", () => {
    expect(regionOfBase('//europe-west1-my-proj-12.cloudfunctions.net/', 'my-proj-12')).toBe('europe-west1')
    expect(regionOfBase('https://us-east4-a.cloudfunctions.net/', 'a')).toBe('us-east4')
    expect(regionOfBase('//us-central1-liquid-force-425209-g2.cloudfunctions.net/', 'liquid-force-425209-g2')).toBe('us-central1')
    // A custom domain names no region: the default.
    expect(regionOfBase('https://api.example.com/', 'my-proj')).toBe(DEFAULT_REGION)
    // Another project's base is not this one's region.
    expect(regionOfBase('//europe-west1-other.cloudfunctions.net/', 'mine')).toBe(DEFAULT_REGION)
  })
})
