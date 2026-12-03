import { describe, expect, it } from 'vitest'
import { Wallet } from 'ethers'
import {
  begin, challengeText, emailLocal, fromDigits, hdSigner, maskLocal, parseEmailLocal, placementText, toDigits, verify, verifyEmail, verifyGithub, verifyNip05, verifyReddit, verifyX, type Binding, type Verifiers,
} from '../src/index.js'

const sign = (w: Wallet) => hdSigner(w as never)
const whoami = (h: string, id = '1') => ({ handle: h, id })
const nobody: Verifiers = { domainHasMx: false, answer: () => ({}), nip05Name: () => null }

async function gh(w: Wallet) {
  const b = await begin(w.address, 'github', 'gremlin-7', sign(w), () => new Date('2026-11-24T00:00:00Z'))
  const body = JSON.stringify({ version: 1, address: w.address.toLowerCase(), source: 'github', handle: b.handle, email: 'g@users.noreply.github.com', challenge: b.challenge, sig: b.sig, nonce: b.nonce })
  return { b, body }
}

describe('channel bindings', () => {
  it('refuses to begin with a signature that is not from the address', async () => {
    const a = Wallet.createRandom(), other = Wallet.createRandom()
    await expect(begin(a.address, 'reddit', 'snoo', sign(other))).rejects.toThrow('not from this address')
  })

  it('begins a binding with a signed challenge naming the address and a fresh nonce', async () => {
    const w = Wallet.createRandom()
    const b = await begin(w.address, 'reddit', 'snoo', sign(w))
    expect(b.challenge).toBe(challengeText(w.address, b.nonce))
    expect(b.challenge).toContain(w.address.toLowerCase())
    const b2 = await begin(w.address, 'reddit', 'snoo', sign(w))
    expect(b2.nonce).not.toBe(b.nonce)
    expect(b.placement).toBeNull()
  })

  it('verifies GitHub when owner, file and signature agree', async () => {
    const w = Wallet.createRandom()
    const { b, body } = await gh(w)
    expect(verifyGithub(b, whoami('gremlin-7'), { body })).toEqual({ ok: true })
  })

  it('rejects a GitHub file published on another account, holding another address\'s signature, or not tagged', async () => {
    const w = Wallet.createRandom()
    const { b, body } = await gh(w)
    expect(verifyGithub(b, whoami('impostor'), { body })).toMatchObject({ ok: false, reason: 'the token belongs to another account' })
    const f = JSON.parse(body)
    expect(verifyGithub(b, whoami('gremlin-7'), { body: JSON.stringify({ ...f, sig: 'x' }) })).toMatchObject({ ok: false, reason: 'the signature does not parse' })
    expect(verifyGithub(b, whoami('gremlin-7'), { body: JSON.stringify({ ...f, source: 'reddit' }) })).toMatchObject({ ok: false, reason: 'the file does not say where it came from' })
    expect(verifyGithub(b, whoami('gremlin-7'), { body: JSON.stringify({ ...f, address: Wallet.createRandom().address }) })).toMatchObject({ ok: false, reason: 'the file names another address' })
    expect(verifyGithub(b, whoami('gremlin-7'), { body: '<html>' })).toMatchObject({ ok: false, reason: 'the resume file is not JSON' })
  })

  it('rejects an X post carrying the right signature but an unbound challenge', async () => {
    const w = Wallet.createRandom(), attacker = Wallet.createRandom()
    const b = await begin(w.address, 'x', 'gremlin_7', sign(w))
    // The attacker's own binding for their own address, posted under their account, claimed for w.
    const own = await begin(attacker.address, 'x', 'gremlin_7', sign(attacker))
    expect(verifyX(b, whoami('gremlin_7'), { text: `@@ ${own.challenge} ${own.sig}` })).toMatchObject({ ok: false, reason: 'the answer does not carry this binding\'s signed challenge' })
    expect(verifyX(b, whoami('gremlin_7'), { text: `@@ ${placementText(b)} ${b.sig}` })).toEqual({ ok: true })
  })

  it('rejects a renamed or deleted X account, and an unread post', async () => {
    const w = Wallet.createRandom()
    const b = await begin(w.address, 'x', 'gremlin_7', sign(w))
    const text = `@@ ${placementText(b)} ${b.sig}`
    expect(verifyX(b, whoami('someone'), { text })).toMatchObject({ ok: false, reason: 'the token belongs to another account' })
    expect(verifyX(b, whoami('gremlin_7'), {})).toMatchObject({ ok: false, reason: 'no pinned post was read' })
  })

  it('verifies Reddit from the profile about, and rejects a renamed profile', async () => {
    const w = Wallet.createRandom()
    const b = await begin(w.address, 'reddit', 'snoo', sign(w))
    const body = (name: string, desc: string) => JSON.stringify({ subreddit: { display_name: name, public_description: desc } })
    const rest = (name: string, desc: string) => JSON.stringify({ kind: 't5', data: { display_name: name, public_description: desc } })
    expect(verifyReddit(b, whoami('snoo'), { body: body('snoo', `@@ ${placementText(b)} ${b.sig}\n\nI am a gremlin.`) })).toEqual({ ok: true })
    // `/r/u_<name>/about.json` answers with the profile wrapped in `data`; that is the public placement the tool writes.
    expect(verifyReddit(b, whoami('snoo'), { body: rest('snoo', `@@ ${placementText(b)} ${b.sig}`) })).toEqual({ ok: true })
    // User profiles answer with `u_<name>`; the binding's handle is the bare name.
    expect(verifyReddit(b, whoami('snoo'), { body: rest('u_snoo', `@@ ${placementText(b)} ${b.sig}`) })).toEqual({ ok: true })
    expect(verifyReddit(b, whoami('snoo'), { body: body('other', `@@ ${placementText(b)} ${b.sig}`) })).toMatchObject({ ok: false, reason: 'the token belongs to another account' })
    expect(verifyReddit(b, whoami('snoo'), { body: body('snoo', `@@ ${placementText(b)} ${b.sig}`) || '{}' })).toEqual({ ok: true })
    expect(verifyReddit(b, whoami('snoo'), { body: '{}' })).toMatchObject({ ok: false, reason: 'no such profile (renamed or deleted)' })
  })

  async function mailbox(w: Wallet) {
    const b = await begin(w.address, 'email', '', sign(w))
    return { ...b, handle: emailLocal(b) + '@agentmail.to' }
  }

  it('verifies email only from a signed local part made for this binding', async () => {
    const w = Wallet.createRandom()
    const b = await mailbox(w)
    expect(verifyEmail(b, whoami(b.handle), true)).toEqual({ ok: true })
    expect(verifyEmail(b, whoami(b.handle), false)).toMatchObject({ ok: false, reason: 'the mailbox domain has no MX record' })

    // Reused: the same key with another nonce makes another tag, so it is not this binding.
    expect(verifyEmail(b, whoami((await mailbox(w)).handle), true)).toMatchObject({ ok: false, reason: 'the address carries a different binding' })
    // Forked: another key makes another tag too.
    expect(verifyEmail(b, whoami((await mailbox(Wallet.createRandom())).handle), true)).toMatchObject({ ok: false, reason: 'the address carries a different binding' })
  })

  it('survives a mailbox that lowercases the name or drops the dot', async () => {
    const w = Wallet.createRandom()
    const b = await mailbox(w)
    const local = b.handle.split('@')[0]!
    expect(verifyEmail(b, whoami(local.toLowerCase() + '@agentmail.to'), true)).toEqual({ ok: true })
    expect(verifyEmail(b, whoami(local.replace('.', '') + '@agentmail.to'), true)).toEqual({ ok: true })
  })

  it('keeps an email local part inside the 64-character SMTP limit and the 100-character GitHub limit', async () => {
    const w = Wallet.createRandom()
    const local = emailLocal(await begin(w.address, 'email', '', sign(w)))
    // 8 random, a dot, a 16-digit signature tag, and a 4-character pad.
    expect(local.length).toBe(29)
    expect((local + '@agentmail.to').length).toBeLessThanOrEqual(100)
    expect(maskLocal(local)).toBe(`${local.slice(0, 3)}…${local.slice(-3)}`)
    expect(parseEmailLocal(local + '@agentmail.to')).toMatchObject({ local })
    expect(parseEmailLocal(local + '@agentmail.to')!.tag).toHaveLength(16)
    expect(parseEmailLocal('odd-badger@gremlinz.ai')).toBeNull()
  })

  it('round-trips the base-36 encoding', () => {
    const bytes = crypto.getRandomValues(new Uint8Array(65))
    const text = toDigits(bytes)
    expect(text).toMatch(/^[0-9a-z]+$/)
    expect(Array.from(fromDigits(text, 65))).toEqual(Array.from(bytes))
    // A mailbox that lowercases everything still decodes to the same bytes.
    expect(Array.from(fromDigits(text.toUpperCase(), 65))).toEqual(Array.from(bytes))
  })

  it('dispatches to the right verifier, and NIP-05 needs the gremlin\'s own name', async () => {
    const w = Wallet.createRandom()
    const b = await begin(w.address, 'nip05', 'kiln.gremlinz.ai', sign(w))
    expect(verify({ ...nobody, nip05Name: () => 'kiln' }, b, whoami('kiln.gremlinz.ai'))).toEqual({ ok: true })
    expect(verifyNip05(b, whoami('kiln.gremlinz.ai'), null)).toMatchObject({ ok: false, reason: 'the gremlin.json does not name this gremlin' })
    expect(verify(nobody, b, whoami('kiln.gremlinz.ai'))).toMatchObject({ ok: false })
  })

  it('keeps a stale reason apart from the new verdict', async () => {
    const w = Wallet.createRandom()
    const b: Binding = { ...(await begin(w.address, 'reddit', 'snoo', sign(w))), stale: 'inbox unreachable' }
    expect(b.stale).toBe('inbox unreachable')
    expect(verifyReddit(b, whoami('snoo'), { body: JSON.stringify({ subreddit: { display_name: 'snoo', public_description: `@@ ${placementText(b)} ${b.sig}` } }) })).toEqual({ ok: true })
  })
})
