/**
 * Reddit sign-up, driven from the gremlin's own browser.
 *
 * Reddit has no self-service signup API for a new account. `/register/` is three small screens — email, the six-digit
 * code mailed to it, then username and password together — behind an invisible reCAPTCHA. This is the state machine
 * between them, kept injectable so the tests never launch a browser. `browser.ts` is the real adapter.
 *
 * Reddit's form is made of faceplate web components with the input in a shadow root; the browser adapter knows that.
 * The username field is prefilled with a suggestion, so the adapter clears it before typing. Credentials go to
 * social.json only; a tool must never print them.
 */
import { randomBytes } from 'node:crypto'
import type { SignupFields, SignupScreen } from './browser.js'
import { newPassword, type SignupBrowser, type SignupDeps, type SignupOptions, type SignupResult, type SignupStatus } from './signup.js'

/** What the Reddit flow needs beyond the signup screens: the account's real name, its cookie jar, and its profile. */
export interface RedditBrowser<P = unknown> extends SignupBrowser<P> {
  /** The login the session answers for (`/api/me.json`). */
  me(page: P): Promise<{ name: string } | undefined>
  /** The cookie header for `https://www.reddit.com`, stored for the plain-fetch checks that run later. */
  cookies(page: P): Promise<string>
  userAgent(page: P): Promise<string>
  /** Write the profile's public description (`UpdateSubredditSettings`). */
  describe(page: P, handle: string, description: string): Promise<boolean>
}

export interface RedditSignupOptions extends SignupOptions {
  email: string
}

// The form is behind Reddit's JavaScript device check; like GitHub's DataDome, it can take most of a minute to paint.
const SIGNUP = 'https://www.reddit.com/register/'
const DEFAULT_CODE_TIMEOUT_MS = 180_000
const DEFAULT_POLL_MS = 2_000

/** A Reddit login: letters, digits and underscores, 3–20 characters. */
export function newRedditUsername(): string {
  return `gremlin_${randomBytes(4).toString('hex')}`
}

const key = (s: SignupScreen) => `${s.step}|${s.fields.join(',')}|${s.next ?? ''}|${s.captcha}`

export class RedditSignup<P = unknown> {
  private page?: P
  private password: string
  private username: string
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number

  constructor(private readonly deps: SignupDeps<P>, private readonly options: RedditSignupOptions) {
    this.password = options.password ?? newPassword()
    this.username = options.username ?? newRedditUsername()
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.now = deps.now ?? Date.now
  }

  async start(): Promise<SignupResult> {
    if (!this.page) this.page = await this.deps.browser.open(SIGNUP)
    return this.run()
  }

  async resume(): Promise<SignupResult> {
    if (!this.page) return this.start()
    return this.run()
  }

  async close(): Promise<void> {
    this.page = undefined
  }

  /** The live page, for the account and profile steps that run in the same session. */
  get current(): P | undefined {
    return this.page
  }

  get email(): string {
    return this.options.email
  }

  private result(status: SignupStatus, screen: SignupScreen, extra: Partial<SignupResult> = {}): SignupResult {
    return { status, screen, secrets: { password: this.password, username: this.username }, ...extra }
  }

  private async settle(): Promise<SignupScreen> {
    const page = this.page!
    const deadline = this.now() + (this.options.settleMs ?? 60_000)
    const poll = this.options.pollMs ?? DEFAULT_POLL_MS
    let s = await this.deps.browser.screen(page)
    for (let turn = 0; turn < 30; turn++) {
      if (s.fields.length > 0 || s.blocked) return s
      if (s.captcha) return s
      if (this.now() >= deadline) return s
      await this.sleep(poll)
      s = await this.deps.browser.screen(page)
    }
    return s
  }

  private async run(): Promise<SignupResult> {
    const page = this.page!
    const poll = this.options.pollMs ?? DEFAULT_POLL_MS
    let screen = await this.settle()
    let usernameRetries = 0

    for (let turn = 0; turn < 40; turn++) {
      if (screen.blocked) {
        return this.result('blocked', screen, {
          detail: screen.message || 'access temporarily restricted',
          screenshot: await this.deps.browser.snapshot(page, `blocked-${screen.step}`),
        })
      }

      // The session cookie can land while the form is still painted; a visible account form is not finished.
      const signed = await this.deps.browser.signedIn(page)
      if (signed && screen.next !== 'username' && screen.next !== 'password' && screen.next !== 'code' && !screen.fields.includes('email')) {
        return this.result('done', screen)
      }

      if (screen.captcha) {
        const screenshot = await this.deps.browser.snapshot(page, `captcha-${screen.step}`)
        const wait = this.options.captchaWaitMs ?? 0
        if (wait > 0) {
          const until = this.now() + wait
          while (this.now() < until) {
            await this.sleep(poll)
            const next = await this.deps.browser.screen(page)
            if (await this.deps.browser.signedIn(page) && next.next !== 'username' && next.next !== 'password') return this.result('done', next)
            if (!next.captcha) { screen = next; break }
          }
        }
        if (screen.captcha) return this.result('captcha', screen, { screenshot })
      }

      const before = key(screen)
      let next: SignupScreen
      let retry = false
      switch (screen.next) {
        case 'email':
          next = await this.deps.browser.fill(page, { email: this.options.email })
          break
        case 'code': {
          const code = await this.waitForCode()
          if (!code) return this.result('timeout', screen, { detail: 'no verification code arrived in the mailbox', screenshot: await this.deps.browser.snapshot(page, `timeout-${screen.step}`) })
          next = await this.deps.browser.fill(page, { code })
          break
        }
        case 'username':
          // Username and password share the screen; fill both and submit once.
          next = await this.deps.browser.fill(page, { username: this.username, password: this.password })
          if (key(next) === before && next.next === 'username' && /taken|already|not available|invalid/i.test(next.message) && usernameRetries++ < 2) {
            this.username = newRedditUsername()
            retry = true
          }
          break
        case 'password':
          next = await this.deps.browser.fill(page, { password: this.password })
          break
        default:
          return this.result('stuck', screen, { detail: screen.message || 'no field this flow knows how to fill', screenshot: await this.deps.browser.snapshot(page, `stuck-${screen.step}`) })
      }

      if (key(next) === before && !retry) {
        return this.result('stuck', next, { detail: next.message || 'the form did not advance', screenshot: await this.deps.browser.snapshot(page, `stuck-${next.step}`) })
      }
      screen = next
    }

    return this.result('stuck', screen, { detail: 'too many screens; Reddit kept returning to one' })
  }

  private async waitForCode(): Promise<string | undefined> {
    const until = this.now() + (this.options.codeTimeoutMs ?? DEFAULT_CODE_TIMEOUT_MS)
    const poll = this.options.pollMs ?? DEFAULT_POLL_MS
    while (this.now() < until) {
      const code = await this.deps.code().catch(() => undefined)
      if (code) return code
      await this.sleep(poll)
    }
    return undefined
  }
}
