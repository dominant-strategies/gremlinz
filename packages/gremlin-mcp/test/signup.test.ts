import { describe, expect, it, vi } from 'vitest'
import { GithubSignup, newPassword, newUsername, type SignupBrowser } from '../src/social/signup.js'
import type { SignupFields, SignupScreen } from '../src/social/browser.js'
import { base32Decode, totp } from '../src/social/totp.js'
import { recoveryCodes, totpSecret } from '../src/social/github-adopt.js'
import { verificationCode } from '../src/social/mail.js'

interface FakePage {
  screen: SignupScreen
  signed: boolean
}

const screen = (over: Partial<SignupScreen>): SignupScreen => ({ step: 'step', fields: [], captcha: false, message: '', ...over })

/** A browser that walks a scripted list of screens, one per filled value. */
class FakeBrowser implements SignupBrowser<FakePage> {
  fills: SignupFields[] = []
  snaps: string[] = []
  constructor(private readonly script: (page: FakePage, values: SignupFields) => SignupScreen, public page: FakePage) {}
  async open(): Promise<FakePage> { return this.page }
  async screen(p: FakePage): Promise<SignupScreen> { return p.screen }
  async signedIn(p: FakePage): Promise<boolean> { return p.signed }
  async snapshot(_p: FakePage, name: string): Promise<string> { this.snaps.push(name); return `/home/signup-${name}.png` }
  async fill(p: FakePage, values: SignupFields): Promise<SignupScreen> {
    this.fills.push(values)
    p.screen = this.script(p, values)
    return p.screen
  }
}

const flow = (p: FakePage, v: SignupFields): SignupScreen => {
  if (v.email) return screen({ step: 'verification', fields: ['email'], next: 'code' })
  if (v.code) return screen({ step: 'signup-form', fields: ['user[password]'], next: 'password' })
  if (v.password) return screen({ step: 'signup-username', fields: ['user[login]'], next: 'username' })
  if (v.username) { p.signed = true; return screen({ step: 'dashboard', fields: [] }) }
  return p.screen
}

const start = (b: FakeBrowser, code = async () => '12345678' as string | undefined) =>
  new GithubSignup({ browser: b, code, sleep: async () => {}, now: () => 0 }, { email: 'abc@agentmail.to' })

describe('GitHub signup state machine', () => {
  it('fills email, the mailed code, a generated password and a username in order', async () => {
    const b = new FakeBrowser(flow, { signed: false, screen: screen({ step: 'signup-form', fields: ['user[email]'], next: 'email' }) })
    const out = await start(b).start()
    expect(out.status).toBe('done')
    expect(b.fills.map((f) => Object.keys(f)[0])).toEqual(['email', 'code', 'password', 'username'])
    expect(b.fills[0]!.email).toBe('abc@agentmail.to')
    expect(b.fills[1]!.code).toBe('12345678')
    expect(out.secrets.password).toMatch(/^[A-Za-z0-9_!-]{20,}$/)
    expect(out.secrets.username).toMatch(/^gremlin-[0-9a-f]{6}$/)
    expect(b.fills[2]!.password).toBe(out.secrets.password)
    expect(b.fills[3]!.username).toBe(out.secrets.username)
  })

  it('stops on a captcha with a screenshot, then resumes once it is gone', async () => {
    const b = new FakeBrowser(flow, { signed: false, screen: screen({ step: 'signup-tos-step', captcha: true, message: 'Confirm you are human' }) })
    const s = start(b)
    const first = await s.start()
    expect(first.status).toBe('captcha')
    expect(first.screenshot).toMatch(/signup-captcha-signup-tos-step\.png$/)
    expect(b.fills).toHaveLength(0)

    b.page.screen = screen({ step: 'signup-form', fields: ['user[email]'], next: 'email' })
    const after = await s.resume()
    expect(after.status).toBe('done')
  })

  it('fills the newer single-page form (email, password and username together) in one pass', async () => {
    const b = new FakeBrowser((p, v) => {
      if (v.email && v.password && v.username) return screen({ step: 'verification', fields: ['email'], next: 'code' })
      if (v.code) { p.signed = true; return screen({ step: 'dashboard', fields: [] }) }
      return p.screen
    }, { signed: false, screen: screen({ step: 'signup-username', fields: ['user[email]', 'user[password]', 'user[login]'], next: 'email' }) })
    const out = await start(b).start()
    expect(out.status).toBe('done')
    expect(b.fills).toHaveLength(2)
    expect(b.fills[0]).toMatchObject({ email: 'abc@agentmail.to', password: out.secrets.password, username: out.secrets.username })
    expect(b.fills[1]).toEqual({ code: '12345678' })
  })

  it('stops at once when DataDome blocks the network, without filling anything', async () => {
    const b = new FakeBrowser(flow, {
      signed: false,
      screen: screen({ step: 'datadome', captcha: true, blocked: true, message: 'Access is temporarily restricted: unusual activity from your device or network' }),
    })
    const out = await start(b).start()
    expect(out.status).toBe('blocked')
    expect(out.screen.message).toMatch(/temporarily restricted/)
    expect(out.screenshot).toMatch(/signup-blocked-datadome\.png$/)
    expect(b.fills).toHaveLength(0)
  })

  it('reports a rate limit as blocked, not as a form to retry', async () => {
    const b = new FakeBrowser(flow, { signed: false, screen: screen({ step: 'rate-limit', blocked: true, message: 'Too many requests' }) })
    const out = await start(b).start()
    expect(out.status).toBe('blocked')
    expect(out.screen.step).toBe('rate-limit')
    expect(b.fills).toHaveLength(0)
  })

  it('times out when the mailbox never gets a code', async () => {
    let now = 0
    const b = new FakeBrowser(flow, { signed: false, screen: screen({ step: 'verification', fields: ['email'], next: 'code' }) })
    const s = new GithubSignup({ browser: b, code: async () => undefined, sleep: async (ms) => { now += ms }, now: () => now }, { email: 'abc@agentmail.to' })
    const out = await s.start()
    expect(out.status).toBe('timeout')
    expect(out.detail).toMatch(/no verification code/)
  })

  it('tries a new username when GitHub says the first is taken', async () => {
    let tries = 0
    const b = new FakeBrowser((p, v) => {
      if (v.email) return screen({ step: 'verification', fields: ['email'], next: 'code' })
      if (v.code) return screen({ step: 'signup-form', fields: ['user[password]'], next: 'password' })
      if (v.password) return screen({ step: 'signup-username', fields: ['user[login]'], next: 'username' })
      if (v.username && tries++ === 0) return screen({ step: 'signup-username', fields: ['user[login]'], next: 'username', message: 'Username is already taken' })
      p.signed = true
      return screen({ step: 'dashboard', fields: [] })
    }, { signed: false, screen: screen({ step: 'signup-form', fields: ['user[email]'], next: 'email' }) })
    const out = await start(b).start()
    expect(out.status).toBe('done')
    const names = b.fills.filter((f) => f.username).map((f) => f.username!)
    expect(names).toHaveLength(2)
    expect(names[0]).not.toBe(names[1])
  })

  it('signs in on the login page GitHub shows after the account is created', async () => {
    const b = new FakeBrowser((p, v) => {
      if (v.email) return screen({ step: 'verification', fields: ['email'], next: 'code' })
      if (v.code) return screen({ step: 'signin', fields: ['login', 'password'], next: 'username', message: 'Your account was created successfully! Please sign in to continue.' })
      if (v.username && v.password) { p.signed = true; return screen({ step: 'dashboard', fields: [] }) }
      return p.screen
    }, { signed: false, screen: screen({ step: 'signup-form', fields: ['user[email]'], next: 'email' }) })
    const out = await start(b).start()
    expect(out.status).toBe('done')
    expect(b.fills.at(-1)).toEqual({ username: out.secrets.username, password: out.secrets.password })
  })
})

describe('generated credentials', () => {
  it('makes a long password with several character classes and a short public login', () => {
    const p = newPassword()
    expect(p.length).toBeGreaterThanOrEqual(20)
    expect(p).toMatch(/[A-Z]/)
    expect(p).toMatch(/[a-z]/)
    expect(p).toMatch(/[0-9]/)
    // Resend's form asks for letters, numbers and symbols, so a symbol is always present.
    expect(p).toMatch(/[^A-Za-z0-9]/)
    expect(newUsername()).toMatch(/^gremlin-[0-9a-f]{6}$/)
  })
})

describe('TOTP', () => {
  const secret = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' // RFC 6238 SHA-1 seed "12345678901234567890"
  it('matches the RFC 6238 vectors', () => {
    expect(totp(secret, 59_000, 30, 8)).toBe('94287082')
    expect(totp(secret, 1_111_111_109_000, 30, 8)).toBe('07081804')
    expect(base32Decode(secret).toString()).toBe('12345678901234567890')
  })
})

describe('reading GitHub pages', () => {
  it('finds the TOTP secret in either the attribute or the visible text', () => {
    expect(totpSecret('<div data-secret="JBSW Y3DP EHPK 3PXP"></div>', '')).toBe('JBSWY3DPEHPK3PXP')
    expect(totpSecret('<code>JBSW Y3DP EHPK 3PXP</code>', '')).toBe('JBSWY3DPEHPK3PXP')
    expect(totpSecret('<div data-target="two-factor-setup-verification.mashedSecret">3TJFW5R3Z5G445P5</div>', '')).toBe('3TJFW5R3Z5G445P5')
    expect(totpSecret('', 'Enter this key: JBSW Y3DP EHPK 3PXP')).toBe('JBSWY3DPEHPK3PXP')
    expect(totpSecret('', 'Your two-factor secret 3TJFW5R3Z5G445P5')).toBe('3TJFW5R3Z5G445P5')
  })

  it('reads recovery codes and the mail verification code', () => {
    expect(recoveryCodes('abcde-12345 f0f0f0f0f0f0f0f0')).toEqual(['abcde-12345', 'f0f0f0f0f0f0f0f0'])
    expect(recoveryCodes('<ul><li class="two-factor-recovery-code">b2ca3-81c53</li></ul>')).toEqual(['b2ca3-81c53'])
    expect(verificationCode({ subject: 'Verify', text: 'Your GitHub code is 12345678' })).toBe('12345678')
    expect(verificationCode({ subject: 'Verify', text: 'code 123456' })).toBe('123456')
    expect(verificationCode({ subject: 'nothing' })).toBeUndefined()
    // Some providers send only an HTML part; the code still has to be found there.
    expect(verificationCode({ subject: 'Verify', html: '<p>Your code is <b>87654321</b></p>' })).toBe('87654321')
  })
})
