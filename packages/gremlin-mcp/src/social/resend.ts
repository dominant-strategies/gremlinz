/**
 * Resend's inbound mail: the receiving API, read with the team's own key. Plain fetch, no SDK.
 *
 * Every Resend team gets an inbound subdomain (`<team>.resend.app`) whose MX records are already published, so a
 * signed local part is reachable without buying a domain or touching DNS — which is why Resend is the mailbox provider
 * and not just a sender. The key reads every address on the subdomain, so listing always filters by the binding's own
 * address; a message is then fetched in full by id.
 */
import type { MailBody, MailMessage } from './mail.js'

const API = () => process.env.GREMLIN_RESEND_BASE ?? 'https://api.resend.com'
const UA = 'gremlinz (+https://gremlinz.ai)'

const json = async <T>(r: Response): Promise<T> => {
  const t = await r.text()
  if (!r.ok) throw new Error(`Resend ${r.status}: ${t.slice(0, 300)}`)
  return JSON.parse(t) as T
}

/** The fields both the list and one message carry. */
interface Received {
  id: string
  to?: string[] | string
  from?: string
  subject?: string
  created_at?: string
  text?: string | null
  html?: string | null
}

const addresses = (to: Received['to']): string[] => (Array.isArray(to) ? to : to ? [to] : [])

export async function listReceived(apiKey: string, address: string, limit = 20): Promise<MailMessage[]> {
  const r = await fetch(`${API()}/emails/receiving?to=${encodeURIComponent(address)}&limit=${limit}`, {
    headers: { authorization: `Bearer ${apiKey}`, 'user-agent': UA },
  })
  const body = await json<{ data?: Received[] }>(r)
  return (body.data ?? []).map((m) => ({
    id: m.id,
    from: m.from ?? '',
    to: addresses(m.to),
    subject: m.subject,
    timestamp: m.created_at ?? '',
  }))
}

export async function readReceived(apiKey: string, id: string): Promise<MailBody> {
  const r = await fetch(`${API()}/emails/receiving/${encodeURIComponent(id)}`, {
    headers: { authorization: `Bearer ${apiKey}`, 'user-agent': UA },
  })
  const m = await json<Received>(r)
  return { text: m.text ?? undefined, html: m.html ?? undefined, subject: m.subject, from: m.from }
}

/** Whether a stored key looks like Resend's (`re_…`), for records that predate the `provider` field. */
export const isResendKey = (key: string | undefined): boolean => /^re_/.test(key ?? '')
