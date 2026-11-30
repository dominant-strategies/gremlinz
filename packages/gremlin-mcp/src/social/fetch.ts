/**
 * Reading the platforms: the whoami the gremlin's own token answers for, and the placement leg for each channel.
 *
 * Everything is fetched straight from the platform with the gremlin's token; the board is never consulted, so a binding
 * is checked against the source and not against a copy of itself. A fetch that fails becomes a reason, never a throw.
 */
import { resolveMx } from 'node:dns/promises'
import { GITHUB_RESUME, type Binding, type ChannelAnswer, type ChannelIdentity } from '@gremlins/hatch'

const UA = 'gremlinz (+https://gremlinz.ai)'

export interface Token {
  /** The API base, so tests can point at a local server. */
  base: string
  /** The gremlin's own credential. */
  auth: () => string
}

export const GITHUB_API = 'https://api.github.com'
export const X_API = 'https://api.x.com'
export const REDDIT_OAUTH = 'https://oauth.reddit.com'

const get = async (url: string, headers: Record<string, string>): Promise<Response> =>
  fetch(url, { headers: { 'user-agent': UA, ...headers }, redirect: 'follow' })

const bearer = (t: Token) => ({ authorization: `Bearer ${t.auth()}` })

/** GitHub: the login (and numeric id) the token answers for. */
export async function githubWhoami(t: Token): Promise<ChannelIdentity | null> {
  try {
    const who = await get(`${t.base}/user`, bearer(t))
    if (!who.ok) return null
    const u = (await who.json()) as { login?: string; id?: number }
    return u.login ? { handle: u.login, ...(u.id ? { id: String(u.id) } : {}) } : null
  } catch { return null }
}

/** The signed resume file, read from the gremlin's own repo. */
export async function githubAnswer(t: Token, b: Binding): Promise<ChannelAnswer> {
  const owner = (await githubWhoami(t))?.handle ?? b.handle
  try {
    const r = await get(`https://raw.githubusercontent.com/${owner}/resume/${GITHUB_RESUME.branch}/${GITHUB_RESUME.path}`, {})
    return r.ok ? { body: await r.text() } : {}
  } catch { return {} }
}

/** X: the account the token belongs to. */
export async function xWhoami(t: Token): Promise<ChannelIdentity | null> {
  try {
    const r = await get(`${t.base}/2/users/me`, bearer(t))
    if (!r.ok) return null
    const u = (await r.json()) as { data?: { id?: string; username?: string } }
    return u.data?.username ? { handle: u.data.username, ...(u.data.id ? { id: u.data.id } : {}) } : null
  } catch { return null }
}

/** The pinned post, found from the account itself and then read by id. */
export async function xAnswer(t: Token, me: ChannelIdentity | null): Promise<ChannelAnswer> {
  if (!me?.id) return {}
  try {
    const pinned = await get(`${t.base}/2/users/${me.id}/tweets?pinned_tweet_id=1&tweet.fields=text`, bearer(t))
    if (!pinned.ok) return {}
    const id = ((await pinned.json()) as { data?: { id?: string }[] }).data?.[0]?.id
    if (!id) return {}
    const post = await get(`${t.base}/2/tweets/${id}?tweet.fields=text`, bearer(t))
    if (!post.ok) return {}
    const text = ((await post.json()) as { data?: { text?: string } }).data?.text
    return text ? { text } : {}
  } catch { return {} }
}

/** Reddit: the profile body carries the name the token belongs to, and the about text. */
export async function redditAnswer(t: Token, b: Binding): Promise<ChannelAnswer> {
  try {
    const r = await get(`${t.base}/user/${b.handle}/about`, bearer(t))
    return r.ok ? { body: await r.text() } : {}
  } catch { return {} }
}

export async function nip05Name(domain: string, b: Binding): Promise<string | null> {
  try {
    const r = await get(`https://${domain}/.well-known/nostr.json?name=_`, {})
    if (!r.ok) return null
    const names = ((await r.json()) as { names?: Record<string, string> }).names ?? {}
    return names[b.handle.split('.')[0]!.toLowerCase()] ? b.handle.split('.')[0]! : null
  } catch { return null }
}

/** A domain has an MX record (a mailbox there is reachable at all). */
export async function domainHasMx(domain: string): Promise<boolean> {
  try { return (await resolveMx(domain)).length > 0 } catch { return false }
}

/** The token for a binding's channel, built from what social.json stores for it ({ accessToken | token | apiKey }). */
export function tokenFor(creds: Record<string, string> | undefined, channel: Binding['channel']): Token | undefined {
  const auth = creds?.accessToken ?? creds?.token ?? creds?.apiKey
  if (!auth) return undefined
  const base = process.env.GREMLIN_SOCIAL_BASE ?? (channel === 'github' ? GITHUB_API : channel === 'x' ? X_API : REDDIT_OAUTH)
  return { base, auth: () => auth }
}
