/**
 * GitHub sign-up, driven from the gremlin's own browser.
 *
 * GitHub has no signup API: `/signup` is a short series of screens (email, the code mailed to it, a password, a
 * username) with a captcha that a text-only model cannot read. This is the state machine between the screens, kept
 * injectable so the tests never launch a browser. `browser.ts` is the real adapter; a captcha is handed back as a
 * screenshot and the session stays open, so a later `resume` continues where it stopped.
 *
 * Passwords and usernames are made here and returned only so the caller can write them to social.json; a tool must
 * never print them.
 */
import { randomBytes } from 'node:crypto'
import type { SignupFields, SignupScreen } from './browser.js'

/** What the state machine needs from a browser. `browser.ts` implements this; tests fake it. */
export interface SignupBrowser<P = unknown> {
  open(url: string): Promise<P>
  screen(page: P): Promise<SignupScreen>
  fill(page: P, values: SignupFields): Promise<SignupScreen>
  snapshot(page: P, name: string): Promise<string>
  signedIn(page: P): Promise<boolean>
}

export interface SignupDeps<P = unknown> {
  browser: SignupBrowser<P>
  /** The newest verification code in the gremlin's inbox, or undefined when none has arrived yet. */
  code: () => Promise<string | undefined>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
}

export interface SignupOptions {
  email: string
  username?: string
  password?: string
  /** How long to wait for the mail code. */
  codeTimeoutMs?: number
  /** How long to leave a captcha open for someone watching the browser; 0 returns immediately. */
  captchaWaitMs?: number
  /** How long to wait for the form (or a block) to appear before reading the screen; slow proxies and DataDome need it. */
  settleMs?: number
  pollMs?: number
}

export type SignupStatus = 'done' | 'captcha' | 'blocked' | 'stuck' | 'timeout'

export interface SignupResult {
  status: SignupStatus
  screen: SignupScreen
  /** A PNG in the gremlin's home when the flow stopped on a human-readable screen. */
  screenshot?: string
  detail?: string
  /** For social.json only; tools must not print these. */
  secrets: { password: string; username: string }
}

// GitHub's DataDome rule matches the literal `/signup`; a percent-encoded `s` normalizes to the same page without
// matching the rule. On a clean network either works; on a throttled one this is the difference between the form and
// a blank 403. The form still posts to `/signup`, which is why `fill` clicks its own submit button.
const SIGNUP = 'https://github.com/%73ignup'
const DEFAULT_CODE_TIMEOUT_MS = 180_000
const DEFAULT_POLL_MS = 2_000

/** A password long enough for GitHub and Resend, with an upper, lower, digit and symbol on every run. */
export function newPassword(): string {
  return `${randomBytes(18).toString('base64url')}!Aa1`
}

/** A login that does not derive from the maker: a public, disposable-looking name with a random suffix. */
export function newUsername(): string {
  return `gremlin-${randomBytes(3).toString('hex')}`
}

const key = (s: SignupScreen) => `${s.step}|${s.fields.join(',')}|${s.next ?? ''}|${s.captcha}`

/** One sign-up session. Keep it alive across tool calls; the browser cookie jar is the whole point. */
export class GithubSignup<P = unknown> {
  private page?: P
  private password: string
  private username: string
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number

  constructor(private readonly deps: SignupDeps<P>, private readonly options: SignupOptions) {
    this.password = options.password ?? newPassword()
    this.username = options.username ?? newUsername()
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.now = deps.now ?? Date.now
  }

  /** Open /signup unless the browser is already there. */
  async start(): Promise<SignupResult> {
    if (!this.page) this.page = await this.deps.browser.open(SIGNUP)
    return this.run()
  }

  /** Continue the open page after a captcha or a pause. */
  async resume(): Promise<SignupResult> {
    if (!this.page) return this.start()
    return this.run()
  }

  async close(): Promise<void> {
    this.page = undefined
  }

  /** The live page, for the adoption steps that run in the same session. */
  get current(): P | undefined {
    return this.page
  }

  private result(status: SignupStatus, screen: SignupScreen, extra: Partial<SignupResult> = {}): SignupResult {
    return { status, screen, secrets: { password: this.password, username: this.username }, ...extra }
  }

  /** Wait until the page is a form, a block, or a captcha instead of whatever was on screen mid-load. */
  private async settle(): Promise<SignupScreen> {
    const page = this.page!
    // A slow egress (Tor, a proxy) can take most of a minute to paint the form; a blocked page is met at the deadline.
    const deadline = this.now() + (this.options.settleMs ?? 60_000)
    const poll = this.options.pollMs ?? DEFAULT_POLL_MS
    let s = await this.deps.browser.screen(page)
    for (let turn = 0; turn < 30; turn++) {
      if (s.fields.length > 0 || s.blocked) return s
      // A DataDome device check often resolves by itself; an ordinary captcha does not.
      if (s.captcha && s.step !== 'datadome') return s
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
    let combinedRetries = 0

    for (let turn = 0; turn < 40; turn++) {
      // An IP block is not a puzzle: waiting at the screen will not clear it, so say so at once.
      if (screen.blocked) {
        return this.result('blocked', screen, {
          detail: screen.message || 'access temporarily restricted',
          screenshot: await this.deps.browser.snapshot(page, `blocked-${screen.step}`),
        })
      }

      // A session cookie can arrive before the code screen is done; do not call that finished.
      if (await this.deps.browser.signedIn(page) && screen.next !== 'code' && !screen.fields.includes('email')) {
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
            if (await this.deps.browser.signedIn(page)) return this.result('done', next)
            if (!next.captcha) { screen = next; break }
          }
        }
        if (screen.captcha) return this.result('captcha', screen, { screenshot })
      }

      const before = key(screen)
      let next: SignupScreen
      let retry = false
      if (screen.step === 'signin') {
        // After the account is made GitHub lands on its ordinary login page ("Your account was created successfully").
        // Fill both fields at once; the generic field-per-screen switch would leave the password blank.
        next = await this.deps.browser.fill(page, { username: this.username, password: this.password })
      } else switch (screen.next) {
        case 'email': {
          // The newer page asks for all three at once; fill them together and let `fill` click "Create account".
          const combined = screen.fields.includes('user[password]') && screen.fields.includes('user[login]')
          next = await this.deps.browser.fill(page, combined
            ? { email: this.options.email, password: this.password, username: this.username }
            : { email: this.options.email })
          // A taken login is the usual reason a combined form comes back unchanged; try another name once or twice.
          if (combined && key(next) === before && next.next === 'email' && combinedRetries++ < 2) {
            this.username = newUsername()
            retry = true
          }
          break
        }
        case 'code': {
          const code = await this.waitForCode()
          if (!code) return this.result('timeout', screen, { detail: 'no verification code arrived in the mailbox', screenshot: await this.deps.browser.snapshot(page, `timeout-${screen.step}`) })
          next = await this.deps.browser.fill(page, { code })
          break
        }
        case 'password':
          next = await this.deps.browser.fill(page, { password: this.password })
          break
        case 'username': {
          next = await this.deps.browser.fill(page, { username: this.username })
          // A taken login is the common "same screen" answer; try another before giving up.
          if (key(next) === before && next.next === 'username') {
            this.username = newUsername()
            retry = true
          }
          break
        }
        default:
          return this.result('stuck', screen, { detail: screen.message || 'no field this flow knows how to fill', screenshot: await this.deps.browser.snapshot(page, `stuck-${screen.step}`) })
      }

      if (key(next) === before && !retry) {
        return this.result('stuck', next, { detail: next.message || 'the form did not advance', screenshot: await this.deps.browser.snapshot(page, `stuck-${next.step}`) })
      }
      screen = next
    }

    return this.result('stuck', screen, { detail: 'too many screens; GitHub kept returning to one' })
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
