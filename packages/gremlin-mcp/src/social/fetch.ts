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

/** One cookie from a stored header. */
const cookieValue = (header: string | undefined, name: string): string | undefined =>
  header?.split(';').map((s) => s.trim()).find((s) => s.startsWith(`${name}=`))?.slice(name.length + 1)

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

// ── X with the gremlin's own browser cookies ────────────────────────────────────────────────────────────────────
//
// X's developer API is closed to a fresh account, but the web session is not: the same GraphQL endpoints the logged-in
// page calls answer a plain fetch when the cookie jar, the public web bearer and the session's CSRF token ride along.
// The cookie `twid` names the account the session belongs to, so a handle is claimed only when the profile's numeric id
// matches it — the cookie answers the whoami, the GraphQL answer merely names the handle.

/** The public web bearer every logged-in page ships (not an account credential; it is the same for everyone). */
export const X_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA'

/** Query ids move when X rebuilds its bundles; they are the only versioned part of the web API. */
const X_QUERIES = {
  user: {
    id: 'AMIBMjtxEEATh4z8V9GtRg',
    features: {
      hidden_profile_subscriptions_enabled: true,
      profile_label_improvements_pcf_label_in_post_enabled: true,
      responsive_web_profile_redirect_enabled: true,
      rweb_tipjar_consumption_enabled: false,
      verified_phone_label_enabled: false,
      subscriptions_verification_info_is_identity_verified_enabled: true,
      subscriptions_verification_info_verified_since_enabled: true,
      highlights_tweets_tab_ui_enabled: true,
      responsive_web_twitter_article_notes_tab_enabled: true,
      subscriptions_feature_can_gift_premium: false,
      creator_subscriptions_tweet_preview_api_enabled: true,
      responsive_web_graphql_timeline_navigation_enabled: true,
    },
    toggles: { withPayments: false, withAuxiliaryUserLabels: true },
  },
  timeline: {
    id: 'ZFKu1DFS63hgrkLzR3Hsdw',
    features: {
      rweb_video_screen_enabled: false,
      rweb_cashtags_enabled: true,
      profile_label_improvements_pcf_label_in_post_enabled: true,
      responsive_web_profile_redirect_enabled: true,
      rweb_tipjar_consumption_enabled: false,
      verified_phone_label_enabled: false,
      creator_subscriptions_tweet_preview_api_enabled: true,
      responsive_web_graphql_timeline_navigation_enabled: true,
      premium_content_api_read_enabled: false,
      communities_web_enable_tweet_community_results_fetch: true,
      c9s_tweet_anatomy_moderator_badge_enabled: true,
      responsive_web_grok_analyze_button_fetch_trends_enabled: false,
      responsive_web_grok_analyze_post_followups_enabled: true,
      rweb_cashtags_composer_attachment_enabled: true,
      responsive_web_jetfuel_frame: true,
      rweb_sports_post_context_enabled: false,
      x_elections_post_context_enabled: true,
      responsive_web_grok_share_attachment_enabled: true,
      responsive_web_grok_annotations_enabled: true,
      articles_preview_enabled: true,
      responsive_web_edit_tweet_api_enabled: true,
      rweb_conversational_replies_downvote_enabled: false,
      graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
      view_counts_everywhere_api_enabled: true,
      longform_notetweets_consumption_enabled: true,
      responsive_web_twitter_article_tweet_consumption_enabled: true,
      content_disclosure_indicator_enabled: true,
      content_disclosure_ai_generated_indicator_enabled: true,
      responsive_web_grok_show_grok_translated_post: true,
      responsive_web_grok_analysis_button_from_backend: true,
      post_ctas_fetch_enabled: true,
      freedom_of_speech_not_reach_fetch_enabled: true,
      standardized_nudges_misinfo: true,
      tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
      longform_notetweets_rich_text_read_enabled: true,
      longform_notetweets_inline_media_enabled: false,
      responsive_web_nested_quote_preview_enabled: true,
      responsive_web_grok_image_annotation_enabled: true,
      responsive_web_grok_imagine_annotation_enabled: true,
      responsive_web_made_on_x_label_enabled: false,
      responsive_web_grok_community_note_auto_translation_is_enabled: true,
      responsive_web_enhance_cards_enabled: false,
    },
    toggles: { withPayments: false, withArticlePlainText: false },
  },
} as const

/** The web host the page talks to, so tests can point it at a local server. */
const xWeb = () => process.env.GREMLIN_X_WEB ?? 'https://x.com'

/** The session's own headers; the CSRF token is the `ct0` cookie, and the bearer is the public one. */
function xHeaders(creds: Record<string, string>): Record<string, string> | undefined {
  const cookies = creds.cookies
  if (!cookies) return undefined
  const csrf = cookieValue(cookies, 'ct0')
  if (!csrf) return undefined
  return {
    accept: '*/*',
    'content-type': 'application/json',
    cookie: cookies,
    authorization: `Bearer ${X_BEARER}`,
    'x-csrf-token': csrf,
    'x-twitter-active-user': 'yes',
    'x-twitter-auth-type': 'OAuth2Session',
    'x-twitter-client-language': 'en',
    referer: 'https://x.com/',
    ...(creds.userAgent ? { 'user-agent': creds.userAgent } : {}),
  }
}

async function xGraphql(query: { id: string; features: unknown; toggles: unknown }, name: string, variables: unknown, headers: Record<string, string>): Promise<any | null> {
  const q = new URLSearchParams({
    variables: JSON.stringify(variables),
    features: JSON.stringify(query.features),
    fieldToggles: JSON.stringify(query.toggles),
  })
  try {
    const r = await fetch(`${xWeb()}/i/api/graphql/${query.id}/${name}?${q}`, { headers, redirect: 'follow' })
    if (!r.ok) return null
    return await r.json()
  } catch { return null }
}

/** The account id the session belongs to (`twid` is `u=<numeric id>`, URL-encoded). */
function xSessionId(creds: Record<string, string>): string | undefined {
  const twid = cookieValue(creds.cookies, 'twid')
  if (!twid) return undefined
  try {
    return /(?:^|[?&])u=(\d+)/.exec(decodeURIComponent(twid))?.[1]
  } catch { return undefined }
}

/** The handle the browser's session owns, read from the web GraphQL with the stored cookies. */
export async function xWhoamiWithCreds(creds: Record<string, string> | undefined, handle: string): Promise<ChannelIdentity | null> {
  if (!creds?.cookies) return null
  const headers = xHeaders(creds)
  const session = xSessionId(creds)
  if (!headers || !session) return null
  const out = await xGraphql(X_QUERIES.user, 'UserByScreenName', { screen_name: handle, withGrokTranslatedBio: true }, headers)
  const result = out?.data?.user?.result
  if (!result?.rest_id || String(result.rest_id) !== session) return null
  const screen = result.core?.screen_name
  return screen ? { handle: screen, id: String(result.rest_id) } : null
}

/** Every tweet text in a timeline payload, wherever X nested it. */
function tweetTexts(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const x of node) tweetTexts(x, out); return out }
  const record = node as Record<string, unknown>
  const legacy = record.legacy as { full_text?: unknown } | undefined
  if (typeof legacy?.full_text === 'string') out.push(legacy.full_text)
  const note = record.note_tweet as { note_tweet_results?: { result?: { text?: unknown } } } | undefined
  const noteText = note?.note_tweet_results?.result?.text
  if (typeof noteText === 'string') out.push(noteText)
  for (const value of Object.values(record)) tweetTexts(value, out)
  return out
}

/**
 * The public profile page, read without the session: X renders the posts into it, and a fresh account's GraphQL read
 * quota runs out long before the public page does. No cookies: a stale session makes Cloudflare answer with a check.
 */
export async function xProfileHtml(handle: string, userAgent?: string): Promise<string> {
  try {
    const r = await fetch(`${xWeb()}/${encodeURIComponent(handle)}`, {
      headers: { accept: 'text/html,application/xhtml+xml', 'accept-language': 'en', ...(userAgent ? { 'user-agent': userAgent } : {}) },
    })
    return r.ok ? await r.text() : ''
  } catch { return '' }
}

/** The account's own recent posts, read through the web GraphQL; the proof is the one carrying `@@`. */
export async function xAnswerWithCreds(creds: Record<string, string> | undefined, me: ChannelIdentity | null): Promise<ChannelAnswer> {
  if (!creds?.cookies || !me?.id) return {}
  const headers = xHeaders(creds)
  if (!headers) return {}
  const out = await xGraphql(X_QUERIES.timeline, 'UserOriginalsTimeline', {
    userId: me.id, count: 20, includePromotedContent: true, withQuickPromoteEligibilityTweetFields: true, withVoice: true,
  }, headers)
  const texts = [...new Set(tweetTexts(out?.data ?? out))]
  // Every post is offered: an older proof carries a different nonce, so only this binding's line can match.
  if (texts.length > 0) return { text: texts.join('\n') }
  const html = await xProfileHtml(me.handle, creds.userAgent)
  return html ? { text: html } : {}
}

/** Reddit: the profile body carries the name the account belongs to, and the about text. */
export async function redditAnswer(creds: Record<string, string> | undefined, b: Binding, t?: Token): Promise<ChannelAnswer> {
  try {
    // With an OAuth token, the API answers about the account directly. Without one (the common case since Reddit's
    // self-service app approval closed), the public profile JSON is read with the browser's cookies and user agent:
    // Reddit's edge rejects a bare fetch from a datacenter.
    const url = t ? `${t.base}/user/${encodeURIComponent(b.handle)}/about` : `https://www.reddit.com/r/u_${encodeURIComponent(b.handle)}/about.json`
    const headers: Record<string, string> = { accept: 'application/json' }
    if (t) Object.assign(headers, bearer(t))
    if (creds?.cookies) headers.cookie = creds.cookies
    if (creds?.userAgent) headers['user-agent'] = creds.userAgent
    const r = await get(url, headers)
    if (!r.ok) return {}
    const raw = (await r.json()) as { data?: { name?: string; display_name?: string }; subreddit?: { display_name?: string } }
    const sub = (raw.data ?? raw.subreddit ?? raw) as { display_name?: string }
    return sub && sub.display_name ? { body: JSON.stringify({ subreddit: sub }) } : {}
  } catch { return {} }
}

/**
 * Write the Reddit profile's public description through the mutation the settings page uses. The stored cookies are
 * the session; the CSRF token rides in them. Returns false when Reddit refuses (an expired session, a rate limit).
 */
export async function redditDescribe(creds: Record<string, string> | undefined, handle: string, description: string): Promise<boolean> {
  if (!creds?.cookies) return false
  const headers: Record<string, string> = { accept: 'application/json', cookie: creds.cookies }
  if (creds.userAgent) headers['user-agent'] = creds.userAgent
  try {
    const about = await get(`https://www.reddit.com/r/u_${encodeURIComponent(handle)}/about.json?x=${Date.now()}`, headers)
    if (!about.ok) return false
    const body = (await about.json()) as { data?: { name?: string } }
    const subredditId = body.data?.name
    if (!subredditId) return false
    const csrf = cookieValue(creds.cookies, 'csrf_token') ?? ''
    const r = await fetch('https://www.reddit.com/svc/shreddit/graphql', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ csrf_token: csrf, operation: 'UpdateSubredditSettings', variables: { input: { subredditId, publicDescription: description } } }),
    })
    if (!r.ok) return false
    const out = (await r.json().catch(() => null)) as { data?: { updateSubredditSettings?: { ok?: boolean } } } | null
    return Boolean(out?.data?.updateSubredditSettings?.ok)
  } catch { return false }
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
