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
  /** The headline the page shows, as plain text. */
  message: string
}

/** The timeout an action gets: a form that has not finished loading is not a form. */
export const STEP_TIMEOUT = 30_000

type Browser = import('camoufox').Browser
type Page = import('playwright-core').Page

let launched: Browser | undefined

/** The launch, from the environment: the gremlin's own profile, and its proxy when it has one. */
const options = () => {
  const proxy = process.env.GREMLIN_BROWSER_PROXY
  const [, auth = ''] = /\/\/([^@/]+)@/.exec(proxy ?? '') ?? []
  const [username, password] = auth ? auth.split(':') : []
  return {
    headless: process.env.GREMLIN_BROWSER_HEADED ? false : true,
    persistent_context: true,
    user_data_dir: homeFile('browser'),
    humanize: process.env.GREMLIN_BROWSER_RAW ? false : true,
    i_know_what_im_doing: true,
    ...(proxy ? { proxy: { server: proxy.replace(/\/\/[^@/]+@/, '//'), ...(username ? { username, password } : {}) }, geoip: true } : {}),
  } as const
}

/** One browser per process, at the gremlin's persistent profile, drawn afresh on each launch. */
export async function context() {
  if (launched) return launched.contexts()[0]
  mkdirSync(dirname(homeFile('browser')), { recursive: true })
  const { Camoufox } = await import('camoufox')
  launched = (await Camoufox(options())) as unknown as Browser
  return launched.contexts()[0]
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
  return page
}

/** What the form is asking for now, read from the live DOM. */
export async function screen(page: Page): Promise<SignupScreen> {
  return page.evaluate(`(() => {
    const root = document.querySelector('[data-target="react-partial-anchor"]') && document.body
    const stepEl = document.querySelector('[data-test-selector="signup-tos-step"], [octocaptcha-tos]')
    const step = (stepEl && (stepEl.getAttribute('octocaptcha-tos') || stepEl.getAttribute('data-step'))) ||
      (document.querySelector('input[name="user[login]"]') ? 'signup-username' :
       document.querySelector('input[name="user[password]"]') ? 'signup-form' :
       document.querySelector('input[name="email"]') ? 'verification' :
       document.querySelector('input[name="user[email]"]') ? 'signup-form' : 'unknown')
    const inputs = [...document.querySelectorAll('input[name]')].filter((i) => i.type !== 'hidden')
    const fields = inputs.map((i) => i.getAttribute('name'))
    const captcha = Boolean(document.querySelector('iframe[src*="captcha"], iframe[title*="captcha" i], .octocaptcha, [data-hcaptcha-widget-id], [data-sitekey], div[class*="turnstile"], iframe[title*="challenge" i]'))
    const heading = document.querySelector('h1, h2, [role="heading"]')
    const message = (heading && heading.textContent || document.body.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 400)
    const order = { 'user[email]': 'email', email: 'code', 'user[password]': 'password', 'user[login]': 'username' }
    const next = fields.map((f) => order[f]).find(Boolean) || undefined
    return { step, fields, next, captcha, message }
  })()`) as Promise<SignupScreen>
}

/**
 * Fill the screen's inputs from `values` and submit, by pressing Enter on the last one as a person would. Returns the
 * screen the page lands on, or the same one when nothing matched.
 */
export async function fill(page: Page, values: SignupFields): Promise<SignupScreen> {
  const before = await screen(page)
  let filled = 0
  for (const [name, key] of [['user[email]', 'email'], ['email', 'code'], ['user[password]', 'password'], ['user[login]', 'username']] as const) {
    const value = values[key]
    if (!value || !before.fields.includes(name)) continue
    const input = page.locator(`input[name="${name}"]`).first()
    await input.waitFor({ state: 'visible', timeout: STEP_TIMEOUT })
    await input.fill(value)
    filled++
  }
  if (!filled) return before
  await page.locator('input[name]:visible').last().press('Enter')
  await page.waitForLoadState('domcontentloaded', { timeout: STEP_TIMEOUT }).catch(() => {})
  await page.waitForTimeout(1500)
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
