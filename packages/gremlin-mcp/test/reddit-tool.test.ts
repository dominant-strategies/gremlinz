import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Wallet } from 'ethers'
import { createServer } from '../src/server.js'
import type { SignupFields, SignupScreen } from '../src/social/browser.js'
import type { RedditBrowser } from '../src/social/reddit.js'

const phrase = Wallet.createRandom().mnemonic!.phrase
let home: string
let client: Client
const described: string[] = []

const screen = (over: Partial<SignupScreen>): SignupScreen => ({ step: 'reddit', fields: [], captcha: false, message: '', ...over })

interface FakePage { screen: SignupScreen; signed: boolean }

class FakeReddit implements RedditBrowser<FakePage> {
  constructor(public page: FakePage) {}
  async open(): Promise<FakePage> { return this.page }
  async screen(p: FakePage): Promise<SignupScreen> { return p.screen }
  async snapshot(): Promise<string> { return '/home/signup-captcha.png' }
  async signedIn(p: FakePage): Promise<boolean> { return p.signed }
  async me(): Promise<{ name: string } | undefined> { return { name: 'gremlin_abcdef12' } }
  async cookies(): Promise<string> { return 'reddit_session=test; csrf_token=abc' }
  async userAgent(): Promise<string> { return 'UA' }
  async describe(_p: FakePage, _handle: string, text: string): Promise<boolean> { described.push(text); return true }
  async fill(p: FakePage, values: SignupFields): Promise<SignupScreen> {
    if (values.email) p.screen = screen({ step: 'reddit-code', fields: ['code'], next: 'code' })
    else if (values.code) p.screen = screen({ step: 'reddit-account', fields: ['username', 'password'], next: 'username' })
    else { p.signed = true; p.screen = screen({ fields: [] }) }
    return p.screen
  }
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args })
  return (r.content as { text: string }[]).map((c) => c.text).join('\n')
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'reddit-tool-'))
  process.env.GREMLIN_HOME = home
  writeFileSync(join(home, 'seed'), phrase)
  writeFileSync(join(home, 'social.json'), JSON.stringify({
    v: 1,
    credentials: { email: { provider: 'resend', apiKey: 're_test', domain: 'example.resend.app', inboxId: 'me@example.resend.app' } },
    bindings: [{ channel: 'email', handle: 'me@example.resend.app', nonce: 'n', challenge: 'c', sig: 's', created: '2026-01-01T00:00:00.000Z', address: '0x0000000000000000000000000000000000000000', placement: null, verified: null, stale: null }],
    checkedAt: null,
  }))
  const [a, b] = InMemoryTransport.createLinkedPair()
  await createServer({
    social: {
      reddit: new FakeReddit({ signed: false, screen: screen({ step: 'reddit-email', fields: ['email'], next: 'email' }) }),
      code: async () => '654321',
      sleep: async () => {},
      now: () => 0,
    },
  }).connect(a)
  client = new Client({ name: 'test', version: '0' })
  await client.connect(b)
})

afterAll(async () => {
  await client.close()
})

describe('reddit_signup tool', () => {
  it('creates the account, stores the password and cookies, and writes the proof', async () => {
    const out = await call('reddit_signup')
    expect(out).toContain('Created your Reddit account gremlin_abcdef12')
    expect(out).toContain('The proof is written in your profile description.')
    const f = JSON.parse(readFileSync(join(home, 'social.json'), 'utf8'))
    expect(f.credentials.reddit.username).toBe('gremlin_abcdef12')
    expect(f.credentials.reddit.password.length).toBeGreaterThan(20)
    expect(f.credentials.reddit.email).toMatch(/^reddit[0-9a-f]{6}@example\.resend\.app$/)
    expect(f.credentials.reddit.cookies).toContain('reddit_session=test')
    expect(f.credentials.reddit.userAgent).toBe('UA')
    expect(out).not.toContain(f.credentials.reddit.password)
    expect(f.bindings.some((x: { channel: string }) => x.channel === 'reddit')).toBe(true)
    expect(described.at(-1)).toContain('@gremlinz')
  })
})
