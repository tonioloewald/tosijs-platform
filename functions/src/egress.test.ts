/**
 * Outbound requests to a caller-chosen URL reach only public addresses
 * (egress.ts; 0.4.0 review M2: /cachedQuery fetched loopback and followed
 * redirects to it).
 *
 * Run: cd functions && bun test src/egress.test.ts
 */
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore - bun:test types intermittently available
import { describe, test, expect } from 'bun:test'
import { EgressRefused, fetchPublic, isPublicAddress, publicUrlProblem, readCapped, type Lookup } from './egress'

describe('which addresses are public', () => {
  test('ordinary public addresses are', () => {
    for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111', '2a00:1450:4001::200e', '::ffff:8.8.8.8']) {
      expect([ip, isPublicAddress(ip)]).toEqual([ip, true])
    }
  })

  test('loopback, private, link-local, metadata and the other special ranges are not', () => {
    for (const ip of [
      '127.0.0.1', '127.255.255.254', '10.0.0.1', '172.16.0.1', '172.31.255.255', '192.168.1.1',
      '169.254.169.254', '100.64.0.1', '0.0.0.0', '255.255.255.255', '224.0.0.1', '198.18.0.1',
      '192.0.2.1', '198.51.100.7', '203.0.113.9',
      '::1', '::', 'fe80::1', 'fe80::1%en0', 'fd00::1', 'fc00::1', 'ff02::1', '2001:db8::1',
      // An IPv4 hiding inside IPv6: mapped (both spellings), NAT64, 6to4, Teredo.
      '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1', '2001:0:4136:e378::1',
    ]) {
      expect([ip, isPublicAddress(ip)]).toEqual([ip, false])
    }
  })

  test('range edges are exact', () => {
    expect(isPublicAddress('172.15.255.255')).toBe(true)
    expect(isPublicAddress('172.32.0.0')).toBe(true)
    expect(isPublicAddress('100.63.255.255')).toBe(true)
    expect(isPublicAddress('100.128.0.0')).toBe(true)
    expect(isPublicAddress('169.253.255.255')).toBe(true)
    expect(isPublicAddress('223.255.255.255')).toBe(true)
  })

  test('what is not an address is not public', () => {
    for (const s of ['', 'localhost', 'example.com', '1.2.3', '1.2.3.256', ':::1', '1::2::3', 'g::1']) {
      expect([s, isPublicAddress(s)]).toEqual([s, false])
    }
  })
})

describe('which URLs may be fetched', () => {
  const resolvesTo = (table: Record<string, string[]>): Lookup => async (host) => {
    if (!(host in table)) throw new Error('ENOTFOUND')
    return table[host]
  }

  test('a numeric host is judged after the URL parser normalises it', async () => {
    // 2130706433, 0x7f.1 and 017700000001 all mean 127.0.0.1.
    for (const url of ['http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://017700000001/', 'http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://169.254.169.254/computeMetadata/v1/']) {
      expect([url, await publicUrlProblem(url, resolvesTo({}))]).toEqual([url, expect.stringContaining('not a public address')])
    }
  })

  test('localhost, by real DNS, is refused', async () => {
    expect(await publicUrlProblem('http://localhost:8080/x')).toContain('not a public address')
  })

  test('a name is refused if ANY address it resolves to is not public', async () => {
    const lookup = resolvesTo({ 'mixed.example': ['93.184.216.34', '10.0.0.5'], 'fine.example': ['93.184.216.34', '2606:4700::1'] })
    expect(await publicUrlProblem('https://mixed.example/', lookup)).toContain('not a public address')
    expect(await publicUrlProblem('https://fine.example/', lookup)).toBeNull()
  })

  test('only http and https, and only names that resolve', async () => {
    expect(await publicUrlProblem('ftp://example.com/', resolvesTo({}))).toContain('only http and https')
    expect(await publicUrlProblem('file:///etc/passwd', resolvesTo({}))).toContain('only http and https')
    expect(await publicUrlProblem('https://nowhere.example/', resolvesTo({}))).toContain('does not resolve')
    expect(await publicUrlProblem('not a url', resolvesTo({}))).toBe('not a URL')
  })
})

describe('fetching follows redirects only to public addresses', () => {
  const lookup: Lookup = async (host) => {
    const table: Record<string, string[]> = { 'public.example': ['93.184.216.34'], 'other.example': ['1.1.1.1'] }
    if (!(host in table)) throw new Error('ENOTFOUND')
    return table[host]
  }
  const scripted = (answers: Record<string, Response>) => {
    const asked: string[] = []
    const fetchImpl = async (url: string, init: RequestInit) => {
      expect(init.redirect).toBe('manual')
      asked.push(url)
      return answers[url] ?? new Response('missing', { status: 404 })
    }
    return { asked, fetchImpl }
  }
  const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } })

  test('a public URL redirecting to loopback is refused, and loopback is never asked', async () => {
    const { asked, fetchImpl } = scripted({ 'https://public.example/a': redirect('http://127.0.0.1:9/secret') })
    await expect(fetchPublic('https://public.example/a', { lookup, fetch: fetchImpl })).rejects.toBeInstanceOf(EgressRefused)
    expect(asked).toEqual(['https://public.example/a'])
  })

  test('a redirect to another public URL, relative or absolute, is followed', async () => {
    const { asked, fetchImpl } = scripted({
      'https://public.example/a': redirect('/b'),
      'https://public.example/b': redirect('https://other.example/c'),
      'https://other.example/c': Response.json({ ok: 1 }),
    })
    const r = await fetchPublic('https://public.example/a', { lookup, fetch: fetchImpl })
    expect(await r.json()).toEqual({ ok: 1 })
    expect(asked.length).toBe(3)
  })

  test('a redirect loop ends', async () => {
    const { fetchImpl } = scripted({ 'https://public.example/a': redirect('/a') })
    await expect(fetchPublic('https://public.example/a', { lookup, fetch: fetchImpl })).rejects.toThrow('redirects')
  })

  test("the caller's hop policy sees every URL, numbered, and a refused one is never asked", async () => {
    const { asked, fetchImpl } = scripted({
      'https://public.example/a': redirect('/b'),
      'https://public.example/b': redirect('https://other.example/c'),
      'https://other.example/c': Response.json({ ok: 1 }),
    })
    const seen: string[] = []
    const hopPolicy = (url: URL, hop: number) => {
      seen.push(`${hop} ${url.hostname}`)
      return url.hostname === 'other.example' ? 'not that host' : null
    }
    await expect(fetchPublic('https://public.example/a', { lookup, fetch: fetchImpl, hopPolicy })).rejects.toThrow('not that host')
    expect(seen).toEqual(['0 public.example', '1 public.example', '2 other.example'])
    expect(asked).toEqual(['https://public.example/a', 'https://public.example/b'])
  })
})

describe('a response is read only up to a cap', () => {
  test('a declared length over the cap is refused before reading', async () => {
    const r = new Response('x', { headers: { 'content-length': '5000' } })
    await expect(readCapped(r, 1000)).rejects.toBeInstanceOf(EgressRefused)
  })

  test('an undeclared stream is cut off at the cap', async () => {
    let pulled = 0
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulled++
        c.enqueue(new Uint8Array(600))
      },
    })
    await expect(readCapped(new Response(body), 1000)).rejects.toBeInstanceOf(EgressRefused)
    expect(pulled).toBeLessThan(5)
  })

  test('a body within the cap is returned whole', async () => {
    expect(await readCapped(Response.json({ a: 1 }), 1000)).toBe('{"a":1}')
  })
})
