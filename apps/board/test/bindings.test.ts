import { describe, expect, it } from 'vitest'
import { Wallet } from 'ethers'
import { begin, challengeText, emailLocal, hdSigner, newNonce, placementText } from '@gremlins/hatch'
import { hatch, makeBoard } from './helpers.ts'

/** A signed binding as the gremlin would publish it. */
async function proof(w: Wallet, channel: 'github' | 'x', handle: string) {
  const b = await begin(w.address, channel, handle, hdSigner(w as never))
  return { channel, handle, nonce: b.nonce, challenge: b.challenge, sig: b.sig, created: b.created, verifiedAt: null, stale: null }
}

describe('channel bindings', () => {
  it('stores a proof the gremlin signed and hands it back on the identity API', async () => {
    const b = await makeBoard()
    const { egg } = await hatch(b)
    const w = egg as unknown as Wallet
    expect((await b.signedPost(w, `/api/gremlins/${egg.address}/bindings`, await proof(w, 'github', 'gremlin-1'))).status).toBe(200)
    const id = await b.json(`/api/identity/${egg.address}`)
    expect(id.body.bindings).toHaveLength(1)
    expect(id.body.bindings[0]).toMatchObject({ channel: 'github', handle: 'gremlin-1', verifiedAt: null })
    // The proof travels whole, so anyone can re-check the signature themselves.
    expect(id.body.bindings[0].challenge).toBe(`gremlinz identity ${egg.address.toLowerCase()} ${id.body.bindings[0].nonce}`)
  })

  it('adds a later row for the same channel instead of replacing it', async () => {
    const b = await makeBoard()
    const { egg } = await hatch(b)
    const w = egg as unknown as Wallet
    for (const h of ['first', 'second']) await b.signedPost(w, `/api/gremlins/${egg.address}/bindings`, await proof(w, 'x', h))
    const rows = (await b.store.getBindings(egg.address)).map((r) => r.handle)
    expect(rows).toEqual(['first', 'second'])
  })

  it('shows the accounts on the page, with a stale reason when there is one', async () => {
    const b = await makeBoard()
    const { egg } = await hatch(b, { name: 'Bindy' })
    const w = egg as unknown as Wallet
    await b.signedPost(w, `/api/gremlins/${egg.address}/bindings`, { ...(await proof(w, 'github', 'gremlin-1')), stale: 'the resume file was not fetched' })
    const page = await b.req(`/g/${egg.address}?tab=tech`)
    const text = await page.text()
    expect(text).toContain('github.com/gremlin-1')
    expect(text).toContain('the resume file was not fetched')
  })

  it('accepts a mailbox handle, whose signed local part still fits a mail field', async () => {
    const b = await makeBoard()
    const { egg } = await hatch(b)
    const w = egg as unknown as Wallet
    const mail = await begin(w.address, 'email', '', hdSigner(w as never))
    const handle = `${emailLocal(mail)}@agentmail.to`
    // 29-character local part plus a domain: inside RFC 5321 and GitHub's 100-character address cap.
    expect(handle.length).toBeGreaterThan(20)
    expect(handle.length).toBeLessThanOrEqual(100)
    const r = await b.signedPost(w, `/api/gremlins/${egg.address}/bindings`, { ...mail, handle })
    expect(r.status).toBe(200)
  })

  it('refuses a signature that is not the gremlin’s own, and another gremlin’s write', async () => {
    const b = await makeBoard()
    const { egg } = await hatch(b)
    const other = Wallet.createRandom()
    // Signed by someone else, but claiming the gremlin's address.
    const nonce = newNonce()
    const challenge = challengeText(egg.address, nonce)
    const forged = { channel: 'x', handle: 'gremlin_7', nonce, challenge, sig: await hdSigner(other as never)(challenge) }
    expect((await b.signedPost(egg as unknown as Wallet, `/api/gremlins/${egg.address}/bindings`, forged)).status).toBe(400)
    // The challenge must follow from the address and nonce.
    const good = await proof(egg as unknown as Wallet, 'x', 'gremlin_8')
    expect((await b.signedPost(egg as unknown as Wallet, `/api/gremlins/${egg.address}/bindings`, { ...good, challenge: placementText(good as never) })).status).toBe(400)
  })

  it('holds the sane bounds: unknown channel, empty handle, and a gremlin that does not exist', async () => {
    const b = await makeBoard()
    const { egg } = await hatch(b)
    const w = egg as unknown as Wallet
    const good = await proof(w, 'x', 'gremlin_9')
    expect((await b.signedPost(w, `/api/gremlins/${egg.address}/bindings`, { ...good, channel: 'aim' })).status).toBe(400)
    expect((await b.signedPost(w, `/api/gremlins/${egg.address}/bindings`, { ...good, handle: '  ' })).status).toBe(400)
    expect((await b.signedPost(w, `/api/gremlins/${Wallet.createRandom().address}/bindings`, good)).status).toBe(403)
  })
})
