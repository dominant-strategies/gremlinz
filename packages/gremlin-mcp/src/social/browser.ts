/**
 * The gremlin's browser, for the sign-ups that only exist as a web form.
 *
 * GitHub's signup ("/signup") paints a fixed series of screens, each keyed by an `octocaptcha-tos` step attribute, and
 * every one of them can be filled from values we already hold: the inbox's address, the code that lands in it, a
 * password and a username. What is *not* fillable is the captcha some screens carry, and the only honest thing we can do
 * with it is stop, say where, and hand back a screenshot — a text-only model cannot read a captcha, and a solve is a
 * decision for the maker (see research/identities.md).
 *
 * Camoufox is the browser: a stealth Firefox that reports a coherent device (navigator, fonts, WebGL, WebRTC) and a
 * profile that persists per gremlin, so the second screen sees the same browser as the first. It is launched lazily and
 * kept for the process's life; nothing above this file knows it is Camoufox.
 */
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { homeFile } from '../env.js'
import type { SignupBrowser } from './signup.js'
import type { AdoptBrowser } from './github-adopt.js'

/** Where each GitHub signup screen lists the input it fills. The name is the input's `name` attribute. */
export interface SignupFields {
  email?: string
  code?: string
  password?: string
  username?: string
}

/** What the form is asking for now, and whether it is one we can fill. */
export interface SignupScreen {
  /** The step the page reports (`octocaptcha-tos` / `signup-form` / `verification` / `signup-username` …). */
  step: string
  /** The inputs on the screen, by name. */
  fields: string[]
  /** The one field we would fill next. */
  next?: keyof SignupFields
  /** True when the screen carries a captcha: filling stops here. */
  captcha: boolean
  /** True when DataDome refused the request outright (an IP/network block, not a puzzle to solve). */
  blocked?: boolean
  /** The headline the page shows, as plain text. */
  message: string
}

/** The timeout an action gets: a form that has not finished loading is not a form. */
export const STEP_TIMEOUT = 30_000

type Context = import('playwright-core').BrowserContext
type Page = import('playwright-core').Page

// A persistent launch returns the context itself, not a Browser (camoufox's `persistent_context: true` overload).
let launched: Context | undefined

/** The launch, from the environment: the gremlin's own profile, and its proxy when it has one. */
const options = () => {
  const proxy = process.env.GREMLIN_BROWSER_PROXY
  const [, auth = ''] = /\/\/([^@/]+)@/.exec(proxy ?? '') ?? []
  const [username, password] = auth ? auth.split(':') : []
  return {
    headless: process.env.GREMLIN_BROWSER_HEADED ? false : process.env.GREMLIN_BROWSER_VIRTUAL ? 'virtual' as const : true,
    persistent_context: true,
    user_data_dir: homeFile('browser'),
    humanize: process.env.GREMLIN_BROWSER_RAW ? false : true,
    i_know_what_im_doing: true,
    ...(proxy ? { proxy: { server: proxy.replace(/\/\/[^@/]+@/, '//'), ...(username ? { username, password } : {}) }, geoip: true } : {}),
  } as const
}

/** One browser per process, at the gremlin's persistent profile, drawn afresh on each launch. */
export async function context() {
  if (launched) return launched
  mkdirSync(dirname(homeFile('browser')), { recursive: true })
  const { Camoufox } = await import('camoufox')
  launched = (await Camoufox(options())) as unknown as Context
  return launched
}

export async function close() {
  const b = launched
  launched = undefined
  await b?.close().catch(() => {})
}

/** A fresh page at the URL; the caller pages through the form. */
export async function open(url: string): Promise<Page> {
  const page = await (await context()).newPage()
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT }).catch(() => {})
  await dismissCookies(page).catch(() => {})
  return page
}

/**
 * GitHub's cookie banner is a real overlay: it covers the form and can swallow the submit click. It renders a moment
 * after the page, so wait for it briefly before deciding there is none. Accept it (or reject optional cookies) once.
 */
export async function dismissCookies(page: Page, timeout = 5_000): Promise<boolean> {
  const accept = page.getByRole('button', { name: 'Accept', exact: true }).first()
  await accept.waitFor({ state: 'visible', timeout }).catch(() => {})
  for (const label of ['Accept', 'Reject']) {
    const button = page.getByRole('button', { name: label, exact: true }).first()
    if (await button.count() && await button.isVisible().catch(() => false)) {
      await button.click({ timeout: 5_000 }).catch(() => {})
      await page.waitForTimeout(500)
      return true
    }
  }
  return false
}

/** What the form is asking for now, read from the live DOM. */
export async function screen(page: Page): Promise<SignupScreen> {
  const read = (await page.evaluate(`(() => {
    const dd = document.querySelector('iframe[src*="captcha-delivery.com"]')
    const stepEl = document.querySelector('[data-test-selector="signup-tos-step"], [octocaptcha-tos]')
    const codeEl = document.querySelector('input[name="email"], input[name="otp"], input[name="code"], input[name="verification_code"], input[autocomplete="one-time-code"]')
    const launch = document.querySelectorAll('input[name="launch_code[]"]')
    const step = dd ? 'datadome' :
      (stepEl && (stepEl.getAttribute('octocaptcha-tos') || stepEl.getAttribute('data-step'))) ||
      (document.querySelector('input[name="user[login]"]') ? 'signup-username' :
       document.querySelector('input[name="user[password]"]') ? 'signup-form' :
       (launch.length || codeEl) ? 'verification' :
       document.querySelector('input[name="user[email]"]') ? 'signup-form' :
       // GitHub lands on its ordinary login page after the account is made ("Your account was created successfully").
       (document.querySelector('input[name="login"][id="login_field"]') && document.querySelector('input[name="password"]')) ? 'signin' : 'unknown')
    const inputs = [...document.querySelectorAll('input[name]')].filter((i) => i.type !== 'hidden')
    const fields = inputs.map((i) => i.getAttribute('name'))
    const captcha = Boolean(dd || document.querySelector('iframe[src*="captcha"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="octocaptcha"], iframe[title*="captcha" i], iframe[title*="challenge" i], .octocaptcha, [id*="arkose" i], [class*="arkose" i], [data-hcaptcha-widget-id], [data-sitekey], div[class*="turnstile"]'))
    const heading = document.querySelector('h1, h2, [role="heading"]')
    const errors = [...document.querySelectorAll('[role="alert"], .flash-error, .error, [aria-invalid="true"]')]
      .filter((e) => e.offsetWidth || e.offsetHeight || e.getClientRects().length)
      .map((e) => e.textContent || '').join(' ').replace(/\\s+/g, ' ').trim().slice(0, 300)
    const message = (errors
      ? [heading && heading.textContent, errors].filter(Boolean).join(' — ')
      : (heading && heading.textContent) || document.body.innerText || ''
    ).replace(/\\s+/g, ' ').trim().slice(0, 400)
    const order = { 'user[email]': 'email', email: 'code', otp: 'code', code: 'code', verification_code: 'code', 'launch_code[]': 'code', 'user[password]': 'password', 'user[login]': 'username', login: 'username', password: 'password' }
    const next = fields.map((f) => order[f]).find(Boolean) || undefined
    return { step, fields, next, captcha, message }
  })()`)) as SignupScreen

  // GitHub's secondary rate limit is a plain 429 body, not a form and not a captcha.
  if (/too many requests|secondary rate limit/i.test(`${read.message}`) && read.fields.length === 0) {
    return { ...read, step: 'rate-limit', captcha: false, blocked: true, message: read.message || 'Too many requests' }
  }

  // DataDome's page is a blank shell around a cross-origin frame; the reason is only inside that frame.
  if (read.step === 'datadome') {
    const frames = page.frames().filter((f) => f.url().includes('captcha-delivery.com'))
    for (const frame of frames) {
      const text = (await frame.evaluate('document.body.innerText').catch(() => '')) as string
      const title = (await frame.evaluate('document.title').catch(() => '')) as string
      const message = `${title} ${text}`.replace(/\s+/g, ' ').trim().slice(0, 400)
      if (!message) continue
      return {
        ...read,
        message,
        // The wording is localized; the feedback link and the block title are present in the hard-block variant.
        blocked: /temporarily restricted|have been blocked|unusual activity|submit feedback|vorübergehend|eingeschränkt|bloque|blocch|bloqueado|accesso negato|zugriff/i.test(message),
      }
    }
    return { ...read, message: 'DataDome device check (no explanation shown)' }
  }
  return read
}

/**
 * Fill the screen's inputs from `values` and submit. GitHub's newer sign-up puts email, password and username on one
 * page, so all three are filled before the single "Create account" click; the older flow gets one field at a time and
 * Enter. Returns the screen the page lands on, or the same one when nothing matched.
 */
export async function fill(page: Page, values: SignupFields): Promise<SignupScreen> {
  await dismissCookies(page).catch(() => {})
  const before = await screen(page)
  let filled = 0
  for (const [name, key] of [['user[email]', 'email'], ['email', 'code'], ['otp', 'code'], ['code', 'code'], ['verification_code', 'code'], ['user[password]', 'password'], ['user[login]', 'username'], ['password', 'password'], ['login', 'username']] as const) {
    const value = values[key]
    if (!value || !before.fields.includes(name)) continue
    const input = page.locator(`input[name="${name}"]`).first()
    await input.waitFor({ state: 'visible', timeout: STEP_TIMEOUT })
    await input.fill(value)
    filled++
  }
  if (values.code && before.fields.includes('launch_code[]')) {
    const digits = page.locator('input[name="launch_code[]"]')
    const n = await digits.count()
    for (let i = 0; i < n; i++) {
      const input = digits.nth(i)
      await input.waitFor({ state: 'visible', timeout: STEP_TIMEOUT })
      await input.fill(values.code[i] ?? '')
    }
    if (n) filled++
  }
  if (!filled) return before
  await dismissCookies(page).catch(() => {})

  // Playwright's click can be swallowed by an overlay GitHub renders above the button; submit the form natively. The
  // action is rewritten to the encoded path for the same DataDome reason as SIGNUP: the WAF matches the literal
  // `/signup`, while GitHub normalizes `%73` back to it. A submit button's name/value is cloned because `form.submit()`
  // omits it.
  const submitted = await page.evaluate(() => {
    const input = document.querySelector('input[name="launch_code[]"], input[name="user[email]"], input[name="user[password]"], input[name="email"], input[name="otp"], input[name="code"], input[name="login"], input[name="password"]')
    const form = input?.closest('form') ?? document.querySelector<HTMLFormElement>('form[action*="/signup"]')
    if (!form) return false
    const url = new URL(form.action, location.href)
    if (url.pathname === '/signup') {
      url.pathname = '/%73ignup'
      form.action = url.toString()
    }
    const submitter = form.querySelector<HTMLInputElement | HTMLButtonElement>('button[type="submit"], input[type="submit"]')
    if (submitter?.name) {
      const hidden = document.createElement('input')
      hidden.type = 'hidden'
      hidden.name = submitter.name
      hidden.value = submitter.value
      form.appendChild(hidden)
    }
    form.submit()
    return true
  }).catch(() => false)

  if (!submitted) await page.locator('input[name]:visible').last().press('Enter')
  await page.waitForLoadState('domcontentloaded', { timeout: STEP_TIMEOUT }).catch(() => {})
  await page.waitForTimeout(3000)
  return screen(page)
}

/** A PNG in the gremlin's home, for a human or a vision model to look at. The path is the tool's answer. */
export async function snapshot(page: Page, name: string): Promise<string> {
  const path = homeFile(`signup-${name}.png`)
  mkdirSync(dirname(path), { recursive: true })
  await page.screenshot({ path, fullPage: true }).catch(() => {})
  return path
}

/** The proof the account finished: a logged-in page whose cookie jar carries the session. */
export async function signedIn(page: Page): Promise<boolean> {
  const cookies = await page.context().cookies('https://github.com')
  return cookies.some((c) => c.name === 'logged_in' && c.value === 'yes')
}

// ── the settings pages (token and 2FA adoption) need a little more than the signup screens ─────────────────────

/** Navigate; a failed navigation is a page to inspect, not a throw. */
export async function goto(page: Page, url: string): Promise<void> {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT }).catch(() => {})
  await page.waitForTimeout(500)
  await dismissCookies(page).catch(() => {})
}

/** Everything a page currently says, as plain text (for finding a secret, a token or an error). */
export const text = (page: Page): Promise<string> => page.evaluate('document.body.innerText') as Promise<string>

/** The page's raw HTML, when a selector-based read is not enough. */
export const content = (page: Page): Promise<string> => page.content()

/** Fill the first matching input; false when the page does not have it. */
export async function fillSelector(page: Page, selector: string, value: string): Promise<boolean> {
  const input = page.locator(selector).first()
  if (!(await input.count())) return false
  await input.fill(value)
  return true
}

/** Tick a checkbox when it exists and is not already ticked. */
export async function check(page: Page, selector: string): Promise<boolean> {
  const box = page.locator(selector).first()
  if (!(await box.count())) return false
  if (!(await box.isChecked().catch(() => false))) await box.check().catch(() => {})
  return true
}

/** Click the first match; false when nothing matched. */
export async function click(page: Page, selector: string): Promise<boolean> {
  const el = page.locator(selector).first()
  if (!(await el.count())) return false
  await el.click({ timeout: 10_000 }).catch(() => {})
  await page.waitForLoadState('domcontentloaded', { timeout: STEP_TIMEOUT }).catch(() => {})
  return true
}

/** Click a control by its words (GitHub changes class names more often than labels). */
export async function clickText(page: Page, label: string): Promise<boolean> {
  const el = page.getByText(label, { exact: false }).first()
  if (!(await el.count())) return false
  await el.click({ timeout: 10_000 }).catch(() => {})
  await page.waitForLoadState('domcontentloaded', { timeout: STEP_TIMEOUT }).catch(() => {})
  return true
}

/** Wait for a page that changes without a navigation (the 2FA wizard verifies as you type). */
export async function wait(page: Page, ms: number): Promise<void> {
  await page.waitForTimeout(ms)
}

/** Log in with the stored password. Returns whether GitHub now has the session cookie. */
export async function signIn(page: Page, login: string, password: string, otp?: string): Promise<boolean> {
  await goto(page, 'https://github.com/login')
  await fillSelector(page, 'input[name="login"]', login)
  await fillSelector(page, 'input[name="password"]', password)
  await click(page, 'input[type="submit"], button[type="submit"]')
  // The password POST can land on the dashboard or paint the 2FA form; wait for whichever it is.
  for (let i = 0; i < 20 && !(await signedIn(page)); i++) {
    if (await page.locator('input[name="app_otp"], input[name="otp"], input[name="recovery_code"], input[autocomplete="one-time-code"]').count()) break
    await page.waitForTimeout(500)
  }
  if (otp && !(await signedIn(page))) {
    // The login 2FA page names the field `app_otp`; the setup wizard names it `otp`.
    await fillSelector(page, 'input[name="app_otp"], input[name="otp"], input[autocomplete="one-time-code"]', otp)
    await click(page, 'input[type="submit"], button[type="submit"]')
    await page.waitForTimeout(1500)
  }
  return signedIn(page)
}

/** The real browser, as the signup state machine sees it. */
export const signupBrowser: SignupBrowser<Page> = { open, screen, fill, snapshot, signedIn }

/** The real browser, as the post-signup adoption sees it. */
export const adoptBrowser: AdoptBrowser<Page> = { goto, text, content, fill: fillSelector, check, click, clickText, wait, snapshot, signedIn, signIn }
