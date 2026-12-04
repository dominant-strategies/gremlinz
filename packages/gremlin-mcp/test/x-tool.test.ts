import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Wallet } from 'ethers'
import { createServer } from '../src/server.js'
import type { SignupFields, SignupScreen } from '../src/social/browser.js'
import type { XBrowser } from '../src/social/x.js'

const phrase = Wallet.createRandom().mnemonic!.phrase
let home: string
let client: Client
const posted: string[] = []
const pinned: string[] = []

const screen = (over: Partial<SignupScreen>): SignupScreen => ({ step: 'x', fields: [], captcha: false, message: '', ...over })

interface FakePage { screen: SignupScreen; signed: boolean }

class FakeX implements XBrowser<FakePage> {
  constructor(public page: FakePage) {}
  async open(): Promise<FakePage> { return this.page }
  async screen(p: FakePage): Promise<SignupScreen> { return p.screen }
  async snapshot(): Promise<string> { return '/home/signup-captcha.png' }
  async signedIn(p: FakePage): Promise<boolean> { return p.signed }
  async me(): Promise<{ name: string } | undefined> { return { name: 'gremlin_abcdef' } }
  async cookies(): Promise<string> { return 'auth_token=test; ct0=csrf; twid=u%3D42' }
  async userAgent(): Promise<string> { return 'UA' }
  async post(_p: FakePage, text: string): Promise<boolean> { posted.push(text); return true }
  async pin(_p: FakePage, _handle: string, match: string): Promise<boolean> { pinned.push(match); return true }
  async fill(p: FakePage, values: SignupFields): Promise<SignupScreen> {
    if (values.email) p.screen = screen({ step: 'x-code', fields: ['verification_code'], next: 'code' })
    else if (values.code) p.screen = screen({ step: 'x-dob', fields: ['date_of_birth-month', 'date_of_birth-day', 'date_of_birth-year'], next: 'month' })
    else if (values.month) p.screen = screen({ step: 'x-account', fields: ['name', 'username', 'password'], next: 'name' })
    else if (values.name) p.screen = screen({ step: 'x-preferences', fields: ['preferences'], next: 'proceed' })
    else if (values.proceed === 'continue') p.screen = screen({ step: 'x-interests', fields: ['interests'], next: 'proceed' })
    else { p.signed = true; p.screen = screen({ step: 'x-home', fields: ['home'] }) }
    return p.screen
  }
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args })
  return (r.content as { text: string }[]).map((c) => c.text).join('\n')
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'x-tool-'))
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
      x: new FakeX({ signed: false, screen: screen({ step: 'x-email', fields: ['username_or_email'], next: 'email' }) }),
      atomic: async () => ({ inboxId: 'gremlintest', apiKey: 'key-atomic', session: 'session', authUrl: 'https://auth.test', apiUrl: 'https://api.test' }),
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

describe('x_signup tool', () => {
  it('creates the account, stores the password and cookies, and posts and pins the proof', async () => {
    const out = await call('x_signup', { mailbox: 'atomic' })
    expect(out).toContain('Created your X account gremlin_abcdef')
    expect(out).toContain('The proof is posted and pinned on your profile.')
    const f = JSON.parse(readFileSync(join(home, 'social.json'), 'utf8'))
    expect(f.credentials.x.username).toBe('gremlin_abcdef')
    expect(f.credentials.x.password.length).toBeGreaterThan(20)
    expect(f.credentials.x.email).toBe('gremlintest@atomicmail.ai')
    expect(f.credentials.x.codeKey).toBe('key-atomic')
    expect(f.credentials.x.cookies).toContain('auth_token=test')
    expect(f.credentials.x.userAgent).toBe('UA')
    expect(out).not.toContain(f.credentials.x.password)
    expect(f.bindings.some((x: { channel: string }) => x.channel === 'x')).toBe(true)
    expect(posted.at(-1)).toContain('@@')
    expect(posted.at(-1)).toContain('gremlinz identity')
    expect(pinned.at(-1)).toContain('@@')
  })
})
