/**
 * The gremlin's mailbox, whichever provider made it.
 *
 * `social.json` keeps credentials as a flat string map, and `provider` names who answers: AgentMail's own API, or
 * Resend's inbound receiving API (a `<team>.resend.app` subdomain that takes mail from day one, with no domain or DNS
 * for the maker to own). Everything above this file — the signed local part, the binding, the tools — sees the same
 * messages, so a gremlin that moves provider keeps its address and its proof.
 *
 * A provider's key can read every address it hosts (AgentMail's console, Resend's team), so listing always asks for
 * the binding's own address; the filter is the only thing that keeps one gremlin to its own mail.
 */
import { listMessages, readMessage } from './agentmail.js'
import { listReceived, readReceived } from './resend.js'
import { listAtomic, readAtomic } from './atomic.js'

/** Credentials as social.json stores them: flat strings, with `provider` naming the reader. */
export interface MailCredential {
  provider?: string
  apiKey?: string
  /** AgentMail's inbox id, which is also its address. */
  inboxId?: string
  /** Resend's inbound subdomain (`<team>.resend.app`). */
  domain?: string
  /** Atomic Mail's session JWT, which mints the short-lived capability. */
  session?: string
  /** Atomic Mail's service roots, when a test points somewhere else. */
  authUrl?: string
  apiUrl?: string
}

/** A message summary: enough for a list, and enough to find a code in the subject. */
export interface MailMessage {
  id: string
  from: string
  to: string[]
  subject?: string
  preview?: string
  timestamp: string
}

/** One message in full. */
export interface MailBody {
  text?: string
  html?: string
  subject?: string
  from?: string
}

/** Resend keys start `re_`; older records predate the `provider` field, so the key's shape is the second signal. */
const usesResend = (creds: MailCredential): boolean => creds.provider === 'resend' || /^re_/.test(creds.apiKey ?? '')
const usesAtomic = (creds: MailCredential): boolean => creds.provider === 'atomicmail'

const token = (creds: MailCredential) => ({ base: '', auth: () => creds.apiKey! })

/** Newest first, for the address the binding claims. */
export async function listMail(creds: MailCredential, address: string, limit = 20): Promise<MailMessage[]> {
  if (usesAtomic(creds)) return listAtomic(creds, limit)
  if (usesResend(creds)) return listReceived(creds.apiKey!, address, limit)
  const messages = await listMessages(token(creds), address, limit)
  return messages.map((m) => ({ id: m.message_id, from: m.from, to: m.to, subject: m.subject, preview: m.preview, timestamp: m.timestamp }))
}

/** One message in full; `id` is what listing returned. */
export async function readMail(creds: MailCredential, address: string, id: string): Promise<MailBody> {
  if (usesAtomic(creds)) return readAtomic(creds, id)
  if (usesResend(creds)) return readReceived(creds.apiKey!, id)
  return readMessage(token(creds), address, id)
}

/**
 * The verification code in a message, when there is one. Eight digits first: GitHub's own codes are eight. Some
 * providers put the code only in the HTML part, so that is the fallback once the plain text got a look.
 */
export function verificationCode(message: { subject?: string; preview?: string; text?: string; html?: string }): string | undefined {
  const plain = [message.subject, message.preview, message.text].filter(Boolean).join('\n')
  const found = /\b(\d{8})\b/.exec(plain)?.[1] ?? /\b(\d{6})\b/.exec(plain)?.[1]
  if (found || !message.html) return found
  const stripped = message.html.replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ')
  return /\b(\d{8})\b/.exec(stripped)?.[1] ?? /\b(\d{6})\b/.exec(stripped)?.[1]
}
