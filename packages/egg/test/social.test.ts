import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { recoverAddress, sha256, toUtf8Bytes } from 'ethers'
import { generatePhrase, keysFromPhrase } from '../src/keys.js'
import { emailStep } from '../src/social.js'

const home = () => mkdtempSync(join(tmpdir(), 'email-step-'))
const keys = () => keysFromPhrase(generatePhrase())

describe('hatch-time email', () => {
  it('records a signed local part once, mode 0600, and not again', async () => {
    const dir = home()
    const path = join(dir, 'social.json')
    const k = keys()
    const local = await emailStep(path, k, () => new Date('2026-11-24T00:00:00Z'))
    expect(local).toMatch(/^[0-9a-z]{8}\.[0-9a-z]{106}[0-9a-z]{4}[0-9a-z]{106}[0-9a-z]{4}$/)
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
