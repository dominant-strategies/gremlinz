import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { recoverAddress, sha256, toUtf8Bytes } from 'ethers'
import { newChannelHandover } from '@gremlins/hatch'
import { generatePhrase, keysFromPhrase } from '../src/keys.js'
import { emailStep, channelStep } from '../src/social.js'

const home = () => mkdtempSync(join(tmpdir(), 'email-step-'))
const keys = () => keysFromPhrase(generatePhrase())

describe('hatch-time email', () => {
  it('records a signed local part once, mode 0600, and not again', async () => {
    const dir = home()
    const path = join(dir, 'social.json')
    const k = keys()
    const local = await emailStep(path, k, () => new Date('2026-11-24T00:00:00Z'))
    expect(local).toMatch(/^[0-9a-z]{8}\.[0-9a-z]{51}[0-9a-z]{4}$/)
    expect(statSync(path).mode & 0o777).toBe(0o600)

    const f = JSON.parse(readFileSync(path, 'utf8'))
    expect(f.bindings).toHaveLength(1)
    const b = f.bindings[0]
    expect(b.channel).toBe('email')
    // The name really is the gremlin's own signature over its own address.
    expect(b.address).toBe(k.evm.address.toLowerCase())
    expect(recoverAddress(sha256(toUtf8Bytes(b.challenge)), b.sig)).toBe(k.evm.address)
    expect(b.verified).toBeNull()

    expect(await emailStep(path, k)).toBeNull()
    expect(JSON.parse(readFileSync(path, 'utf8')).bindings).toHaveLength(1)
  })

  it('keeps whatever is already in the file', async () => {
    const path = join(home(), 'social.json')
    writeFileSync(path, JSON.stringify({ v: 1, credentials: { github: { token: 't' } }, bindings: [], checkedAt: null }))
    await emailStep(path, keys())
    expect(JSON.parse(readFileSync(path, 'utf8')).credentials.github.token).toBe('t')
  })
})

describe('hatch-time channel handover', () => {
  it('writes the handed-over accounts 0600 and attaches the domain to the pending mailbox', async () => {
    const path = join(home(), 'social.json')
    const k = keys()
    const local = (await emailStep(path, k))!
    const p = newChannelHandover({
      email: { provider: 'agentmail', address: `${local}@agentmail.to`, apiKey: 'am_x', inboxId: 'in_1' },
      github: { login: 'sprocket', email: `${local}@agentmail.to`, password: 'pw', totp: 'JBSWY3DPEHPK3PXP' },
    })
    channelStep(path, p.handover)

    const f = JSON.parse(readFileSync(path, 'utf8'))
    expect(f.credentials.email).toMatchObject({ provider: 'agentmail', address: `${local}@agentmail.to`, apiKey: 'am_x', inboxId: 'in_1' })
    expect(f.credentials.github).toMatchObject({ login: 'sprocket', password: 'pw', totp: 'JBSWY3DPEHPK3PXP' })
    // The name-as-proof binding now carries the real address, and the credentials are private to the gremlin.
    expect(f.bindings.find((b: { channel: string }) => b.channel === 'email').handle).toBe(`${local}@agentmail.to`)
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })
})
