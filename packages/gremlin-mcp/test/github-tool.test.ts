import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Wallet } from 'ethers'
import { createServer } from '../src/server.js'
import type { SignupBrowser } from '../src/social/signup.js'
import type { SignupFields, SignupScreen } from '../src/social/browser.js'

const phrase = Wallet.createRandom().mnemonic!.phrase
let home: string
let client: Client

const screen = (over: Partial<SignupScreen>): SignupScreen => ({ step: 'step', fields: [], captcha: false, message: '', ...over })

interface FakePage { screen: SignupScreen; signed: boolean }

class FakeBrowser implements SignupBrowser<FakePage> {
  fills: SignupFields[] = []
  mode: 'flow' | 'captcha' = 'flow'
  constructor(public page: FakePage) {}
  async open(): Promise<FakePage> { return this.page }
  async screen(p: FakePage): Promise<SignupScreen> { return p.screen }
  async signedIn(p: FakePage): Promise<boolean> { return p.signed }
  async snapshot(): Promise<string> { return '/home/signup-captcha.png' }
  async fill(p: FakePage, values: SignupFields): Promise<SignupScreen> {
    this.fills.push(values)
    if (values.email) p.screen = screen({ step: 'verification', fields: ['email'], next: 'code' })
    else if (values.code) p.screen = screen({ step: 'signup-form', fields: ['user[password]'], next: 'password' })
    else if (values.password) p.screen = screen({ step: 'signup-username', fields: ['user[login]'], next: 'username' })
    else { p.signed = true; p.screen = screen({ step: 'dashboard', fields: [] }) }
    return p.screen
  }
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args })
  return (r.content as { text: string }[]).map((c) => c.text).join('\n')
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'github-tool-'))
  process.env.GREMLIN_HOME = home
  writeFileSync(join(home, 'seed'), phrase)
  // The mailbox already exists (inbox_create ran earlier in a real gremlin's life).
  writeFileSync(join(home, 'social.json'), JSON.stringify({
    v: 1,
    credentials: { email: { apiKey: 'am_test', inboxId: 'me@agentmail.to' } },
    bindings: [],
    checkedAt: null,
  }))
  const [a, b] = InMemoryTransport.createLinkedPair()
  await createServer({
    social: {
      browser: new FakeBrowser({ signed: false, screen: screen({ step: 'signup-form', fields: ['user[email]'], next: 'email' }) }),
      code: async () => '12345678',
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

describe('github_signup tool', () => {
  it('creates the account, stores the password without printing it, and starts a binding', async () => {
    const out = await call('github_signup')
    expect(out).toMatch(/Created your GitHub account gremlin-[0-9a-f]{6}/)
    expect(out).toContain('resume')
    const f = JSON.parse(readFileSync(join(home, 'social.json'), 'utf8'))
    expect(f.credentials.github.login).toMatch(/^gremlin-[0-9a-f]{6}$/)
    expect(f.credentials.github.password.length).toBeGreaterThan(20)
    expect(out).not.toContain(f.credentials.github.password)
    expect(f.bindings.some((x: { channel: string }) => x.channel === 'github')).toBe(true)
  })
})
