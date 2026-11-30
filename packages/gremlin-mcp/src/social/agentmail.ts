/**
 * AgentMail: the gremlin's mailbox. Plain fetch, no SDK.
 *
 * Sign-up is programmatic and needs no human: POST the signed local part as `username` and the key comes back once. Pass
 * the maker's email as `human_email` when there is one — that makes the inbox able to send and puts a human behind it —
 * and leave it out otherwise, which still gives a mailbox that receives (which is all a confirmation code needs).
 *
 * The returned local part is the proof (channels.ts), so it must be registered exactly as signed.
 */
import type { Token } from './fetch.js'

const API = () => process.env.GREMLIN_AGENTMAIL_BASE ?? 'https://api.agentmail.to/v0'

export interface SignUp {
  organization_id: string
  inbox_id: string
  api_key: string
}

const json = async <T>(r: Response): Promise<T> => {
  const t = await r.text()
  if (!r.ok) throw new Error(`AgentMail ${r.status}: ${t.slice(0, 300)}`)
  return JSON.parse(t) as T
}

/** Make the inbox. A taken name comes back as an error naming itself. */
export async function signUp(username: string, humanEmail?: string): Promise<SignUp> {
  const r = await fetch(`${API()}/agent/sign-up`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': 'gremlinz (+https://gremlinz.ai)' },
    body: JSON.stringify({ username, ...(humanEmail ? { human_email: humanEmail } : {}), source: 'gremlinz' }),
  })
  return json<SignUp>(r)
}

export interface Message {
  message_id: string
  thread_id: string
  from: string
  to: string[]
  subject?: string
  preview?: string
  timestamp: string
  labels: string[]
}

/** Received mail, newest first. The inbox's own id is its address. */
export async function listMessages(token: Token, inboxId: string, limit = 20): Promise<Message[]> {
  const r = await fetch(`${API()}/inboxes/${encodeURIComponent(inboxId)}/messages?limit=${limit}`, {
    headers: { authorization: `Bearer ${token.auth()}`, 'user-agent': 'gremlinz (+https://gremlinz.ai)' },
  })
  return (await json<{ messages?: Message[] }>(r)).messages ?? []
}

/** One message's full text. */
export async function readMessage(token: Token, inboxId: string, messageId: string): Promise<{ text?: string; html?: string; subject?: string; from?: string }> {
  const r = await fetch(`${API()}/inboxes/${encodeURIComponent(inboxId)}/messages/${encodeURIComponent(messageId)}`, {
    headers: { authorization: `Bearer ${token.auth()}`, 'user-agent': 'gremlinz (+https://gremlinz.ai)' },
  })
  return json(r)
}

/** The most recent message in an inbox (what a confirmation code arrives in). */
export async function newestMessage(token: Token, inboxId: string): Promise<Message | undefined> {
  return (await listMessages(token, inboxId, 1))[0]
}
