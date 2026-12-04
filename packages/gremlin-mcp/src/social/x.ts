/**
 * X sign-up, driven from the gremlin's own browser.
 *
 * X has no signup API for a new account. `x.com/i/flow/signup` is a modal with a handful of screens — an address, the
 * six-digit code mailed to it, a birthday, a name/username/password, privacy preferences, then an interests picker —
 * and the order is not fixed: some addresses are asked for a phone first, and some sessions are sent to a face
 * liveness check. This is the state machine between the screens, kept injectable so the tests never launch a browser.
 * `browser.ts` is the real adapter (Camoufox; x.com refuses headless Chromium).
 *
 * Credentials go to social.json only; a tool must never print them. The password is made here, the username likewise.
 */
import { randomBytes } from 'node:crypto'
import type { SignupFields, SignupScreen } from './browser.js'
import { newPassword, type SignupBrowser, type SignupDeps, type SignupOptions, type SignupResult, type SignupStatus } from './signup.js'

/** What the X flow needs beyond the signup screens: the account's login, its cookie jar, and the timeline. */
export interface XBrowser<P = unknown> extends SignupBrowser<P> {
  /** Close a page replaced by a fresh one. */
  closePage?(page: P): Promise<void>
  /** Start X's liveness check (hand motion first, then face); false when neither control is on the screen. */
  liveness?(page: P): Promise<boolean>
  /** The login the web session answers for (the profile link on the home timeline). */
  me(page: P): Promise<{ name: string } | undefined>
  /** The cookies the session set, as a header a plain fetch can send. */
  cookies(page: P): Promise<string>
  /** The browser's user agent, which X ties to the session. */
  userAgent(page: P): Promise<string>
  /** Post the binding proof; false when the composer did not take it. */
  post(page: P, text: string): Promise<boolean>
  /** Pin the post carrying `match`; false when the menu or the post did not appear. */
  pin(page: P, handle: string, match: string): Promise<boolean>
}

export interface XOptions extends SignupOptions {
  /** The public display name; the login stays separate. */
  name?: string
  /** The birthday X's pickers are given. A stable adult date is enough; X only gates minors. */
  birthday?: { month: string; day: string; year: string }
}

/** X's handles allow 15 characters, so the shared `gremlin_` prefix leaves six hex digits. */
export function newXUsername(): string {
  return `gremlin_${randomBytes(3).toString('hex')}`
}

export type XSignupStatus = SignupStatus | 'liveness' | 'phone'

export interface XSignupResult extends Omit<SignupResult, 'status'> {
  status: XSignupStatus
}

const SIGNUP = 'https://x.com/i/flow/signup'
const DEFAULT_CODE_TIMEOUT_MS = 240_000
const DEFAULT_POLL_MS = 2_000

const key = (s: SignupScreen) => `${s.step}|${s.fields.join(',')}|${s.next ?? ''}|${s.captcha}`

/** Whether a screen says the username was refused rather than the form merely not advancing. */
const taken = (s: SignupScreen) => /taken|already|not available|in use/i.test(s.message)

export class XSignup<P = unknown> {
  private page?: P
  private password: string
  private username: string
  private readonly name: string
  private readonly birthday: { month: string; day: string; year: string }
  private readonly sleep: (ms: number) => Promise<void>
  private readonly now: () => number

  constructor(private readonly deps: SignupDeps<P>, private readonly options: XOptions) {
    this.password = options.password ?? newPassword()
    this.username = options.username ?? newXUsername()
    this.name = options.name ?? 'Gremlin'
    this.birthday = options.birthday ?? { month: '1', day: '1', year: '1990' }
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)))
    this.now = deps.now ?? Date.now
  }

  async start(): Promise<XSignupResult> {
    if (!this.page) this.page = await this.deps.browser.open(SIGNUP)
    return this.run()
  }

  async resume(): Promise<XSignupResult> {
    if (!this.page) return this.start()
    return this.run()
  }

  async close(): Promise<void> {
    this.page = undefined
  }

  /** The live page, for the proof post that follows the account. */
  get current(): P | undefined {
    return this.page
  }

  private result(status: XSignupStatus, screen: SignupScreen, extra: Partial<XSignupResult> = {}): XSignupResult {
    return { status, screen, secrets: { password: this.password, username: this.username }, ...extra }
  }

  /** Wait until the modal paints a known screen rather than the landing page underneath it. */
  private async settle(): Promise<SignupScreen> {
    const page = this.page!
    const deadline = this.now() + (this.options.settleMs ?? 60_000)
    const poll = this.options.pollMs ?? DEFAULT_POLL_MS
    let s = await this.deps.browser.screen(page)
    for (let turn = 0; turn < 30; turn++) {
      if (s.step !== 'x' || s.blocked) return s
      if (this.now() >= deadline) return s
      await this.sleep(poll)
      s = await this.deps.browser.screen(page)
    }
    return s
  }

  private async run(): Promise<XSignupResult> {
    let page = this.page!
    const poll = this.options.pollMs ?? DEFAULT_POLL_MS
    let screen = await this.settle()
    let usernameRetries = 0
    let livenessTried = false

    for (let turn = 0; turn < 50; turn++) {
      if (screen.blocked) {
        return this.result('blocked', screen, {
          detail: screen.message || 'access temporarily restricted',
          screenshot: await this.deps.browser.snapshot(page, `blocked-${screen.step}`),
        })
      }
      if (screen.step === 'x-home') return this.result('done', screen)
      if (screen.step === 'x-phone') {
        return this.result('phone', screen, {
          detail: 'X asked for a phone number for this address',
          screenshot: await this.deps.browser.snapshot(page, 'phone'),
        })
      }
      if (screen.step === 'x-liveness' && !livenessTried) {
        livenessTried = true
        const start = (this.deps.browser as XBrowser<P>).liveness
        // X's check is flaky with a synthetic camera; a failed attempt offers "Try again", so take it a couple of times.
        for (let attempt = 0; start && attempt < 3; attempt++) {
          if (!(await start.call(this.deps.browser, page).catch(() => false))) break
          // The check runs for a while and either hands over to the next screen or stays with a failure notice.
          for (let wait = 0; wait < 30; wait++) {
            await this.sleep(2_000)
            const now = await this.deps.browser.screen(page)
            if (now.step !== 'x-liveness' && now.step !== 'x') {
              screen = now
              break
            }
            // X says why the check failed; a retry is the only way forward.
            if (/verification failed|couldn.t verify|camera denied/i.test(now.message)) break
          }
          if (screen.step !== 'x-liveness') break
          screen = await this.deps.browser.screen(page)
        }
        if (screen.step !== 'x-liveness') continue
      }
      if (screen.step === 'x-liveness') {
        return this.result('liveness', screen, {
          detail: 'X wants a face check before it will finish',
          screenshot: await this.deps.browser.snapshot(page, 'liveness'),
        })
      }
      if (screen.captcha) {
        return this.result('captcha', screen, { screenshot: await this.deps.browser.snapshot(page, `captcha-${screen.step}`) })
      }

      // X leaves a bare shell (only the keyboard-shortcut tooltip) while the next screen mounts, which reads as an
      // unknown screen; give it time to paint rather than calling a finished sign-up stuck.
      if (screen.step === 'x') {
        for (let waited = 0; screen.step === 'x' && waited < 60; waited++) {
          await this.sleep(poll)
          screen = await this.deps.browser.screen(page)
        }
        if (screen.step === 'x') {
          return this.result('stuck', screen, { detail: screen.message || 'no screen this flow knows how to fill', screenshot: await this.deps.browser.snapshot(page, 'stuck-x') })
        }
        continue
      }

      const before = key(screen)
      let next: SignupScreen
      switch (screen.step) {
        case 'x-email': {
          next = await this.deps.browser.fill(page, { email: this.options.email })
          // X's bot check sometimes answers "something is not right"; the same address is taken on a fresh page.
          for (let retry = 0; retry < 2 && key(next) === before; retry++) {
            await this.sleep(2_000)
            // A refused form keeps its text but forgets the submit: a second click on it sends nothing.
            const fresh = await this.deps.browser.open(SIGNUP)
            await (this.deps.browser as XBrowser<P>).closePage?.(page).catch(() => {})
            page = fresh as NonNullable<P>
            this.page = page
            next = await this.deps.browser.fill(page, { email: this.options.email })
          }
          break
        }
        case 'x-code': {
          const code = await this.waitForCode()
          if (!code) return this.result('timeout', screen, { detail: 'no verification code arrived in the mailbox', screenshot: await this.deps.browser.snapshot(page, 'timeout-code') })
          next = await this.deps.browser.fill(page, { code })
          break
        }
        case 'x-dob':
          next = await this.deps.browser.fill(page, this.birthday)
          break
        case 'x-account':
          next = await this.deps.browser.fill(page, { name: this.name, username: this.username, password: this.password })
          // A taken login is the common "same screen" answer; try another before giving up.
          if (key(next) === before && taken(next) && usernameRetries++ < 2) {
            this.username = newXUsername()
            continue
          }
          break
        case 'x-preferences':
          next = await this.deps.browser.fill(page, { proceed: 'continue' })
          break
        case 'x-interests':
          next = await this.deps.browser.fill(page, { proceed: 'skip' })
          break
        default:
          return this.result('stuck', screen, { detail: screen.message || 'no screen this flow knows how to fill', screenshot: await this.deps.browser.snapshot(page, `stuck-${screen.step}`) })
      }

      if (key(next) === before) {
        return this.result('stuck', next, { detail: next.message || 'the form did not advance', screenshot: await this.deps.browser.snapshot(page, `stuck-${next.step}`) })
      }
      screen = next
    }

    return this.result('stuck', screen, { detail: 'too many screens; X kept returning to one' })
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
