import { describe, expect, it } from 'vitest'
import type { SignupFields, SignupScreen } from '../src/social/browser.js'
import type { RedditBrowser } from '../src/social/reddit.js'
import { newRedditUsername, RedditSignup } from '../src/social/reddit.js'

const screen = (over: Partial<SignupScreen>): SignupScreen => ({ step: 'reddit', fields: [], captcha: false, message: '', ...over })

interface FakePage { screen: SignupScreen; signed: boolean; fills: SignupFields[] }

class FakeReddit implements RedditBrowser<FakePage> {
  constructor(public page: FakePage) {}
  async open(): Promise<FakePage> { return this.page }
  async screen(p: FakePage): Promise<SignupScreen> { return p.screen }
  async snapshot(): Promise<string> { return '/home/signup-captcha.png' }
  async signedIn(p: FakePage): Promise<boolean> { return p.signed }
  async me(): Promise<{ name: string } | undefined> { return { name: 'gremlin_abcdef12' } }
  async cookies(): Promise<string> { return 'reddit_session=test' }
  async userAgent(): Promise<string> { return 'UA' }
  async describe(): Promise<boolean> { return true }
  async fill(p: FakePage, values: SignupFields): Promise<SignupScreen> {
    p.fills.push(values)
    if (values.email) p.screen = screen({ step: 'reddit-code', fields: ['code'], next: 'code' })
    else if (values.code) p.screen = screen({ step: 'reddit-account', fields: ['username', 'password'], next: 'username' })
    else {
      p.signed = true
      p.screen = screen({ fields: [] })
    }
    return p.screen
  }
}

const run = (browser: FakeReddit, code = async () => '123456') =>
  new RedditSignup({ browser, code, sleep: async () => {}, now: () => 0 }, { email: 'reddit@example.test', username: 'gremlin_12345678' })

describe('RedditSignup', () => {
  it('walks email, code and the combined account screen to the session cookie', async () => {
    const page: FakePage = { signed: false, screen: screen({ step: 'reddit-email', fields: ['email'], next: 'email' }), fills: [] }
    const out = await run(new FakeReddit(page)).start()
    expect(out.status).toBe('done')
    expect(page.fills).toEqual([
      { email: 'reddit@example.test' },
      { code: '123456' },
      { username: 'gremlin_12345678', password: out.secrets.password },
    ])
  })

  it('replaces a taken username and keeps the password', async () => {
    let attempts = 0
    const page: FakePage = { signed: false, screen: screen({ step: 'reddit-email', fields: ['email'], next: 'email' }), fills: [] }
    const browser = new FakeReddit(page)
    const original = browser.fill.bind(browser)
    browser.fill = async (p, values) => {
      if (values.username && attempts++ === 0) {
        p.fills.push(values)
        return screen({ step: 'reddit-account', fields: ['username', 'password'], next: 'username', message: 'that username is taken' })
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

  it('stops on a visible captcha and reports the screenshot', async () => {
    const page: FakePage = { signed: false, screen: screen({ step: 'reddit-email', fields: ['email'], next: 'email' }), fills: [] }
    const browser = new FakeReddit(page)
    browser.fill = async () => screen({ step: 'reddit-email', fields: ['email'], next: 'email', captcha: true, message: 'pick the buses' })
    const out = await run(browser).start()
    expect(out.status).toBe('captcha')
    expect(out.screenshot).toBe('/home/signup-captcha.png')
  })

  it('reports a network block without waiting for a form', async () => {
    const page: FakePage = { signed: false, screen: screen({ fields: [], blocked: true, message: "You've been blocked by network security." }), fills: [] }
    const out = await run(new FakeReddit(page)).start()
    expect(out.status).toBe('blocked')
  })

  it('makes names Reddit accepts', () => {
    expect(newRedditUsername()).toMatch(/^gremlin_[0-9a-f]{8}$/)
  })
})
