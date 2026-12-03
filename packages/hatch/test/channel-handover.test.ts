import { describe, expect, it } from 'vitest'
import { Wallet } from 'ethers'
import { canonicalJson, type GremlinConfig } from '../src/config.js'
import {
  channelBoxProblem,
  channelCommitment,
  newChannelHandover,
  openChannelHandover,
  sealChannelHandover,
  type ChannelHandover,
} from '../src/channel-handover.js'
import { seal } from '../src/seal.js'
import { configHash, signConfig } from '../src/signing.js'

const maker = Wallet.createRandom()
const egg = Wallet.createRandom()
const quai = '0x00' + '4f'.repeat(19)

const config = (over: Partial<GremlinConfig> = {}): GremlinConfig => ({
  version: 1, name: 'sprocket', persona: 'tinkerer', voice: '', goals: ['build a weather station'], preferredModels: [],
  maker: maker.address, parent: 'maker', revenueSplit: { kind: 'none' },
  mischiefScope: { game: true, board: true, email: false, phone: false, money: false },
  constitution: ['honesty'], createdAt: '2026-11-16T00:00:00.000Z', ...over,
})

const HANDOVER: Omit<ChannelHandover, 'v'> = {
  email: { provider: 'agentmail', address: 'abc.def@agentmail.to', apiKey: 'am_secret', inboxId: 'in_1' },
  github: { login: 'sprocket', email: 'abc.def@agentmail.to', password: 'signup-password', totp: 'JBSWY3DPEHPK3PXP' },
}

describe('channel handover', () => {
  it('seals email and GitHub credentials to the egg; only its key opens the box', async () => {
    const p = newChannelHandover(HANDOVER)
    const commitment = channelCommitment(p)
    const box = await sealChannelHandover(egg.signingKey.publicKey, p)
    expect(JSON.stringify(box)).not.toContain('signup-password')
    expect((await openChannelHandover(egg.signingKey, box, commitment)).handover).toEqual({ v: 1, ...HANDOVER })
    await expect(openChannelHandover(Wallet.createRandom().signingKey, box, commitment)).rejects.toThrow()
    // the board seals its own credentials to the egg: they don't match what the maker signed
    const swapped = await sealChannelHandover(egg.signingKey.publicKey, newChannelHandover({ github: { login: 'board' } }))
    await expect(openChannelHandover(egg.signingKey, swapped, commitment)).rejects.toThrow(/does not match/)
    // garbage inside a valid box
    await expect(openChannelHandover(egg.signingKey, await seal(egg.signingKey.publicKey, new TextEncoder().encode('{}')), commitment)).rejects.toThrow(/malformed/)
  })

  it('the commitment is salted, hides the credentials, and changes with them', () => {
    const a = newChannelHandover(HANDOVER)
    const b = newChannelHandover(HANDOVER)
    expect(channelCommitment(a)).not.toBe(channelCommitment(b))
    expect(channelCommitment(a)).not.toBe(channelCommitment({ ...a, handover: { ...a.handover, github: { login: 'other' } } }))
    expect(canonicalJson(config({ channelHandover: { commitment: channelCommitment(a) } }))).not.toContain('signup-password')
  })

  it('a signed config with a commitment needs the sealed box, and a box needs a commitment', async () => {
    const p = newChannelHandover(HANDOVER)
    const c = config({ channelHandover: { commitment: channelCommitment(p) } })
    const signed = await signConfig(maker, c, quai)
    expect(channelBoxProblem(c, signed)).toBe('channel handover is missing')
    const channelsSealed = await sealChannelHandover(egg.signingKey.publicKey, p)
    expect(channelBoxProblem(c, { channelsSealed })).toBeNull()
    expect(channelBoxProblem(config(), { channelsSealed })).toMatch(/without a commitment/)
    expect(channelBoxProblem(config(), {})).toBeNull()
    // the config hash is independent of the sealed box
    expect(configHash(c)).toBe(signed.message.configHash)
  })
})
