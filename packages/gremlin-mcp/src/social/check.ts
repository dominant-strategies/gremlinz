/**
 * Re-checking bindings.
 *
 * A binding is only as good as the thing it points at still being there, so every one is re-checked about once a day
 * and can be checked on demand. A failed check marks it `stale` with the reason and leaves the record alone: the old
 * proof is still true history, and the gremlin may put the placement back and have it fresh again.
 */
import { boardPost } from '../board.js'
import { verify, type Binding, type ChannelIdentity, type Verifiers } from '@gremlins/hatch'
import { domainHasMx, githubAnswer, githubWhoami, nip05Name, redditAnswer, xAnswer, xAnswerWithCreds, xWhoami, xWhoamiWithCreds, type Token } from './fetch.js'
import type { SocialStore } from './store.js'

const DAY = 24 * 60 * 60_000

export interface CheckEnv {
  store: SocialStore
  /** Mint (and refresh) a token for a channel; undefined when the gremlin no longer holds usable credentials. */
  token: (b: Binding) => Promise<Token | undefined>
  now: () => Date
  /** Told about every verdict, so the board can keep its copy (and its stale marks) current. */
  publish?: (b: Binding) => Promise<void>
}

/** The whoami for the binding's channel, so the verifier can hold the platform answer against the account. */
async function whoami(t: Token, b: Binding): Promise<ChannelIdentity | null> {
  return b.channel === 'github' ? githubWhoami(t) : xWhoami(t)
}

async function verdict(env: CheckEnv, b: Binding) {
  if (b.channel === 'nip05') {
    // NIP-05 needs no credential: the file is public, and the gremlin's name in it is the whole answer.
    const name = await nip05Name(b.handle.split('.').slice(1).join('.'), b)
    return verify({ domainHasMx: false, answer: () => ({}), nip05Name: () => name }, b, { handle: b.handle })
  }
  if (b.channel === 'reddit') {
    // Reddit's app approval is closed to new accounts, so the usual proof is the public profile read with the
    // cookies from the gremlin's own browser; a token is used when one exists. The handle answers for itself.
    const t = await env.token(b).catch(() => undefined)
    const answer = await redditAnswer(env.store.load().credentials.reddit, b, t)
    return verify({ domainHasMx: false, answer: () => answer, nip05Name: () => null }, b, { handle: b.handle })
  }
  if (b.channel === 'x') {
    // X's developer API is closed to a fresh account, so the usual proof is the web session itself: the stored cookies
    // answer GraphQL, and `twid` says which account they belong to. A token is used when the gremlin has one.
    const creds = env.store.load().credentials.x
    if (creds?.cookies) {
      const me = await xWhoamiWithCreds(creds, b.handle)
      if (!me) return { ok: false as const, reason: 'the stored cookies no longer sign in' }
      const answer = await xAnswerWithCreds(creds, me)
      return verify({ domainHasMx: false, answer: () => answer, nip05Name: () => null }, b, { handle: me.handle, id: me.id })
    }
  }
  const t = await env.token(b)
  if (!t) return { ok: false as const, reason: 'the stored credentials no longer sign in' }
  if (b.channel === 'email') {
    // The mailbox name is the proof; the binding's own handle is used, so the verifier still has a leg if a provider
    // later returns the address in another casing.
    return verify(await verifiers(b, t, null), b, { handle: b.handle })
  }
  const me = await whoami(t, b)
  if (!me) return { ok: false as const, reason: 'the token no longer answers for an account' }
  return verify(await verifiers(b, t, me), b, { handle: me.handle, id: me.id })
}

/**
 * Everything a verifier may ask for, fetched only for the channel being checked. `answer` is synchronous, so the
 * fetch happens here and the verifier sees the result.
 */
async function verifiers(b: Binding, t: Token | undefined, me: ChannelIdentity | null): Promise<Verifiers> {
  const none = { answer: () => ({}), nip05Name: () => null }
  if (b.channel === 'email') return { domainHasMx: await domainHasMx(b.handle.split('@')[1] ?? ''), ...none }
  if (!t) return { domainHasMx: false, ...none }
  const answer = b.channel === 'github' ? await githubAnswer(t, b) : await xAnswer(t, me)
  return { domainHasMx: false, answer: () => answer, nip05Name: () => null }
}

/** Check one binding and record the result. Returns the stored binding. */
export async function check(env: CheckEnv, b: Binding): Promise<Binding> {
  const at = env.now().toISOString()
  let next: Binding
  try {
    const v = await verdict(env, b)
    next = v.ok
      ? { ...b, verified: { at: b.verified?.at ?? at, checked: at }, stale: null }
      : { ...b, stale: v.reason }
  } catch (e) {
    next = { ...b, stale: `the check failed: ${(e as Error).message}` }
  }
  const f = env.store.load()
  env.store.save({ ...f, bindings: f.bindings.map((x) => (x.challenge === b.challenge ? next : x)) })
  try { await env.publish?.(next) } catch { /* the board catches up on the next pass */ }
  return next
}

/** Check every binding when a day has passed since the last pass. Returns how many were checked. */
export async function checkDue(env: CheckEnv): Promise<number> {
  const f = env.store.load()
  const last = f.checkedAt ? Date.parse(f.checkedAt) : 0
  if (f.bindings.length === 0 || env.now().getTime() - last < DAY) return 0
  // Stamp only once the pass is done, so the slow checks cannot eat into the next day's window.
  const all = f.bindings
  for (const b of all) await check(env, b)
  env.store.save({ ...env.store.load(), checkedAt: env.now().toISOString() })
  return all.length
}

/**
 * Hand a binding to the board: the whole proof, plus the verdict the board may show. The board re-checks the signature
 * itself, so this never states anything it does not also carry.
 */
export async function publishBinding(b: Binding): Promise<void> {
  await boardPost(`/api/gremlins/${b.address}/bindings`, {
    channel: b.channel, handle: b.handle, nonce: b.nonce, challenge: b.challenge, sig: b.sig, created: b.created,
    verifiedAt: b.verified ? Date.parse(b.verified.checked) : null, stale: b.stale,
  })
}
