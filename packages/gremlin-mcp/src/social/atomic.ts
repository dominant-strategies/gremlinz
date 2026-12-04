/**
 * Atomic Mail, read through its JMAP endpoint.
 *
 * X's signup treats many mailbox domains differently — a Resend alias often lands on "add a phone number", while an
 * Atomic Mail address gets the code screen. Atomic Mail has no browser signup to drive: an account is an API key, and
 * every request trades a short-lived session (renewed by solving the service's scrypt proof of work) for a shorter-lived
 * capability. This is only the reading half; it returns the same messages `mail.ts` does, so the signup flows do not
 * care who answered.
 *
 * The API key, session and capability are credentials: they live in social.json and never go to the board.
 */
import { randomBytes, scrypt } from 'node:crypto'
import type { MailBody, MailCredential, MailMessage } from './mail.js'

const AUTH = 'https://auth.atomicmail.ai'
const API = 'https://api.atomicmail.ai'
const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1 }
const POW_BYTES = 64
const DEFAULT_SALT = '0b980734412c292d6549110276b604ab1dea4883bd460d77d1b984adf8bca083'

interface Capability {
  jwt: string
  /** Epoch milliseconds; a capability lives about two minutes. */
  until: number
}

/** One cached session and capability per account key, so a code poll does not solve the proof of work on every turn. */
const sessions = new Map<string, { jwt: string; until: number }>()
const capabilities = new Map<string, Capability>()

const decodeExpiry = (jwt: string): number => {
  try {
    const body = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString()) as { exp?: number }
    return (body.exp ?? 0) * 1000
  } catch {
    return 0
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** POST with `retry-after` honoured a couple of times: creating inboxes is rate-limited per network. */
async function post(url: string, init: RequestInit = {}): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(url, { ...init, method: 'POST' })
    if (r.status !== 429 || attempt >= 2) return r
    await sleep(Math.min(Number(r.headers.get('retry-after') ?? 5), 30) * 1000)
  }
}

const bearer = (r: Response): string => (r.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '')

/** The scrypt digest, exactly as the auth service checks it. */
const digest = (text: string, salt: string): Promise<Uint8Array> =>
  new Promise((resolve, reject) => {
    scrypt(new TextEncoder().encode(text), salt, POW_BYTES, SCRYPT_PARAMS, (err, out) => err ? reject(err) : resolve(new Uint8Array(out)))
  })

const leadingZeroBits = (hash: Uint8Array, bits: number): boolean => {
  const whole = Math.floor(bits / 8)
  const rest = bits % 8
  for (let i = 0; i < whole; i++) if (hash[i] !== 0) return false
  if (rest > 0) {
    const mask = (0xff << (8 - rest)) & 0xff
    if ((hash[whole]! & mask) !== 0) return false
  }
  return true
}

const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

/** Solve the challenge the auth service issues, the same way its own client does. */
async function solve(challenge: string, difficulty: number, salt: string): Promise<{ powHex: string; nonce: string }> {
  // The service gives the challenge a short life, so try several nonces at once: scrypt runs on the thread pool, and
  // a single awaited hash uses one of its threads at a time.
  const batch = 8
  for (let base = 0; ; base += batch) {
    const hashes = await Promise.all(Array.from({ length: batch }, (_, i) => digest(`${challenge}:${base + i}`, salt)))
    for (let i = 0; i < batch; i++) {
      if (leadingZeroBits(hashes[i]!, difficulty)) return { powHex: toHex(hashes[i]!), nonce: String(base + i) }
    }
  }
}

/** A session from the stored JWT when it is still good, else a fresh one bought with the API key's proof of work. */
async function session(creds: MailCredential): Promise<string> {
  const key = creds.apiKey ?? creds.session ?? ''
  const cached = sessions.get(key)
  if (cached && cached.until - Date.now() > 30_000) return cached.jwt
  if (!creds.apiKey) {
    // Older records stored only a session; it cannot be renewed, so use it until it expires.
    if (creds.session) return creds.session
    throw new Error('atomic mail has no api key or session')
  }
  const auth = creds.authUrl || AUTH
  const challengeResponse = await fetch(`${auth}/api/v1/challenge`, { method: 'POST' })
  if (!challengeResponse.ok) throw new Error(`atomic challenge ${challengeResponse.status}`)
  const challengeJwt = bearer(challengeResponse)
  const claims = JSON.parse(Buffer.from(challengeJwt.split('.')[1] ?? '', 'base64url').toString()) as { jti?: string; difficulty?: number }
  if (!claims.jti || typeof claims.difficulty !== 'number') throw new Error('atomic challenge malformed')
  const { powHex, nonce } = await solve(claims.jti, claims.difficulty, DEFAULT_SALT)
  const r = await fetch(`${auth}/api/v1/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${challengeJwt}` },
    body: JSON.stringify({ powHex, nonce, apiKey: creds.apiKey }),
  })
  if (!r.ok) throw new Error(`atomic session ${r.status}`)
  const jwt = bearer(r)
  if (!jwt) throw new Error('atomic session response had no token')
  sessions.set(key, { jwt, until: decodeExpiry(jwt) || Date.now() + 9 * 60_000 })
  return jwt
}

/** A new mailbox: the service's own client does the same proof of work, and the session it returns carries the key. */
export interface AtomicAccount {
  /** The local part; mail to `<inboxId>@atomicmail.ai` is this inbox. */
  inboxId: string
  /** The account's API key, which buys a session for as long as the gremlin keeps it. */
  apiKey: string
  session: string
  authUrl: string
  apiUrl: string
}

/**
 * Create an inbox. There is no browser form and no human: an unattended scrypt proof of work buys a session, and the
 * session's response hands back the API key that later renews it. The name is random and short (13 characters), inside
 * the service's 5–21 character rule.
 */
export async function atomicRegister(authUrl = AUTH, apiUrl = API): Promise<AtomicAccount> {
  let conflict = ''
  // A generated name can collide with an existing inbox, and a rate-limited network leaves the challenge unusable;
  // either way the service answers 409 and the next attempt starts over with a new name and challenge.
  for (let attempt = 0; attempt < 6; attempt++) {
    if (attempt > 0) await sleep(3_000)
    const username = `gremlin${randomBytes(3).toString('hex')}`
    const challengeResponse = await post(`${authUrl}/api/v1/challenge`)
    if (!challengeResponse.ok) throw new Error(`atomic challenge ${challengeResponse.status}`)
    const challengeJwt = bearer(challengeResponse)
    const claims = JSON.parse(Buffer.from(challengeJwt.split('.')[1] ?? '', 'base64url').toString()) as { jti?: string; difficulty?: number }
    if (!claims.jti || typeof claims.difficulty !== 'number') throw new Error('atomic challenge malformed')
    const { powHex, nonce } = await solve(claims.jti, claims.difficulty, DEFAULT_SALT)
    const r = await post(`${authUrl}/api/v1/session`, {
      headers: { 'content-type': 'application/json', authorization: `Bearer ${challengeJwt}` },
      body: JSON.stringify({ powHex, nonce, username }),
    })
    if (r.status === 409) {
      conflict = `atomic signup 409: ${(await r.text().catch(() => '')).slice(0, 400)}`
      continue
    }
    if (!r.ok) throw new Error(`atomic signup ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`)
    const sessionJwt = bearer(r)
    const body = await r.json().catch(() => ({})) as { apiKey?: string; inboxId?: string; inbox?: string }
    if (!sessionJwt || !body.apiKey) throw new Error('atomic signup returned no api key')
    sessions.set(body.apiKey, { jwt: sessionJwt, until: decodeExpiry(sessionJwt) || Date.now() + 9 * 60_000 })
    return { inboxId: body.inboxId ?? body.inbox ?? username, apiKey: body.apiKey, session: sessionJwt, authUrl, apiUrl }
  }
  throw new Error(conflict || 'atomic signup conflicted')
}

/** Trade the session for a capability. `retry-after` is honoured once; Atomic Mail rate-limits aggressively. */
async function capability(creds: MailCredential): Promise<string> {
  const current = await session(creds)
  const cached = capabilities.get(current)
  // Mint a little early: a capability that expires between the check and the request is a needless 401.
  if (cached && cached.until - Date.now() > 20_000) return cached.jwt
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await fetch(`${creds.authUrl || AUTH}/api/v1/capability`, {
      method: 'POST',
      headers: { authorization: `Bearer ${current}` },
    })
    const jwt = bearer(r)
    if (r.ok && jwt) {
      capabilities.set(current, { jwt, until: decodeExpiry(jwt) || Date.now() + 90_000 })
      return jwt
    }
    if (r.status !== 429 || attempt === 2) throw new Error(`atomic capability ${r.status}`)
    await sleep(Number(r.headers.get('retry-after') ?? 5) * 1000)
  }
  throw new Error('atomic capability rate limited')
}

async function jmap(creds: MailCredential, methodCalls: unknown[]): Promise<{ methodResponses?: [string, any][] }> {
  const token = await capability(creds)
  const r = await fetch(`${creds.apiUrl || API}/jmap`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail'], methodCalls }),
  })
  if (!r.ok) throw new Error(`atomic jmap ${r.status}: ${(await r.text()).slice(0, 200)}`)
  return r.json() as Promise<{ methodResponses?: [string, any][] }>
}

const address = (m: any): string => (m?.from ?? []).map((f: { email?: string }) => f.email ?? '').filter(Boolean).join(', ')

/** Newest first. The account is the inbox, so no address filter is needed (and none is offered). */
export async function listAtomic(creds: MailCredential, limit = 20): Promise<MailMessage[]> {
  const out = await jmap(creds, [
    ['Email/query', { limit, sort: [{ property: 'receivedAt', isAscending: false }] }, 'q'],
    ['Email/get', {
      '#ids': { resultOf: 'q', name: 'Email/query', path: '/ids' },
      properties: ['id', 'subject', 'from', 'to', 'receivedAt', 'preview'],
      fetchTextBodyValues: false,
    }, 'g'],
  ])
  const list = out.methodResponses?.[1]?.[1]?.list ?? []
  return list.map((m: any) => ({
    id: String(m.id ?? ''),
    from: address(m),
    to: (m.to ?? []).map((t: { email?: string }) => t.email ?? '').filter(Boolean),
    subject: m.subject,
    preview: m.preview,
    timestamp: m.receivedAt ?? new Date().toISOString(),
  }))
}

/** One message in full, including the text part when the server hands it over. */
export async function readAtomic(creds: MailCredential, id: string): Promise<MailBody> {
  const out = await jmap(creds, [
    ['Email/get', {
      ids: [id],
      properties: ['id', 'subject', 'from', 'receivedAt', 'preview', 'bodyValues', 'textBody'],
      fetchTextBodyValues: true,
      maxBodyValueBytes: 100_000,
    }, 'g'],
  ])
  const m = out.methodResponses?.[0]?.[1]?.list?.[0] ?? {}
  const values = m.bodyValues ?? {}
  const text = (m.textBody ?? [])
    .map((p: { partId?: string }) => values[p.partId ?? '']?.value ?? '')
    .filter(Boolean)
    .join('\n')
  return { subject: m.subject, from: address(m), text: text || m.preview }
}
