/**
 * A throwaway inbox for the one confirmation a mailbox provider's own sign-up sends.
 *
 * A gremlin needs a mailbox before it can make a mailbox: Resend confirms its account by mail, and the gremlin has
 * nothing to read yet. mail.tm is a plain HTTP mailbox — create an account, poll it for a link, throw it away — with no
 * browser and no captcha. Only the confirmation link matters; the address never appears anywhere public.
 *
 * The service rate-limits bursts, so each call backs off and retries. A 429 in the middle of a sign-up is not a reason
 * to lose the account that was just created.
 */
import { randomBytes } from 'node:crypto'

const API = () => process.env.GREMLIN_MAILTM_BASE ?? 'https://api.mail.tm'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const call = async <T>(path: string, init: RequestInit = {}, tries = 4): Promise<T> => {
  for (let i = 0; ; i++) {
    const r = await fetch(`${API()}${path}`, {
      ...init,
      headers: { accept: 'application/json', 'user-agent': 'gremlinz (+https://gremlinz.ai)', ...(init.body ? { 'content-type': 'application/json' } : {}), ...init.headers },
    })
    if (r.ok) return (await r.json()) as T
    const body = (await r.text()).slice(0, 300)
    if ((r.status === 429 || r.status >= 500) && i < tries) {
      await sleep(2_000 * (i + 1))
      continue
    }
    throw new Error(`mail.tm ${r.status}: ${body}`)
  }
}

interface Summary {
  id: string
  from?: { address?: string } | string
  subject?: string
  intro?: string
  createdAt?: string
}

interface Full {
  text?: string
  html?: string[] | string
  subject?: string
  from?: { address?: string } | string
}

/** mail.tm answers either a plain array or a hydra collection, depending on how the negotiator feels. */
const listOf = <T>(body: T[] | { 'hydra:member'?: T[] }): T[] => (Array.isArray(body) ? body : body['hydra:member'] ?? [])

/** Unescape the few entities a mail body puts inside a URL, so the link can be opened as printed. */
const clean = (s: string) => s.replace(/&amp;/g, '&').replace(/&#x2F;/gi, '/').replace(/&quot;/g, '"').replace(/&#39;/g, "'")

export interface Disposable {
  address: string
  password: string
  /** The newest message whose text matches, or undefined when the deadline passes. */
  find(pattern: RegExp, timeoutMs?: number, pollMs?: number): Promise<string | undefined>
}

/**
 * A working inbox, discarded when the caller is done with it. The address is random rather than derived: nothing is
 * proven here, and a name that says nothing about the gremlin is one less thing the provider can publish.
 */
export async function disposableInbox(timeoutMs = 180_000, pollMs = 2_500): Promise<Disposable> {
  const domains = listOf(await call<{ domain?: string }[] | { 'hydra:member'?: { domain?: string }[] }>('/domains'))
  const domain = domains.find((d) => d.domain)?.domain
  if (!domain) throw new Error('mail.tm returned no domains')
  const address = `gremlin${randomBytes(5).toString('hex')}@${domain}`
  const password = randomBytes(18).toString('base64url')
  await call('/accounts', { method: 'POST', body: JSON.stringify({ address, password }) })
  const { token } = await call<{ token: string }>('/token', { method: 'POST', body: JSON.stringify({ address, password }) })
  const auth = { authorization: `Bearer ${token}` }
  const seen = new Set<string>()

  const find = async (pattern: RegExp, waitMs = timeoutMs): Promise<string | undefined> => {
    const deadline = Date.now() + waitMs
    for (;;) {
      const list = listOf(await call<Summary[] | { 'hydra:member'?: Summary[] }>('/messages', { headers: auth }))
      for (const m of list) {
        if (seen.has(m.id)) continue
        seen.add(m.id)
        const full = await call<Full>(`/messages/${m.id}`, { headers: auth })
        const html = Array.isArray(full.html) ? full.html.join('\n') : full.html ?? ''
        const body = clean([m.subject, m.intro, full.text, html].filter(Boolean).join('\n'))
        const match = pattern.exec(body)?.[0]
        if (match) return match
      }
      if (Date.now() >= deadline) return undefined
      await sleep(pollMs)
    }
  }

  return { address, password, find }
}
