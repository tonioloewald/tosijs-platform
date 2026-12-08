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

describe('the connection goes to the address that was checked (DNS rebinding, #4881)', () => {
  test('pinnedFetch connects to the given address, never resolving the name, and sends the name as Host', async () => {
    const { createServer } = await import('http')
    const { gzipSync } = await import('zlib')
    const seen: string[] = []
    const server = createServer((req, res) => {
      seen.push(String(req.headers.host))
      if (req.url === '/gz') {
        res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
        res.end(gzipSync('hello, decoded'))
      } else if (req.url === '/empty') {
        res.writeHead(204)
        res.end()
      } else {
        res.writeHead(200, { 'content-type': 'text/plain', 'x-two': ['a', 'b'] })
        res.end('pinned')
      }
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    const { pinnedFetch } = await import('./egress')
    const init = { redirect: 'manual' as const, signal: AbortSignal.timeout(5000) }
    try {
      // `.invalid` never resolves (RFC 6761): reaching the server proves the name was not looked up.
      const plain = await pinnedFetch(`http://rebind.invalid:${port}/`, init, '127.0.0.1')
      expect([plain.status, await plain.text()]).toEqual([200, 'pinned'])
      expect(seen[0]).toBe(`rebind.invalid:${port}`)
      const gz = await pinnedFetch(`http://rebind.invalid:${port}/gz`, init, '127.0.0.1')
      expect(await gz.text()).toBe('hello, decoded')
      expect(gz.headers.get('content-encoding')).toBeNull()
      const empty = await pinnedFetch(`http://rebind.invalid:${port}/empty`, init, '127.0.0.1')
      expect([empty.status, empty.body]).toEqual([204, null])
    } finally {
      server.close()
    }
  })

  test('a compressed body that stalls or resets fails the read; a cancelled read closes the socket (0.8.0 review F1)', async () => {
    const { createServer } = await import('http')
    const { gzipSync } = await import('zlib')
    const part = gzipSync('x'.repeat(100_000)).subarray(0, 200)
    const closed: string[] = []
    const server = createServer((req, res) => {
      res.socket?.on('close', () => closed.push(String(req.url)))
      res.writeHead(200, { 'content-type': 'text/plain', 'content-encoding': 'gzip' })
      res.write(part)
      // /stall sends no more; /reset drops the connection mid-body.
      if (req.url === '/reset') setTimeout(() => res.socket?.destroy(), 50)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const port = (server.address() as { port: number }).port
    const { pinnedFetch } = await import('./egress')
    const at = (path: string, ms: number) => pinnedFetch(`http://pinned.invalid:${port}${path}`, { redirect: 'manual', signal: AbortSignal.timeout(ms) }, '127.0.0.1')
    try {
      // A stall: the read fails when the signal's timeout fires, AS a timeout.
      const t0 = Date.now()
      const stalled = await at('/stall', 400)
      const stallError = await stalled.text().then(() => null, (e) => e)
      expect(stallError?.name).toBe('TimeoutError')
      expect(Date.now() - t0).toBeLessThan(3_000)
      // A reset: the read fails, rather than waiting for a timeout far away.
      const t1 = Date.now()
      const reset = await at('/reset', 30_000)
      expect(await reset.text().then(() => 'read', () => 'failed')).toBe('failed')
      expect(Date.now() - t1).toBeLessThan(3_000)
      // A cancelled read lets the server's socket go.
      const cancelled = await at('/stall', 30_000)
      await cancelled.body?.cancel()
      await new Promise((r) => setTimeout(r, 300))
      expect(closed).toContain('/stall')
    } finally {
      server.closeAllConnections?.()
      server.close()
    }
  })

  test('fetchPublic resolves each hop once, and connects to the address it approved', async () => {
    const answers = [['93.184.216.34'], ['127.0.0.1']] // public, then a rebind to loopback
    let lookups = 0
    const lookup = async () => answers[Math.min(lookups++, answers.length - 1)]
    const connectedTo: string[] = []
    const fetchImpl = async (_url: string, _init: unknown, address: string) => {
      connectedTo.push(address)
      return new Response('ok', { status: 200 })
    }
    const r = await fetchPublic('https://rebind.example/feed.xml', { lookup, fetch: fetchImpl })
    expect(await r.text()).toBe('ok')
    expect(lookups).toBe(1)
    expect(connectedTo).toEqual(['93.184.216.34'])
  })
})

describe('a body is judged on its head before the rest is read (#4880)', () => {
  const counted = (chunks: number, chunk: string) => {
    let pulled = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= chunks) return controller.close()
        pulled++
        controller.enqueue(new TextEncoder().encode(chunk))
      },
      cancel() {
        cancelled = true
      },
    })
    return { response: new Response(body), pulled: () => pulled, cancelled: () => cancelled }
  }

  test('an unwanted head stops the read after a few chunks, and cancels the stream', async () => {
    const { readCappedBytes, HeadRefused } = await import('./egress')
    const big = counted(80, '<html>' + 'x'.repeat(65_530)) // ~5 MB of not-a-feed
    await expect(
      readCappedBytes(big.response, 20_000_000, { head: { bytes: 4096, accept: (h) => h.toString().startsWith('<rss') } })
    ).rejects.toBeInstanceOf(HeadRefused)
    expect(big.pulled()).toBeLessThan(4)
    expect(big.cancelled()).toBe(true)
  })

  test('a wanted head reads on to the end; a short body is judged at its end', async () => {
    const { readCappedBytes } = await import('./egress')
    const feed = counted(3, '<rss version="2.0">' + 'y'.repeat(5000))
    const all = await readCappedBytes(feed.response, 1_000_000, { head: { bytes: 4096, accept: (h) => h.toString().startsWith('<rss') } })
    expect(all.length).toBe(3 * (19 + 5000))
    const tiny = counted(1, '<html>')
    await expect(readCappedBytes(tiny.response, 1000, { head: { bytes: 4096, accept: () => false } })).rejects.toThrow('not what was asked for')
  })
})
