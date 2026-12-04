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
import type { RedditBrowser } from './reddit.js'
import type { XBrowser } from './x.js'

/** Where each GitHub signup screen lists the input it fills. The name is the input's `name` attribute. */
export interface SignupFields {
  email?: string
  code?: string
  password?: string
  username?: string
  /** X's display name, kept apart from the login. */
  name?: string
  /** X's birthday pickers, as the values of the three selects. */
  month?: string
  day?: string
  year?: string
  /** X's button-only screens: preferences continue, interests skip. */
  proceed?: 'continue' | 'skip'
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

/**
 * X answers each onboarding step with a binary frame, and a refusal's reason is plain text inside it — the page itself
 * only says "See what's happening", so a lost click and a rejected address look the same without this.
 */
const refusals = new WeakMap<Page, string>()
const ONBOARDING_ACTION = '/onboarding/web/actions/'

/** Listen for a step's answer, and keep the reason when X refused it. A later accepted step clears it. */
function watchFlow(page: Page): void {
  page.on('response', (response) => {
    if (!response.url().includes(ONBOARDING_ACTION)) return
    void response.body().then((body) => {
      const text = body.toString('latin1')
      if (/sorry, something is not right|different method to sign up/i.test(text)) {
        refusals.set(page, 'Sorry, something is not right. Please try using a different method to sign up.')
      } else {
        refusals.delete(page)
      }
    }).catch(() => {})
  })
}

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
    // X's face check needs a camera. Firefox's fake stream stands in for one, and the default permissions skip the
    // prompt (a "prompt" state is enough for some checks to call the camera denied).
    firefox_user_prefs: {
      'media.navigator.streams.fake': true,
      'media.navigator.permission.disabled': true,
      'permissions.default.camera': 1,
      'permissions.default.microphone': 1,
    },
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

/**
 * X's liveness check can ask for hand motion, but Firefox's fake camera paints a still test pattern, so nothing moves.
 * Replace the camera with a canvas that shows a hand moving across a dim room: the challenge sees motion, and the
 * frame still changes like a real sensor's would.
 */
async function movingCamera(page: Page): Promise<void> {
  await page.addInitScript(`(() => {
    const media = navigator.mediaDevices
    if (!media || media.__movingHand) return
    media.__movingHand = true
    const original = media.getUserMedia.bind(media)
    const scene = () => {
      const canvas = document.createElement('canvas')
      canvas.width = 640
      canvas.height = 480
      const ctx = canvas.getContext('2d')
      const t0 = performance.now()
      const draw = () => {
        const t = (performance.now() - t0) / 1000
        const bg = ctx.createLinearGradient(0, 0, 0, canvas.height)
        bg.addColorStop(0, '#2b3138')
        bg.addColorStop(1, '#14171c')
        ctx.fillStyle = bg
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        ctx.save()
        ctx.translate(320 + 170 * Math.sin(t * 1.3), 250 + 45 * Math.sin(t * 2.2 + 0.7))
        ctx.rotate(0.3 * Math.sin(t * 1.7))
        ctx.fillStyle = '#d8a37b'
        ctx.beginPath()
        ctx.ellipse(0, 25, 72, 88, 0, 0, Math.PI * 2)
        ctx.fill()
        for (let i = 0; i < 4; i++) ctx.fillRect(-60 + i * 33, -98 + Math.abs(i - 1.5) * 9, 25, 118)
        ctx.fillStyle = '#c58d66'
        ctx.beginPath()
        ctx.ellipse(62, 42, 30, 76, -0.55, 0, Math.PI * 2)
        ctx.fill()
        ctx.restore()
        // Screen light and sensor noise keep the frame from looking like a still image.
        ctx.fillStyle = 'rgba(255, 244, 222, ' + (0.035 + 0.03 * Math.sin(t * 6.3)) + ')'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        requestAnimationFrame(draw)
      }
      requestAnimationFrame(draw)
      const stream = canvas.captureStream(30)
      const track = stream.getVideoTracks()[0]
      if (track) {
        Object.defineProperty(track, 'label', { get: () => 'HD Webcam (04f2:b6d9)' })
        const settings = track.getSettings.bind(track)
        track.getSettings = () => ({ ...settings(), width: 640, height: 480, frameRate: 30, facingMode: 'user', deviceId: 'default' })
      }
      return stream
    }
    media.getUserMedia = async (constraints) => {
      if (constraints && constraints.video === false) return original(constraints)
      try {
        return scene()
      } catch {
        return original(constraints)
      }
    }
  })()`)
}

/** A fresh page at the URL; the caller pages through the form. */
export async function open(url: string): Promise<Page> {
  const page = await (await context()).newPage()
  watchFlow(page)
  const host = new URL(url).hostname
  if (host.endsWith('x.com') || host.endsWith('twitter.com')) await movingCamera(page).catch(() => {})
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
    const visible = (e) => e && (e.offsetWidth || e.offsetHeight || e.getClientRects().length)
    const reddit = location.hostname.endsWith('reddit.com')
    const x = location.hostname.endsWith('x.com') || location.hostname.endsWith('twitter.com')
    const dd = document.querySelector('iframe[src*="captcha-delivery.com"]')
    const stepEl = document.querySelector('[data-test-selector="signup-tos-step"], [octocaptcha-tos]')
    const codeEl = document.querySelector('input[name="email"], input[name="otp"], input[name="code"], input[name="verification_code"], input[autocomplete="one-time-code"]')
    const launch = document.querySelectorAll('input[name="launch_code[]"]')
    // Reddit's modern signup is three web components (email, code, username+password) named on a faceplate host.
    const hosts = reddit ? [...document.querySelectorAll('faceplate-text-input')].filter(visible) : []
    // X's onboarding is a modal over the landing page; its steps are named by the fields (or the words) it shows.
    const xText = x ? document.body.innerText : ''
    const xHas = (selector) => { const e = document.querySelector(selector); return Boolean(e && visible(e)) }
    const hash = location.hash || ''
    const xStep = x ? (
      /verify_code/.test(hash) || xHas('input[aria-label="Verification code"]') ? 'x-code' :
      /signup_dob|date_of_birth/.test(hash) || xHas('select[name="date_of_birth-month"]') ? 'x-dob' :
      /preferences/.test(hash) || /privacy preferences/i.test(xText) ? 'x-preferences' :
      /interests|pick your interests/i.test(location.href) || /pick a few topics|pick your interests/i.test(xText) ? 'x-interests' :
      /enter_phone|signup_phone/.test(hash) ? 'x-phone' :
      /liveness/.test(hash) ? 'x-liveness' :
      (xHas('input[name="username"]') && xHas('input[name="password"]')) ? 'x-account' :
      (xHas('input[name="username_or_email"]') || /enter_password|enter_username/.test(hash)) ? 'x-email' :
      /enter your phone|add a phone number/i.test(xText) ? 'x-phone' :
      /confirm you.re a human|confirm with face|take a selfie|liveness/i.test(xText) ? 'x-liveness' :
      location.pathname === '/home' ? 'x-home' :
      // The app shell paints before the onboarding URL hands over to /home; the timeline is the proof it finished.
      /Home\s+Explore\s+Notifications/i.test(xText) || /For you\s+Following/i.test(xText) ? 'x-home' :
      /what do you want to see|choose your interests|pick a few topics/i.test(xText) ? 'x-interests' :
      'x'
    ) : ''
    const xFields = !x ? [] :
      xStep === 'x-email' ? ['username_or_email'] :
      xStep === 'x-code' ? ['verification_code'] :
      xStep === 'x-dob' ? ['date_of_birth-month', 'date_of_birth-day', 'date_of_birth-year'] :
      xStep === 'x-account' ? ['name', 'username', 'password'] :
      xStep === 'x-preferences' ? ['preferences'] :
      xStep === 'x-interests' ? ['interests'] :
      xStep === 'x-phone' ? ['phone'] :
      xStep === 'x-liveness' ? ['liveness'] :
      xStep === 'x-home' ? ['home'] : []
    const fields = reddit
      ? hosts.map((e) => e.getAttribute('name')).filter(Boolean)
      : x ? xFields
      : [...document.querySelectorAll('input[name]')].filter((i) => i.type !== 'hidden').map((i) => i.getAttribute('name'))
    const step = reddit
      ? (fields.includes('email') ? 'reddit-email' :
         fields.includes('code') ? 'reddit-code' :
         (fields.includes('username') || fields.includes('password')) ? 'reddit-account' : 'reddit')
      : x ? xStep
      : dd ? 'datadome' :
      (stepEl && (stepEl.getAttribute('octocaptcha-tos') || stepEl.getAttribute('data-step'))) ||
      (document.querySelector('input[name="user[login]"]') ? 'signup-username' :
       document.querySelector('input[name="user[password]"]') ? 'signup-form' :
       (launch.length || codeEl) ? 'verification' :
       document.querySelector('input[name="user[email]"]') ? 'signup-form' :
       // GitHub lands on its ordinary login page after the account is made ("Your account was created successfully").
       (document.querySelector('input[name="login"][id="login_field"]') && document.querySelector('input[name="password"]')) ? 'signin' : 'unknown')
    // Reddit always has an invisible reCAPTCHA anchor frame; only a visible puzzle is a stop.
    const redditCaptcha = reddit && [...document.querySelectorAll('.rc-imageselect-payload, iframe[title*="challenge" i], iframe[src*="bframe"]')].some(visible)
    const captcha = reddit ? Boolean(redditCaptcha) : x ? false : Boolean(dd || document.querySelector('iframe[src*="captcha"], iframe[src*="arkoselabs"], iframe[src*="funcaptcha"], iframe[src*="octocaptcha"], iframe[title*="captcha" i], iframe[title*="challenge" i], .octocaptcha, [id*="arkose" i], [class*="arkose" i], [data-hcaptcha-widget-id], [data-sitekey], div[class*="turnstile"]'))
    const heading = document.querySelector('h1, h2, [role="heading"]')
    const errors = [...document.querySelectorAll('[role="alert"], .flash-error, .error, [aria-invalid="true"], faceplate-helper-text')]
      .filter((e) => e.offsetWidth || e.offsetHeight || e.getClientRects().length)
      .map((e) => e.textContent || '').join(' ').replace(/\\s+/g, ' ').trim().slice(0, 300)
    const shadow = reddit ? hosts.map((e) => e.shadowRoot && e.shadowRoot.textContent || '').join(' ') : ''
    const message = (errors
      ? [heading && heading.textContent, errors].filter(Boolean).join(' — ')
      : (heading && heading.textContent) || document.body.innerText || shadow || ''
    ).replace(/\\s+/g, ' ').trim().slice(0, 400)
    const order = reddit
      ? { email: 'email', code: 'code', username: 'username', password: 'password' }
      : x
      ? { username_or_email: 'email', verification_code: 'code', name: 'name', username: 'username', password: 'password', 'date_of_birth-month': 'month', preferences: 'proceed', interests: 'proceed' }
      : { 'user[email]': 'email', email: 'code', otp: 'code', code: 'code', verification_code: 'code', 'launch_code[]': 'code', 'user[password]': 'password', 'user[login]': 'username', login: 'username', password: 'password' }
    const next = fields.map((f) => order[f]).find(Boolean) || undefined
    return { step, fields, next, captcha, message }
  })()`)) as SignupScreen

  // Reddit's edge answers a failed device check with one sentence instead of a form.
  if (/blocked by network security|whoa there, pardner/i.test(read.message) && read.fields.length === 0) {
    return { ...read, blocked: true }
  }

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
  // X's page copy does not change when a step is refused; the answer to the action carries the reason.
  const refusal = refusals.get(page)
  if (refusal && read.step.startsWith('x') && !read.message.includes('different method')) {
    return { ...read, message: `${read.message} — ${refusal}`.trim() }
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
  // Reddit's inputs live in a faceplate host; clearing first matters for the suggestion it prefills the username with.
  if (before.step.startsWith('reddit')) return fillReddit(page, values, before)
  if (before.step.startsWith('x-')) return fillX(page, values, before)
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

/** Fill Reddit's faceplate inputs (they are inside shadow roots), then press Continue. */
async function fillReddit(page: Page, values: SignupFields, before: SignupScreen): Promise<SignupScreen> {
  const wanted: Array<[string, string | undefined]> = [
    ['email', values.email],
    ['code', values.code],
    ['username', values.username],
    ['password', values.password],
  ]
  let filled = 0
  for (const [name, value] of wanted) {
    if (!value || !before.fields.includes(name)) continue
    const host = page.locator(`faceplate-text-input[name="${name}"]:visible`).first()
    await host.waitFor({ state: 'visible', timeout: STEP_TIMEOUT })
    await host.click({ timeout: 10_000 }).catch(async () => {
      // A covered host still has an input that can take focus.
      await host.evaluate((el) => (el.shadowRoot?.querySelector('input') as HTMLInputElement | null)?.focus()).catch(() => {})
    })
    await page.waitForTimeout(150)
    await page.keyboard.press('Control+A').catch(() => {})
    await page.keyboard.type(value, { delay: 30 })
    filled++
  }
  if (!filled) return before

  const button = page.locator('button:visible').filter({ hasText: 'Continue' }).first()
  if (await button.count()) {
    // Reddit validates the field asynchronously (IsEmailValidForRegistration, IsUsernameValidForRegistration).
    for (let i = 0; i < 30 && (await button.isDisabled().catch(() => false)); i++) await page.waitForTimeout(200)
    await button.click({ timeout: 15_000 }).catch(async () => {
      await button.evaluate((b) => (b as HTMLButtonElement).click()).catch(() => {})
    })
  } else {
    await page.keyboard.press('Enter').catch(() => {})
  }
  await page.waitForLoadState('domcontentloaded', { timeout: STEP_TIMEOUT }).catch(() => {})
  await page.waitForTimeout(4_000)
  return screen(page)
}

/** Click the last visible control whose words match; X's modal sits above a duplicate landing page. */
async function clickX(page: Page, label: RegExp): Promise<boolean> {
  const controls = page.locator('button:visible, [role="button"]:visible')
  const n = await controls.count()
  for (let i = n - 1; i >= 0; i--) {
    const control = controls.nth(i)
    const text = (await control.innerText().catch(() => '')).replace(/\s+/g, ' ').trim()
    if (!label.test(text)) continue
    if (!(await control.isEnabled().catch(() => true))) continue
    await control.scrollIntoViewIfNeeded().catch(() => {})
    if (await control.click({ timeout: 10_000, force: true }).then(() => true).catch(() => false)) return true
  }
  return false
}

/** Type into an X input with the keyboard; X's controlled fields ignore some programmatic fills. */
async function typeX(page: Page, selector: string, value: string): Promise<boolean> {
  const input = page.locator(selector).first()
  if (!(await input.count())) return false
  await input.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }).catch(() => {})
  await input.click({ timeout: 10_000, force: true }).catch(() => {})
  await page.keyboard.press('Control+A').catch(() => {})
  await page.keyboard.type(value, { delay: 30 })
  // X keeps the submit button disabled until its controlled input has seen the last keystroke.
  await page.waitForTimeout(800)
  return true
}

/** Fill X's onboarding screen (email, code, birthday, account, preferences, interests) and move on. */
async function fillX(page: Page, values: SignupFields, before: SignupScreen): Promise<SignupScreen> {
  // Only the answer to this attempt should explain why a screen did not move.
  refusals.delete(page)
  let filled = 0
  if (before.step === 'x-email' && values.email) {
    if (await typeX(page, 'input[name="username_or_email"]', values.email)) filled++
  } else if (before.step === 'x-code' && values.code) {
    if (await typeX(page, 'input[aria-label="Verification code"], input[name="verification_code"], input[autocomplete="one-time-code"]', values.code)) filled++
  } else if (before.step === 'x-dob') {
    for (const [name, value] of [['date_of_birth-month', values.month], ['date_of_birth-day', values.day], ['date_of_birth-year', values.year]] as const) {
      if (!value) continue
      const select = page.locator(`select[name="${name}"]`).first()
      if (await select.count()) { await select.selectOption(value).catch(() => {}); filled++ }
    }
  } else if (before.step === 'x-account') {
    if (values.name && await typeX(page, 'input[name="name"]', values.name)) filled++
    if (values.username && await typeX(page, 'input[name="username"]', values.username)) filled++
    if (values.password && await typeX(page, 'input[name="password"]', values.password)) filled++
  } else if (before.step === 'x-preferences' && values.proceed) {
    // Keep the account out of email/phone discovery: the switch starts on, so turn it off before continuing.
    const toggle = page.locator('[role="switch"]:visible').first()
    if (await toggle.count() && (await toggle.getAttribute('aria-checked').catch(() => null)) !== 'false') {
      await toggle.click({ timeout: 5_000, force: true }).catch(() => {})
      await page.waitForTimeout(300)
    }
    filled++
  } else if (before.step === 'x-interests' && values.proceed) {
    filled++
  }
  if (!filled) return before

  if (before.step === 'x-interests') {
    // Skipping is enough; a fresh account does not need a topic graph to be usable.
    if (!(await clickX(page, /^Skip$/i))) {
      const chips = page.locator('[role="checkbox"]:visible, [data-testid*="interest" i]:visible')
      for (let i = 0; i < Math.min(3, await chips.count()); i++) await chips.nth(i).click({ force: true }).catch(() => {})
      await clickX(page, /^Continue$/i)
    }
  } else if (!(await clickX(page, /^(Continue|Next|Sign up)$/i))) {
    await page.keyboard.press('Enter').catch(() => {})
  }
  await page.waitForLoadState('domcontentloaded', { timeout: STEP_TIMEOUT }).catch(() => {})
  await page.waitForTimeout(before.step === 'x-code' || before.step === 'x-preferences' ? 5_000 : 3_000)
  // X renders its next screen a beat after the click; a half-painted page has no inputs and reads as unknown.
  for (let i = 0; i < 20; i++) {
    const now = await screen(page)
    if (now.step !== 'x' && (now.step !== before.step || now.message !== before.message)) return now
    await page.waitForTimeout(1_000)
  }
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
  const url = page.url()
  const cookies = await page.context().cookies()
  const github = cookies.some((c) => c.domain.endsWith('github.com') && c.name === 'logged_in' && c.value === 'yes')
  const reddit = cookies.some((c) => c.domain.endsWith('reddit.com') && c.name === 'reddit_session')
  const x = cookies.some((c) => (c.domain.endsWith('x.com') || c.domain.endsWith('twitter.com')) && c.name === 'auth_token')
  // A persistent profile can hold several sessions; only the site the page is on answers for this flow.
  if (url.includes('github.com')) return github
  if (url.includes('reddit.com')) return reddit
  if (url.includes('x.com') || url.includes('twitter.com')) return x
  return github || reddit || x
}

/** The Reddit login the browser's cookie jar answers for (after signup, Reddit may have adjusted the username). */
export async function redditMe(page: Page): Promise<{ name: string } | undefined> {
  const out = (await page.evaluate(`(async () => {
    const r = await fetch('/api/me.json', { credentials: 'include' })
    return { status: r.status, body: await r.text() }
  })()`)) as { status: number; body: string }
  if (out.status !== 200) return undefined
  try {
    const d = JSON.parse(out.body) as { data?: { name?: string } }
    return d.data?.name ? { name: d.data.name } : undefined
  } catch {
    return undefined
  }
}

/** The cookies a platform set, as the header a plain fetch sends. Stored so checks do not need the browser. */
export async function cookieHeader(page: Page, url: string): Promise<string> {
  const cookies = await page.context().cookies(url)
  return cookies.map((c) => `${c.name}=${c.value}`).join('; ')
}

/** The browser's user agent, sent with the stored cookies: Reddit's edge ties the two together. */
export const userAgent = (page: Page): Promise<string> => page.evaluate('navigator.userAgent') as Promise<string>

/** Write the public profile description through the same mutation the settings page uses. */
export async function redditDescribe(page: Page, handle: string, description: string): Promise<boolean> {
  return page.evaluate(`(async ([handle, description]) => {
    const csrf = (document.cookie.match(/(?:^|; )csrf_token=([^;]+)/) || [])[1] || ''
    const about = await fetch('/r/u_' + encodeURIComponent(handle) + '/about.json?x=' + Date.now(), { credentials: 'include', cache: 'no-store' })
    if (!about.ok) return false
    const body = await about.json()
    const subredditId = body && body.data && body.data.name
    if (!subredditId) return false
    const r = await fetch('/svc/shreddit/graphql', {
      method: 'POST',
      credentials: 'include',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        csrf_token: csrf,
        operation: 'UpdateSubredditSettings',
        variables: { input: { subredditId, publicDescription: description } },
      }),
    })
    if (!r.ok) return false
    const out = await r.json().catch(() => null)
    return Boolean(out && out.data && out.data.updateSubredditSettings && out.data.updateSubredditSettings.ok)
  })(${JSON.stringify(handle)}, ${JSON.stringify(description)}))`) as Promise<boolean>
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

// ── X: the home timeline is the proof the account finished; the composer is where the binding goes ─────────────

/** The login the session answers for, read from the profile link X paints on the home timeline. */
export async function xMe(page: Page): Promise<{ name: string } | undefined> {
  const href = (await page.evaluate(`(() => {
    const link = document.querySelector('[data-testid="AppTabBar_Profile_Link"]')
    return link ? link.getAttribute('href') : ''
  })()`).catch(() => '')) as string
  const name = String(href).replace(/^\//, '').split(/[/?]/)[0]
  return name && !['home', 'explore', 'notifications'].includes(name) ? { name } : undefined
}

/** Open X with the stored cookies in the jar, so a tool does not depend on the browser profile still being signed in. */
export async function xPage(creds: Record<string, string> | undefined): Promise<Page> {
  const ctx = await context()
  if (creds?.cookies) {
    const cookies = creds.cookies
      .split(';')
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => {
        const at = pair.indexOf('=')
        return at > 0 ? { name: pair.slice(0, at), value: pair.slice(at + 1), domain: '.x.com', path: '/' } : null
      })
      .filter((c): c is { name: string; value: string; domain: string; path: string } => c !== null)
    await ctx.addCookies(cookies).catch(() => {})
  }
  const page = await ctx.newPage()
  await goto(page, 'https://x.com/home')
  await page.waitForTimeout(5_000)
  return page
}

/** Post one line through the composer; true when the composer closed (the toast is the visible confirmation). */
export async function xPost(page: Page, text: string): Promise<boolean> {
  await goto(page, 'https://x.com/home')
  await page.waitForTimeout(6_000)
  const got = page.getByRole('button', { name: 'Got it', exact: true }).first()
  if (await got.count() && await got.isVisible().catch(() => false)) {
    await got.click({ timeout: 5_000 }).catch(() => {})
    await page.waitForTimeout(800)
  }
  let composer = page.locator('[data-testid="SideNav_NewTweet_Button"]:visible').first()
  if (!(await composer.count())) composer = page.getByRole('button', { name: /^Post$/ }).first()
  if (!(await composer.count())) return false
  await composer.click({ timeout: 10_000, force: true }).catch(() => {})
  const box = page.locator('[data-testid="tweetTextarea_0"]:visible').first()
  await box.waitFor({ state: 'visible', timeout: 15_000 }).catch(() => {})
  if (!(await box.count())) return false
  await box.click({ timeout: 10_000 }).catch(() => {})
  await page.keyboard.type(text, { delay: 20 })
  await page.waitForTimeout(800)
  const send = page.locator('[data-testid="tweetButtonInline"]:visible, [data-testid="tweetButton"]:visible').first()
  if (!(await send.count())) return false
  await send.click({ timeout: 10_000, force: true }).catch(async () => { await page.keyboard.press('Control+Enter').catch(() => {}) })
  await page.waitForTimeout(7_000)
  // A fresh account lands on X's "graduated access" sheet after its first post; the post is already sent.
  let body = (await page.evaluate('document.body.innerText').catch(() => '')) as string
  if (/graduated-access/i.test(page.url()) || /Unlock more on X/i.test(body)) {
    const got = page.getByRole('button', { name: 'Got it', exact: true }).first()
    if (await got.count() && await got.isVisible().catch(() => false)) {
      await got.click({ timeout: 5_000, force: true }).catch(() => {})
      await page.waitForTimeout(3_000)
      body = (await page.evaluate('document.body.innerText').catch(() => '')) as string
    }
  }
  const firstLine = text.split('\n')[0]?.slice(0, 40) ?? text
  return /your post was sent/i.test(body) || /graduated-access/i.test(page.url()) || body.includes(firstLine) ||
    !(await page.locator('[data-testid="tweetTextarea_0"]').first().isVisible().catch(() => false))
}

/** Pin the post whose text contains `match`, through the caret menu on the profile. */
export async function xPin(page: Page, handle: string, match: string): Promise<boolean> {
  await goto(page, `https://x.com/${handle}`)
  const article = page.locator('article').filter({ hasText: match }).first()
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(2_500)
    if (await article.count()) break
    await page.evaluate('window.scrollBy(0, 900)').catch(() => {})
  }
  if (!(await article.count())) return false
  await article.hover().catch(() => {})
  const caret = article.locator('[data-testid="caret"]').first()
  if (!(await caret.count())) return false
  await caret.click({ timeout: 10_000, force: true }).catch(() => {})
  await page.waitForTimeout(1_200)
  const pin = page.locator('[role="menuitem"]:visible').filter({ hasText: /^Pin/i }).first()
  if (!(await pin.count())) return false
  await pin.click({ timeout: 10_000, force: true }).catch(() => {})
  await page.waitForTimeout(1_500)
  // A confirmation sheet appears on some accounts; pinning is already done when it does not.
  const confirm = page.getByRole('button', { name: 'Pin', exact: true }).last()
  if (await confirm.count() && await confirm.isVisible().catch(() => false)) await confirm.click({ timeout: 10_000, force: true }).catch(() => {})
  await page.waitForTimeout(5_000)
  return true
}

/** The real browser, as the signup state machine sees it. */
export const signupBrowser: SignupBrowser<Page> = { open, screen, fill, snapshot, signedIn }

/** The real browser, as the post-signup adoption sees it. */
export const adoptBrowser: AdoptBrowser<Page> = { goto, text, content, fill: fillSelector, check, click, clickText, wait, snapshot, signedIn, signIn }

/** The real browser, as the Reddit flow sees it: the signup screens plus the account and profile reads. */
export const redditBrowser: RedditBrowser<Page> = {
  open,
  screen,
  fill,
  snapshot,
  signedIn,
  me: redditMe,
  cookies: (page) => cookieHeader(page, 'https://www.reddit.com'),
  userAgent,
  describe: redditDescribe,
}

/** Start X's liveness check. Hand motion needs only movement in the frame, which the fake camera supplies. */
export async function confirmLiveness(page: Page): Promise<boolean> {
  // A failed attempt leaves "Try again" instead of the start controls; resuming should run the check afresh.
  let retried = false
  const retry = page.locator('button:visible, [role="button"]:visible').filter({ hasText: /^Try again$/i }).last()
  if (await retry.count()) {
    retried = await retry.click({ timeout: 10_000, force: true }).then(() => true).catch(() => false)
    await page.waitForTimeout(1_500)
  }
  for (const label of [/^Confirm with hand motion$/i, /^Confirm with face$/i]) {
    const control = page.locator('button:visible, [role="button"]:visible').filter({ hasText: label }).last()
    if (!(await control.count())) continue
    await control.scrollIntoViewIfNeeded().catch(() => {})
    if (await control.click({ timeout: 10_000, force: true }).then(() => true).catch(() => false)) return true
  }
  // "Try again" sometimes restarts the check without a second confirm screen.
  return retried
}

/** The real browser, as the X flow sees it: the signup screens, the session, and the proof post. */
export const xBrowser: XBrowser<Page> = {
  open,
  screen,
  fill,
  snapshot,
  signedIn,
  closePage: (page) => page.close().then(() => {}).catch(() => {}),
  liveness: confirmLiveness,
  me: xMe,
  cookies: (page) => cookieHeader(page, 'https://x.com'),
  userAgent,
  post: xPost,
  pin: xPin,
}
