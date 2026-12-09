/**
 * The install approval page (board #2490, D22). Served at `/install?request=<id>`.
 *
 * The one screen where a person lets a library define collections, access
 * rules and storage on their host, so it is written to be read:
 * - the CONFIRMATION CODE first: it must match the terminal that proposed
 *   this, which is what stops a link in a message being approved by reflex;
 * - STORED CODE first: each procedure's source, linked from a line at the
 *   top, since it is the part most worth reading (and on a phone, the part
 *   that otherwise sat below everything else);
 * - EVERYTHING the manifest declares: each collection, each grant, each limit,
 *   each capability — described, never summarised away;
 * - after sign-in, a DRY RUN from the host: new install or upgrade, from which
 *   version, and any refusal, before anything is committed.
 *
 * It holds no authority: approving sends only the request id, and the host
 * installs the manifest IT stored, as the signed-in configurator.
 */
// embedJson, not JSON.stringify: a value inside a <script> must not be able to end it.
import { embedJson } from '../render/document'
import { REASON_MAX_CHARS, summarize, type Proposal, type ProposalState } from './proposal'
import { PREVIEW_STATEMENT } from './capability-statements'

const escape = (value: unknown): string =>
  String(value ?? '').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string
  )

const STYLE = `
.said { white-space:pre-wrap; border-left:3px solid var(--line); padding-left:.75rem; margin:.5rem 0 }
.platform { font-size:.9rem; color:var(--muted); margin:.5rem 0 }
:root { color-scheme: light dark; --fg:#111; --bg:#fff; --muted:#666; --line:#ddd;
  --warn-bg:#fff4e5; --warn-fg:#7a4100; }
@media (prefers-color-scheme: dark) { :root { --fg:#eee; --bg:#16181c; --muted:#9aa;
  --line:#333; --warn-bg:#3a2a12; --warn-fg:#ffd8a8; } }
* { box-sizing:border-box }
body { margin:0; padding:2rem 1rem; font:16px/1.5 system-ui,sans-serif;
  color:var(--fg); background:var(--bg); display:flex; justify-content:center }
main { width:100%; max-width:40rem }
h1 { font-size:1.1rem; font-weight:600; color:var(--muted); margin:0 0 .25rem }
.label { font-size:1.6rem; font-weight:700; margin:0 0 1rem; word-break:break-word }
.code { font:700 1.5rem ui-monospace,monospace; letter-spacing:.1em }
.warn { background:var(--warn-bg); color:var(--warn-fg); padding:1rem; border-radius:.5rem; margin:0 0 1.5rem }
section { border:1px solid var(--line); border-radius:.5rem; padding:1rem; margin:0 0 1rem }
section h2 { font-size:1rem; margin:0 0 .5rem; word-break:break-word }
.kind { color:var(--muted); font-weight:400 }
ul { margin:.25rem 0 0; padding-left:1.25rem }
code { font:.9em ui-monospace,monospace; background:rgba(128,128,128,.15); padding:.1em .4em; border-radius:.25em }
button { font:inherit; padding:.7rem 1.4rem; border-radius:.5rem; cursor:pointer;
  border:1px solid var(--line); background:transparent; color:var(--fg) }
button.primary { background:#2563eb; border-color:#2563eb; color:#fff }
button[disabled] { opacity:.5; cursor:default }
.row { display:flex; gap:.75rem; align-items:center; flex-wrap:wrap }
#status { margin-top:1.5rem }
.muted { color:var(--muted) }
`

const head = (title: string) => `<!doctype html><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escape(title)}</title><style>${STYLE}</style>`

const DONE: Record<string, string> = {
  missing: 'This install request does not exist.',
  expired: 'This install request has expired.',
  installed: 'This install request has already been approved.',
  denied: 'This install request was denied.',
  refused: 'This install request was refused by the host.',
  deciding: 'This install request is already being processed.',
}

export function proposalPage(proposal: Proposal | null, state: ProposalState | 'deciding', requestId: string): string {
  if (!proposal || state !== 'pending') {
    return `${head('Install request')}
<main><h1>Install</h1><p class="label">Nothing to approve</p>
<p>${DONE[state] ?? DONE.missing} Requests expire quickly — propose it again from your command line.</p></main>`
  }

  const s = summarize(proposal.manifest)
  return `${head(`Install ${s.name}`)}
<main>
  <h1>A command line is asking to install a library on this host</h1>
  <p class="label">${escape(s.name)} <span class="kind">${escape(s.version)}</span></p>
  <p class="warn"><strong>Check this code matches your terminal:</strong>
     <span class="code">${escape(proposal.code)}</span><br>
     If you did not just propose this install yourself, do not approve it.</p>
  <div id="details"><p class="muted">Sign in as this host's configurator to read what it would install (its code,
     collections and capabilities) and to copy the review pack. Until then this page shows only its name.</p></div>
  <label for="reason"><strong>Why</strong> <span class="muted">(optional): your notes, or a second reviewer's verdict. Kept in this host's install log with your decision.</span></label>
  <textarea id="reason" rows="4" maxlength="${REASON_MAX_CHARS}" style="width:100%;font:inherit;margin:.5rem 0 1rem;padding:.5rem;border-radius:.5rem;border:1px solid var(--line);background:transparent;color:var(--fg)"></textarea>
  <div class="row">
    <button class="primary" id="review" disabled>Sign in to review</button>
    <button class="primary" id="install" hidden>Install</button>
    <button id="deny">Deny</button>
  </div>
  <div id="status" class="muted">Loading sign-in…</div>
</main>
${pageScript(requestId)}`
}

/**
 * What a proposal would install, for a signed-in configurator only (the
 * `details` action): its description, its stored code first, its link
 * previews, collections and capabilities, and the review pack's button. Every
 * value is escaped here, as the whole page was before; the page inserts it.
 */
export function proposalDetails(proposal: Proposal): string {
  const s = summarize(proposal.manifest)
  const collections = s.collections.length
    ? s.collections
        .map(
          (c) => `<section><h2><code>${escape(c.name)}</code> <span class="kind">${escape(c.kind)}</span></h2>
<ul>${[
            ...(c.access.length ? c.access : ['no access rules: nobody can reach it']),
            ...c.notes,
          ]
            .map((line) => `<li>${escape(line)}</li>`)
            .join('')}</ul></section>`
        )
        .join('')
    : '<section><p class="muted">This manifest declares no collections.</p></section>'
  // The proposer's words beside the platform's: a claim and what the host enforces (#4921).
  const said = (text: string | undefined, label: string) =>
    text ? `<p class="muted">${label} (the proposer's words, not checked):</p><p class="said">${escape(text)}</p>` : ''
  const capabilities = s.capabilities.length
    ? `<section><h2>Capabilities it asks for</h2><ul>${s.capabilities
        .map(
          (c) => `<li><code>${escape(c.name)}</code> — ${escape(c.kind)}
<p class="platform">What this host lets it do: ${escape(c.platform)}</p>${said(c.description, 'What it is for')}</li>`
        )
        .join('')}</ul></section>`
    : ''
  // Stored code, shown whole: what it holds, who may call it, its budget and
  // its source (D30; 0.7.0 review M3).
  const procedures = s.procedures.length
    ? `<section id="code"><h2>Code it installs (procedures)</h2>${s.procedures
        .map(
          (p) => `<section><h3><code>${escape(p.name)}</code></h3>${said(p.description, 'What it does')}<ul>
<li>holds: ${p.capabilities.length ? p.capabilities.map((c) => `<code>${escape(c)}</code>`).join(', ') : 'no capabilities'}</li>
<li>may be called by: ${escape(p.invoke.join(', ') || 'nobody')}</li>
<li>fuel per run: ${escape(p.fuel)}; ${escape(p.tests)} test(s), run before it installs</li>
<li>source sha256: <code>${escape(p.sourceHash)}</code></li></ul>
<details open><summary>Source</summary><pre><code>${escape(p.source)}</code></pre></details></section>`
        )
        .join('')}</section>`
    : ''
  // Link previews (D32): which page routes a procedure describes, and the platform's part.
  const previews = s.previews.length
    ? `<section><h2>Link previews</h2><ul>${s.previews
        .map(
          (p) => `<li><code>${escape(p.route)}</code> — described by <code>${escape(p.procedure)}</code>
<p class="platform">What this host does: ${escape(PREVIEW_STATEMENT)}</p>${said(p.description, 'What it is for')}</li>`
        )
        .join('')}</ul></section>`
    : ''

  return `${s.description ? `<p>${escape(s.description)}</p>` : ''}
  ${s.procedures.length ? `<p><strong>It installs code:</strong> ${s.procedures.map((p) => `<code>${escape(p.name)}</code>`).join(', ')}. <a href="#code">Read it first</a>: stored code is the part to check most carefully.</p>` : ''}
  ${procedures}
  ${previews}
  ${collections}
  ${capabilities}
  <p class="muted">Request expires ${escape(proposal.expiresAt)}. Installing makes these collections reachable under
     exactly these rules. It deletes nothing.</p>
  <section><h2>A second opinion</h2>
  <p class="muted">Everything above, the platform's rules and reference links, as one document to paste into another
     LLM or send to a reviewer. It holds nothing of this host's but the manifest.</p>
  <div class="row"><button id="copy-review">Copy review pack</button></div>
  <textarea id="review-text" readonly hidden rows="8" style="width:100%;font:inherit"></textarea></section>`
}

const pageScript = (requestId: string): string => `<script type="module">
import { initializeApp } from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js'
import { getAuth, GoogleAuthProvider, signInWithPopup }
  from 'https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js'

const REQUEST = ${embedJson(requestId)}
const status = document.getElementById('status')
const review = document.getElementById('review')
const install = document.getElementById('install')
const deny = document.getElementById('deny')
// Text only: nothing from the host or the manifest is set as HTML, except the
// details fragment, which the host renders escaped exactly as it rendered this
// page, and which only a configurator's sign-in fetches.
const say = (...lines) => { status.replaceChildren(...lines.map((l) => Object.assign(document.createElement('p'), { textContent: l }))) }

const config = await fetch('/authorize?action=config').then(r => r.json())
const auth = getAuth(initializeApp(config))
review.disabled = false
say('')

let idToken = null
const reasonText = () => document.getElementById('reason').value.trim() || undefined
const call = (action, data, authed) => fetch('/install?action=' + action, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...(authed ? { Authorization: 'Bearer ' + idToken } : {}) },
  body: JSON.stringify(data),
}).then(async (r) => ({ ok: r.ok, status: r.status, body: await r.json().catch(() => ({})) }))

// The review pack, copied as text (#4921): a configurator's sign-in fetches it.
function wireReviewPack() {
  const copyReview = document.getElementById('copy-review')
  if (!copyReview) return
  copyReview.onclick = async () => {
    let text
    try {
      text = await fetch('/install?action=review&request=' + encodeURIComponent(REQUEST), { headers: { Authorization: 'Bearer ' + idToken } }).then((r) => {
        if (!r.ok) throw new Error(r.status === 403 ? "this sign-in can't read it" : 'the request is no longer pending')
        return r.text()
      })
      await navigator.clipboard.writeText(text)
      copyReview.textContent = 'Copied'
    } catch (e) {
      // No clipboard (or no permission): the text, to select by hand.
      if (text) { const area = document.getElementById('review-text'); area.value = text; area.hidden = false; copyReview.textContent = 'Select the text below' }
      else copyReview.textContent = 'Could not copy: ' + (e && e.message ? e.message : e)
    }
  }
}

const describe = (b) => {
  if (b.status === 'needs-approval') return ['This upgrade adds or changes: ' + (b.added || []).map((c) => c.name).join(', ') + ' (a "procedure" is stored code, shown above). Installing approves them.']
  if (b.status === 'unchanged') return ['This exact version is already installed. Installing changes nothing.']
  if (b.from) return ['This UPGRADES ' + b.name + ' from ' + b.from + ' to ' + b.version + '.']
  return ['This is a NEW install of ' + b.name + ' ' + b.version + '.']
}

review.onclick = async () => {
  review.disabled = true
  try {
    say('Signing in…')
    const cred = await signInWithPopup(auth, new GoogleAuthProvider())
    idToken = await cred.user.getIdToken()
    say('Loading what it would install…')
    const d = await call('details', { requestId: REQUEST }, true)
    if (d.status === 403) { say('This account is not the host\\'s configurator, so it cannot read or install this.'); review.disabled = false; return }
    if (!d.ok) { say('This request is no longer pending: ' + (d.body.message || d.status)); return }
    document.getElementById('details').innerHTML = d.body.html
    wireReviewPack()
    say('Checking what this would do…')
    const r = await call('preview', { requestId: REQUEST }, true)
    if (r.status === 403) { say('This account is not the host\\'s configurator, so it cannot install.'); review.disabled = false; return }
    if (!r.ok) {
      const problems = (r.body.problems || []).map((p) => '• ' + p)
      say('The host would REFUSE this manifest:', ...problems, r.body.message || '')
      return
    }
    const lines = describe(r.body)
    if ((r.body.unenforced || []).length) lines.push('Not enforced by this host yet: ' + r.body.unenforced.join(', ') + '.')
    for (const sup of (r.body.superseded || [])) lines.push(sup.capability + ': ' + sup.use)
    say(...lines)
    review.hidden = true
    install.hidden = false
  } catch (e) {
    review.disabled = false
    say('Something went wrong: ' + (e && e.message || e))
  }
}

install.onclick = async () => {
  install.disabled = deny.disabled = true
  say('Installing…')
  const r = await call('approve', { requestId: REQUEST, approve: true, reason: reasonText() }, true)
  if (r.ok) say('Installed: ' + r.body.name + ' ' + r.body.version + ' (' + r.body.status + '). You can close this tab and return to your terminal.')
  else say('Not installed: ' + (r.body.message || r.status), ...((r.body.problems || []).map((p) => '• ' + p)))
}

deny.onclick = async () => {
  review.disabled = install.disabled = deny.disabled = true
  // Signed in, the ledger says who denied; denying needs no sign-in.
  await call('approve', { requestId: REQUEST, approve: false, reason: reasonText() }, Boolean(idToken))
  say('Denied. Nothing was installed.')
}
</script>`
