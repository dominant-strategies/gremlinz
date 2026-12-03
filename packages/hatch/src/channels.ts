/**
 * Channel accounts (research/identities.md): a gremlin's own mailbox, GitHub, X and Reddit accounts, and the binding
 * of each to its address.
 *
 * An account proves nothing on its own; the address is the identity. So a binding holds two legs and only counts when
 * both check: the address's key signs `gremlinz identity <address> <nonce>` (a sha256 of exactly that UTF-8 text, so a
 * verifier recovers with `recoverAddress` alone and nothing can drift), and the signed claim (with the nonce) sits where
 * the verifier looks over a first-party path only the account holder can edit. Nothing here trusts a platform's
 * word for who owns a handle, and a name in a bio proves nothing.
 *
 * Verifiers are pure: the caller supplies what it fetched, so anyone can re-check a binding without us and tests never
 * touch the network.
 */
import { recoverAddress, sha256, toUtf8Bytes, type HDNodeWallet } from 'ethers'

/**
 * Host-safe base-62 in fixed-size limbs of eight bytes (eleven characters, `62^11 > 2^64`), and a short last limb for
 * the remainder. Every limb is zero-padded to its width, so no digit is ever dropped and every length is fixed.
 */
// Lowercase only, because mail systems lowercase the local part; a case-folded mailbox still decodes.
const BASE = 36n
const DIGITS = '0123456789abcdefghijklmnopqrstuvwxyz'
const LIMBS = [0, 2, 4, 5, 7, 8, 10, 11, 13]
const LIMB = 8
/** How many digits `toDigits` spends on `length` bytes. */
const limbsWidth = (length: number) => {
  let n = 0
  for (let i = 0; i < length; i += LIMB) n += LIMBS[Math.min(LIMB, length - i)]!
  return n
}

export function toDigits(bytes: Uint8Array): string {
  // Whole limbs front to back, and whatever is left (a short limb) last. Digits are most significant first within a limb.
  let out = ''
  for (let i = 0; i < bytes.length; i += LIMB) {
    const limb = bytes.subarray(i, i + LIMB)
    let n = 0n
    for (const x of limb) n = (n << 8n) | BigInt(x)
    let chunk = ''
    for (let k = 0; k < LIMBS[limb.length]!; k++) { chunk = DIGITS[Number(n % BASE)] + chunk; n /= BASE }
    out += chunk
  }
  return out
}

export function fromDigits(text: string, length: number): Uint8Array {
  const out = new Uint8Array(length)
  // Mirror of `toDigits`: whole limbs front to back, the short remainder last. A digit string longer than `length`
  // needs is padding in front; one that is short is started from 0.
  let cursor = Math.max(0, text.length - limbsWidth(length))
  for (let i = 0; i < length; i += LIMB) {
    const size = Math.min(LIMB, length - i)
    const width = LIMBS[size]!
    let n = 0n
    for (let k = 0; k < width; k++) {
      const d = DIGITS.indexOf(text[cursor + k]!.toLowerCase())
      if (d < 0) throw new Error(`bad digit ${text[cursor + k]}`)
      n = n * BASE + BigInt(d)
    }
    cursor += width
    // The limb's first byte was packed highest, so the low bytes land at the high indexes.
    for (let j = 0; j < size; j++) { out[i + size - 1 - j] = Number(n & 0xffn); n >>= 8n }
  }
  return out
}

export const CHANNELS = ['email', 'github', 'x', 'reddit', 'nip05'] as const
export type Channel = (typeof CHANNELS)[number]

/** Every verifier's automatic leg: the account the gremlin's own token answers for (its whoami). */
export interface ChannelIdentity {
  /** The account's handle: the inbox address, the login, the NIP-05 name or the domain. */
  handle: string
  /** The account id when the platform has one (GitHub's numeric id, X's `data.id`, Reddit's `name`). */
  id?: string
}

/** What a verifier fetches, straight from the platform, never from the board. */
export interface ChannelAnswer {
  /** GitHub: the resume file's text; Reddit: the profile about JSON. Both are the placement leg. */
  body?: string
  /** X: the challenge post's text (the board may find the id; the text is then read at /2/tweets). */
  text?: string
}

/** Email: a signed local part and the base-36 tag of the binding's signature that it carries. */
export interface EmailAddress {
  local: string
  tag: string
}

export interface Binding {
  channel: Channel
  handle: string
  nonce: string
  /** Over exactly this text: `gremlinz identity <address> <nonce>`. */
  challenge: string
  sig: string
  created: string
  address: string
  /** How the claim was placed: null while only the challenge has been made. */
  placement: { ref: string; at: string } | null
  /** null until verified once. */
  verified: { at: string; checked: string } | null
  /** Why the newest check failed (kept after it passes again). */
  stale: string | null
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/
/**
 * A signed local part: 8 random characters, a dot, then the signature tag and 4 random characters — 29 characters in
 * all. A full r||s||v needs 106 base-36 digits, which no mailbox field takes (RFC 5321 caps the local part at 64 and
 * GitHub caps the whole address at 100), so the name carries a tag: a commitment to the signature. Sixteen digits are
 * about 83 bits, far more than enough to keep names apart. Lowercase only, because mail systems lowercase the local
 * part; and a provider that drops the dot leaves the tag where it was.
 */
const PAD = 4
const LEAD = 8
/** Enough base-36 digits to commit to the signature without spending the mailbox's room. */
const TAG_DIGITS = 16
const ALNUM = '[0-9a-z]'
const EMAIL_LOCAL = new RegExp(`^${ALNUM}{${LEAD}}\\.(${ALNUM}{${TAG_DIGITS}})${ALNUM}{${PAD}}$`)
const EMAIL_LOCAL_BARE = new RegExp(`^${ALNUM}{${LEAD}}(${ALNUM}{${TAG_DIGITS}})${ALNUM}{${PAD}}$`)

/** r||s||v, as one string per byte. */
const signatureBytes = (sig: string) => Uint8Array.from(sig.replace(/^0x/, '').match(/../g)!.map((x) => parseInt(x, 16)))

export const challengeText = (address: string, nonce: string) => `gremlinz identity ${address.toLowerCase()} ${nonce}`

export function newNonce(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** Start a binding: the gremlin's key signs the challenge. Throws when the signature is not from that address. */
export async function begin(address: string, channel: Channel, handle: string, sign: (text: string) => Promise<string>, now = () => new Date()): Promise<Binding> {
  if (!ADDRESS.test(address)) throw new Error(`not an address: ${address}`)
  if (!CHANNELS.includes(channel)) throw new Error(`unknown channel: ${channel}`)
  if (handle !== handle.trim()) throw new Error('trim the handle')
  const nonce = newNonce()
  const challenge = challengeText(address, nonce)
  const sig = await sign(challenge)
  if (recoverAddress(hashMessage(challenge), sig).toLowerCase() !== address.toLowerCase()) throw new Error('the signature is not from this address')
  return { channel, handle, nonce, challenge, sig, created: now().toISOString(), address: address.toLowerCase(), placement: null, verified: null, stale: null }
}

/** The provider prefix a term must carry to land in every verifier (`@@` is X's own term for a pinned post). */
export const placementText = (b: Binding) => (b.channel === 'x' ? `@@` : '@gremlinz') + ' ' + b.challenge

/** Where the claim goes, and which answer the verifier will read once it is there. */
export function placementRef(b: Binding): string {
  switch (b.channel) {
    case 'email': return 'nothing to place: the name is the proof. Keep it reachable'
    case 'github': return `commit .well-known/gremlin.json to a "resume" repo, then verify (read at ${GITHUB_RESUME.url(b.handle)})`
    case 'x': return '@@ <a pinned post of the challenge>'
    case 'reddit': return `https://www.reddit.com/r/u_${b.handle}/about.json`
    case 'nip05': return `_@${b.handle}`
  }
}

// ── email: the signed local part, built at the moment a field is filled ────────────────────────────────────────

/** The signature in base-36, cut to the digits a local part can hold. */
const signatureTag = (sig: string) => toDigits(signatureBytes(sig)).slice(0, TAG_DIGITS)

/**
 * The local part for a binding: 8 random characters, a dot, then the signature tag and a pad — 29 characters, well
 * inside every mailbox field (RFC 5321 and GitHub's 100-character address cap). It is made *before* the signup form is
 * submitted, because the account's name is the only proof an ownerless provider gives you without an API. What is
 * signed is the challenge, so the nonce rides inside it.
 */
export function emailLocal(b: Binding): string {
  const rnd = (n: number) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (x) => DIGITS[x % 36]).join('')
  return `${rnd(LEAD)}.${signatureTag(b.sig)}${rnd(PAD)}`
}

/** The local part in AgentMail's masked display form: `<first 3>…<last 3>`… — what the gremlin reads back. */
export const maskLocal = (local: string) => `${local.slice(0, 3)}…${local.slice(-3)}`

/** Split and check the local part of an email address; null when it does not carry a well-formed tag. */
export function parseEmailLocal(handle: string): EmailAddress | null {
  const local = handle.split('@')[0] ?? ''
  const m = EMAIL_LOCAL.exec(local) ?? EMAIL_LOCAL_BARE.exec(local)
  return m ? { local, tag: m[1]! } : null
}

// ── verifiers ──────────────────────────────────────────────────────────────────────────────────────────────────

export type Verdict = { ok: true } | { ok: false; reason: string }

const NO = (reason: string): Verdict => ({ ok: false, reason })

/** One leg of a claim: `text` is the challenge (or a place carrying it); `sig` is what the gremlin gave for it. */
function leg(b: Binding, text: string, sig: string): Verdict {
  if (!text.includes('@gremlinz ' + b.challenge) && !text.includes(challengeText(b.address, b.nonce))) return NO('the answer does not carry this binding\'s signed challenge')
  let signer: string
  try { signer = recoverAddress(hashMessage(b.challenge), sig) } catch { return NO('the signature does not parse') }
  return signer.toLowerCase() === b.address.toLowerCase() ? { ok: true } : NO('the signature is not from this address')
}

/** The placement leg for prose places: the claim is in the text, the signature is the gremlin's. */
const keyLeg = (b: Binding, text: string) => leg(b, text, b.sig)

/**
 * Email needs no fetch: the local part *is* the key leg. `domainHasMx` comes from the caller's DNS lookup and shows the
 * claim still points somewhere; a mail naming a plain, unsigned local part only earns a note, never `verified`.
 */
export function verifyEmail(b: Binding, whoami: ChannelIdentity, domainHasMx: boolean): Verdict {
  if (!domainHasMx) return NO('the mailbox domain has no MX record')
  const e = parseEmailLocal(whoami.handle)
  if (!e) return NO('the inbox name carries no signature (plain address)')
  // The tag is bound to the text the signature signed, so only one made for *this* challenge speaks for this binding.
  return e.tag === signatureTag(b.sig) ? { ok: true } : NO('the address carries a different binding')
}

/**
 * GitHub: the repo owner must be the token's account, and the file carries the challenge. The file is JSON, so the
 * signed challenge sits in its own field (a signature elsewhere in the file would not match the one here).
 */
export function verifyGithub(b: Binding, whoami: ChannelIdentity, answer: ChannelAnswer): Verdict {
  if (!answer.body) return NO('the resume file was not fetched')
  let f: { address?: unknown; source?: unknown; sig?: unknown; challenge?: unknown }
  try { f = JSON.parse(answer.body) } catch { return NO('the resume file is not JSON') }
  if (String(f.address ?? '').toLowerCase() !== b.address.toLowerCase()) return NO('the file names another address')
  if (f.source !== b.channel) return NO('the file does not say where it came from')
  if (whoami.handle.toLowerCase() !== b.handle.toLowerCase()) return NO('the token belongs to another account')
  return leg(b, String(f.challenge ?? ''), String(f.sig ?? ''))
}

export const GITHUB_RESUME = {
  path: '.well-known/gremlin.json',
  branch: 'main',
  /** The gremlin creates its own `resume` repo (owner = its login) and commits this one file to it. */
  build: (b: Binding, email: string) => JSON.stringify({ version: 1, address: b.address, source: 'github', handle: b.handle, email, challenge: b.challenge, sig: b.sig, nonce: b.nonce }, null, 2) + '\n',
  url: (handle: string) => `https://raw.githubusercontent.com/${handle}/resume/main/.well-known/gremlin.json`,
} as const

export function verifyX(b: Binding, whoami: ChannelIdentity, answer: ChannelAnswer): Verdict {
  if (!answer.text) return NO('no pinned post was read')
  if (whoami.handle.toLowerCase() !== b.handle.toLowerCase()) return NO('the token belongs to another account')
  return keyLeg(b, answer.text)
}

export function verifyReddit(b: Binding, whoami: ChannelIdentity, answer: ChannelAnswer): Verdict {
  if (!answer.body) return NO('the profile was not fetched')
  let d: { subreddit?: { public_description?: unknown; display_name?: unknown }; data?: { public_description?: unknown; display_name?: unknown } }
  try { d = JSON.parse(answer.body) } catch { return NO('the profile is not JSON') }
  // The public `/r/u_<name>/about.json` wraps the profile in `data`; the OAuth answer and the verifier's own tests use
  // `subreddit`. Both carry the same two fields, and the caller may pass either shape.
  const s = d.subreddit ?? d.data
  if (!s) return NO('no such profile (renamed or deleted)')
  // A user profile's display name carries Reddit's `u_` prefix; the binding's handle does not.
  const owner = String(s.display_name ?? '').toLowerCase().replace(/^u_/, '')
  if (owner !== b.handle.toLowerCase()) return NO('the token belongs to another account')
  return keyLeg(b, String(s.public_description ?? ''))
}

export interface Verifiers {
  /** MX lookup for the mailbox's domain. */
  domainHasMx: boolean
  /** The platform-side placement, fetched by the caller (X's text is read at /2/tweets, not at search). */
  answer: (b: Binding) => ChannelAnswer
  /** NIP-05: the `"names"` entry from `<domain>/.well-known/nostr.json`. */
  nip05Name: (b: Binding) => string | null
}

export function verify(handlers: Verifiers, b: Binding, whoami: ChannelIdentity): Verdict {
  switch (b.channel) {
    case 'email': return verifyEmail(b, whoami, handlers.domainHasMx)
    case 'github': return verifyGithub(b, whoami, handlers.answer(b))
    case 'x': return verifyX(b, whoami, handlers.answer(b))
    case 'reddit': return verifyReddit(b, whoami, handlers.answer(b))
    case 'nip05': return verifyNip05(b, whoami, handlers.nip05Name(b))
  }
}

/** NIP-05: the well-known name must be this gremlin's (the pubkey itself is published by the board, not here). */
export function verifyNip05(b: Binding, whoami: ChannelIdentity, name: string | null): Verdict {
  if (whoami.handle.toLowerCase() !== b.handle.toLowerCase()) return NO('the gremlin.json was read for another name')
  if (!name) return NO('the gremlin.json does not name this gremlin')
  return { ok: true }
}

// ── niceties ──────────────────────────────────────────────────────────────────────────────────────────────────

export const shortHandle = (b: Binding) => (b.channel === 'email' ? `…@${b.handle.split('@')[1] ?? b.handle}` : b.handle)
export const isStale = (b: Binding) => b.stale !== null

/** No prefix, so the hash is the same with `recoverAddress` in a verifier as with ethers' wallet signer. */
const hashMessage = (text: string) => sha256(toUtf8Bytes(text))

/** The gremlin's own signer: its EVM key, which is the address the board knows it by. */
export const hdSigner = (wallet: HDNodeWallet) => async (text: string) => wallet.signingKey.sign(hashMessage(text)).serialized

/** Re-check a stored binding's signature when loading it. */
export const signatureHolds = (b: Binding) => {
  try { return recoverAddress(hashMessage(b.challenge), b.sig).toLowerCase() === b.address.toLowerCase() } catch { return false }
}
