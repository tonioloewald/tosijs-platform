/**
 * A small Firestore REST client for operator scripts: list, and commit with
 * preconditions. Documents stay Firestore REST `fields`, so copying one never
 * takes a value through a decode and re-encode that could change its type.
 *
 * `decode` is for READING (a manifest, a rule); what is written back is built
 * from raw fields.
 */
export const decodeValue = (v) => {
  if (!v || typeof v !== 'object') return undefined
  if ('nullValue' in v) return null
  if ('booleanValue' in v) return v.booleanValue
  if ('integerValue' in v) return Number(v.integerValue)
  if ('doubleValue' in v) return v.doubleValue
  if ('timestampValue' in v) return v.timestampValue
  if ('stringValue' in v) return v.stringValue
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(decodeValue)
  if ('mapValue' in v) return decode(v.mapValue.fields)
  return undefined
}
export const decode = (fields) => Object.fromEntries(Object.entries(fields ?? {}).map(([k, v]) => [k, decodeValue(v)]))

export const string = (value) => ({ stringValue: value })
export const strings = (values) => ({ arrayValue: { values: values.map(string) } })

/** `emulator`: a loopback host:port; otherwise `token` is a function giving an access token. */
export function firestoreRest({ projectId, database = '(default)', emulator, token }) {
  if (emulator && !/^(127\.0\.0\.1|localhost):\d+$/.test(emulator)) throw new Error(`not a loopback emulator: ${emulator}`)
  const api = emulator ? `http://${emulator}/v1` : 'https://firestore.googleapis.com/v1'
  const root = `projects/${projectId}/databases/${database}/documents`
  const headers = () => ({ Authorization: `Bearer ${emulator ? 'owner' : token()}`, 'Content-Type': 'application/json' })
  return {
    root,
    /** Every document of a collection: id → { fields, updateTime }. */
    async listAll(collection) {
      const out = new Map()
      let pageToken
      do {
        const url = new URL(`${api}/${root}/${encodeURIComponent(collection)}`)
        url.searchParams.set('pageSize', '300')
        if (pageToken) url.searchParams.set('pageToken', pageToken)
        const res = await fetch(url, { headers: headers() })
        if (!res.ok && res.status !== 404) throw new Error(`list ${collection}: ${res.status} ${await res.text()}`)
        const body = res.ok ? await res.json() : {}
        for (const d of body.documents ?? []) out.set(d.name.split('/').pop(), { fields: d.fields ?? {}, updateTime: d.updateTime })
        pageToken = body.nextPageToken
      } while (pageToken)
      return out
    },
    /** One atomic commit. Throws, having written nothing, when any precondition fails. */
    async commit(writes) {
      const res = await fetch(`${api}/${root}:commit`, { method: 'POST', headers: headers(), body: JSON.stringify({ writes }) })
      if (!res.ok) throw new Error(`commit: ${res.status} ${await res.text()}`)
    },
  }
}
