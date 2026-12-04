import { describe, expect, it } from 'vitest'
import type { SignupFields, SignupScreen } from '../src/social/browser.js'
import type { XBrowser } from '../src/social/x.js'
import { newXUsername, XSignup } from '../src/social/x.js'

const screen = (over: Partial<SignupScreen>): SignupScreen => ({ step: 'x', fields: [], captcha: false, message: '', ...over })

interface FakePage { screen: SignupScreen; signed: boolean; fills: SignupFields[]; posts: string[]; pins: string[] }

class FakeX implements XBrowser<FakePage> {
  constructor(public page: FakePage) {}
  async open(): Promise<FakePage> { return this.page }
  async screen(p: FakePage): Promise<SignupScreen> { return p.screen }
  async snapshot(): Promise<string> { return '/home/signup-captcha.png' }
  async signedIn(p: FakePage): Promise<boolean> { return p.signed }
  async me(): Promise<{ name: string } | undefined> { return { name: 'gremlin_abcdef' } }
  async cookies(): Promise<string> { return 'auth_token=test; ct0=csrf; twid=u%3D42' }
  async userAgent(): Promise<string> { return 'UA' }
  async post(_p: FakePage, text: string): Promise<boolean> { this.page.posts.push(text); return true }
  async pin(_p: FakePage, _handle: string, match: string): Promise<boolean> { this.page.pins.push(match); return true }
  async fill(p: FakePage, values: SignupFields): Promise<SignupScreen> {
    p.fills.push(values)
    const step = p.screen.step
    if (values.email) p.screen = screen({ step: 'x-code', fields: ['verification_code'], next: 'code' })
    else if (values.code) p.screen = screen({ step: 'x-dob', fields: ['date_of_birth-month', 'date_of_birth-day', 'date_of_birth-year'], next: 'month' })
    else if (values.month) p.screen = screen({ step: 'x-account', fields: ['name', 'username', 'password'], next: 'name' })
    else if (values.name) p.screen = screen({ step: 'x-preferences', fields: ['preferences'], next: 'proceed' })
    else if (values.proceed === 'continue') p.screen = screen({ step: 'x-interests', fields: ['interests'], next: 'proceed' })
    else if (values.proceed === 'skip') { p.signed = true; p.screen = screen({ step: 'x-home', fields: ['home'] }) }
    else p.screen = screen({ step, fields: p.screen.fields })
    return p.screen
  }
}

const start = () => ({
  signed: false,
  screen: screen({ step: 'x-email', fields: ['username_or_email'], next: 'email' }),
  fills: [] as SignupFields[],
  posts: [] as string[],
  pins: [] as string[],
})

const run = (browser: FakeX, code = async () => '123456') =>
  new XSignup({ browser, code, sleep: async () => {}, now: () => 0 }, { email: 'x@example.test', username: 'gremlin_123456' })

describe('XSignup', () => {
  it('walks email, code, birthday, account, preferences and interests to home', async () => {
    const page = start()
    const out = await run(new FakeX(page)).start()
    expect(out.status).toBe('done')
    expect(page.fills.map((f) => Object.keys(f)[0])).toEqual(['email', 'code', 'month', 'name', 'proceed', 'proceed'])
    expect(page.fills[0]).toEqual({ email: 'x@example.test' })
    expect(page.fills[1]).toEqual({ code: '123456' })
    expect(page.fills[2]).toMatchObject({ month: '1', day: '1', year: '1990' })
    expect(page.fills[3]).toMatchObject({ name: 'Gremlin', username: 'gremlin_123456' })
    expect(page.fills[4]).toEqual({ proceed: 'continue' })
    expect(page.fills[5]).toEqual({ proceed: 'skip' })
    expect(out.secrets.password.length).toBeGreaterThan(20)
  })

  it('retries an address X refused and carries on once it is accepted', async () => {
    const page = start()
    const browser = new FakeX(page)
    const original = browser.fill.bind(browser)
    let attempts = 0
    browser.fill = async (p, values) => {
      if (values.email && attempts++ < 2) {
        p.fills.push(values)
        p.screen = screen({ step: 'x-email', fields: ['username_or_email'], next: 'email', message: 'Sorry, something is not right. Please try using a different method to sign up.' })
        return p.screen
      }
      return original(p, values)
    }
    const out = await run(browser).start()
    expect(out.status).toBe('done')
    expect(page.fills.filter((f) => f.email)).toHaveLength(3)
  })

  it('replaces a taken username and keeps the password', async () => {
    const page = start()
    const browser = new FakeX(page)
    const original = browser.fill.bind(browser)
    let attempts = 0
    browser.fill = async (p, values) => {
      if (values.username && attempts++ === 0) {
        p.fills.push(values)
        p.screen = screen({ step: 'x-account', fields: ['name', 'username', 'password'], next: 'name', message: 'That username is taken' })
        return p.screen
      }
      return original(p, values)
    }
    const out = await run(browser).start()
    expect(out.status).toBe('done')
    const names = page.fills.filter((f) => f.username).map((f) => f.username)
    expect(names).toHaveLength(2)
    expect(names[0]).not.toBe(names[1])
    expect(out.secrets.username).toBe(names[1])
  })

  it('stops on a phone demand instead of pretending the account is made', async () => {
    const page = start()
    const browser = new FakeX(page)
    browser.fill = async (p) => { p.screen = screen({ step: 'x-phone', fields: ['phone'], message: 'Enter your phone number' }); return p.screen }
    const out = await run(browser).start()
    expect(out.status).toBe('phone')
    expect(out.screenshot).toBe('/home/signup-captcha.png')
  })

  it('stops on a face check with a screenshot to hand over', async () => {
    const page = start()
    const browser = new FakeX(page)
    browser.fill = async (p) => { p.screen = screen({ step: 'x-liveness', fields: ['liveness'], message: "Confirm you're a human" }); return p.screen }
    const out = await run(browser).start()
    expect(out.status).toBe('liveness')
    expect(out.screenshot).toBe('/home/signup-captcha.png')
  })

  it('waits out a bare app shell before calling the flow stuck', async () => {
    const page = start()
    const browser = new FakeX(page)
    const originalFill = browser.fill.bind(browser)
    browser.fill = async (p, values) => {
      const out = await originalFill(p, values)
      // After the last picker X shows an empty shell; the timeline mounts a few reads later.
      if (values.proceed === 'skip') p.screen = screen({ step: 'x', fields: [], message: 'To view keyboard shortcuts, press question markView keyboard shortcuts' })
      return out
    }
    let reads = 0
    browser.screen = async (p) => {
      if (p.screen.step === 'x' && ++reads >= 3) p.screen = screen({ step: 'x-home', fields: ['home'] })
      return p.screen
    }
    const out = await run(browser).start()
    expect(out.status).toBe('done')
  })

  it('continues when the liveness check passes', async () => {
    const page = start()
    const browser = new FakeX(page)
    const original = browser.fill.bind(browser)
    let asked = false
    browser.fill = async (p, values) => {
      if (values.email && !asked) { asked = true; p.fills.push(values); p.screen = screen({ step: 'x-liveness', fields: ['liveness'], message: "Confirm you're a human" }); return p.screen }
      return original(p, values)
    }
    browser.liveness = async (p) => { p.screen = screen({ step: 'x-code', fields: ['verification_code'], next: 'code' }); return true }
    const out = await run(browser).start()
    expect(out.status).toBe('done')
  })

  it('tries the liveness check again after X says it failed', async () => {
    const page = start()
    const browser = new FakeX(page)
    const original = browser.fill.bind(browser)
    let asked = false
    browser.fill = async (p, values) => {
      if (values.email && !asked) { asked = true; p.fills.push(values); p.screen = screen({ step: 'x-liveness', fields: ['liveness'], message: "Confirm you're a human" }); return p.screen }
      return original(p, values)
    }
    let attempts = 0
    browser.liveness = async (p) => {
      attempts++
      if (attempts === 1) { p.screen = screen({ step: 'x-liveness', fields: ['liveness'], message: "Confirm you're a human Verification failed We couldn't verify you're human. Try again" }); return true }
      p.screen = screen({ step: 'x-code', fields: ['verification_code'], next: 'code' })
      return true
    }
    const out = await run(browser).start()
    expect(out.status).toBe('done')
    expect(attempts).toBe(2)
  })

  it('reports a network block without waiting for the modal', async () => {
    const page = start()
    page.screen = screen({ fields: [], blocked: true, message: 'Something went wrong. Try reloading.' })
    const out = await run(new FakeX(page)).start()
    expect(out.status).toBe('blocked')
  })

  it('makes handles X accepts', () => {
    expect(newXUsername()).toMatch(/^gremlin_[0-9a-f]{6}$/)
    expect(newXUsername().length).toBeLessThanOrEqual(15)
  })
})
