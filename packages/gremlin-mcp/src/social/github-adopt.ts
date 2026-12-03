/**
 * After sign-up: make the account the gremlin's own.
 *
 * GitHub has no API for either step, so this drives the settings pages in the session that created the account: enable
 * TOTP (the secret and recovery codes stay in social.json) and mint a classic PAT for git and the API. Both are
 * best-effort: a page change returns notes and a screenshot rather than throwing, because the account already exists
 * and is still usable by hand.
 */
import { totp } from './totp.js'

export interface AdoptBrowser<P = unknown> {
  goto(page: P, url: string): Promise<void>
  text(page: P): Promise<string>
  content(page: P): Promise<string>
  fill(page: P, selector: string, value: string): Promise<boolean>
  check(page: P, selector: string): Promise<boolean>
  click(page: P, selector: string): Promise<boolean>
  clickText(page: P, label: string): Promise<boolean>
  wait(page: P, ms: number): Promise<void>
  snapshot(page: P, name: string): Promise<string>
  signedIn(page: P): Promise<boolean>
  signIn(page: P, login: string, password: string, otp?: string): Promise<boolean>
}

export interface AdoptOptions {
  login: string
  password: string
  /** An already-enrolled secret, when re-running after a partial adoption. */
  totp?: string
}

export interface AdoptResult {
  totp: 'already' | 'enabled' | 'skipped' | 'failed'
  totpSecret?: string
  recoveryCodes?: string[]
  token?: string
  notes: string[]
  screenshot?: string
}

const has = (text: string, ...needles: string[]) => needles.some((n) => text.toLowerCase().includes(n.toLowerCase()))

/** The base32 secret GitHub shows beside the QR code, whatever wrapper it uses. */
export function totpSecret(html: string, pageText: string): string | undefined {
  const candidates = [
    // GitHub's current setup page keeps the key in a closed "Your two-factor secret" dialog; the markup is in the HTML
    // even when the dialog is not open, under `data-target="…mashedSecret"`.
    /data-target=["'][^"']*mashedSecret[^"']*["'][^>]*>\s*([A-Z2-7]{16,})\s*</i.exec(html)?.[1],
    /data-secret=["']([A-Z2-7\s]{16,})["']/i.exec(html)?.[1],
    /<code[^>]*>\s*([A-Z2-7]{4}(?:\s+[A-Z2-7]{4}){3,})\s*<\/code>/i.exec(html)?.[1],
    /(?:secret|key)[^A-Z2-7]{0,40}([A-Z2-7]{4}(?:\s+[A-Z2-7]{4}){3,}|[A-Z2-7]{16,})/i.exec(pageText)?.[1],
  ]
  return candidates
    .filter((s): s is string => !!s)
    .map((s) => s.replace(/\s/g, '').toUpperCase())
    .find((s) => s.length >= 16)
}

/** Recovery codes as GitHub prints them. The current wizard lists `xxxxx-xxxxx` items; older pages use one of the other shapes. */
export function recoveryCodes(pageText: string): string[] {
  const listed = [...pageText.matchAll(/two-factor-recovery-code[^>]*>\s*([a-z0-9]{5}-[a-z0-9]{5})\s*</gi)].map((m) => m[1])
  const codes = listed.length
    ? listed
    : [
        ...(pageText.match(/\b[a-z0-9]{5}-[a-z0-9]{5}\b/gi) ?? []),
        ...(pageText.match(/\b[a-f0-9]{16}\b/gi) ?? []),
      ]
  return [...new Set(codes.map((c) => c.toLowerCase()))].slice(0, 20)
}

/** Whether the security page says 2FA is on. GitHub hides the status word after an icon, so use the method list instead. */
const twoFactorOn = (pageText: string): boolean =>
  has(pageText, 'two-factor methods', 'authenticator app configured') && !has(pageText, 'not enabled yet')

/** Fill GitHub's sudo/password confirmation when it appears. */
async function confirmPassword<P>(b: AdoptBrowser<P>, page: P, password: string): Promise<boolean> {
  const pageText = await b.text(page)
  if (!has(pageText, 'confirm password', 'confirm your password', 'sudo')) return true
  if (!(await b.fill(page, 'input[name="password"], input[type="password"]', password))) return false
  await b.click(page, 'input[type="submit"], button[type="submit"]')
  return true
}

async function enableTotp<P>(b: AdoptBrowser<P>, page: P, opts: AdoptOptions, out: AdoptResult): Promise<void> {
  await b.goto(page, 'https://github.com/settings/security')
  let pageText = await b.text(page)
  if (twoFactorOn(pageText)) {
    out.totp = 'already'
    return
  }

  await b.clickText(page, 'Enable two-factor authentication')
  await confirmPassword(b, page, opts.password)
  // The current wizard lands directly on the authenticator setup; older ones show a method chooser first.
  if (!has(await b.text(page), 'scan the qr code', 'setup authenticator app')) {
    await b.clickText(page, 'Set up using an app')
    await b.clickText(page, 'Authenticator app')
    await confirmPassword(b, page, opts.password)
  }

  let html = await b.content(page)
  pageText = await b.text(page)
  let secret = opts.totp
  // The wizard fills the setup key after the page paints; an early read finds the dialog markup with an empty value.
  for (let i = 0; !secret && i < 20; i++) {
    html = await b.content(page)
    pageText = await b.text(page)
    secret = totpSecret(html, pageText)
    if (!secret) await b.wait(page, 250)
  }
  if (!secret) {
    out.totp = 'failed'
    out.notes.push('could not read the TOTP secret from the setup page')
    out.screenshot = await b.snapshot(page, '2fa-setup')
    return
  }
  out.totpSecret = secret

  if (!(await b.fill(page, 'input[name="otp"], input[autocomplete="one-time-code"]', totp(secret)))) {
    out.totp = 'failed'
    out.notes.push('could not find the TOTP code field')
    out.screenshot = await b.snapshot(page, '2fa-code')
    return
  }

  // The current page verifies while the code is typed and advances to the recovery codes; older pages need Continue.
  pageText = await b.text(page)
  if (!has(pageText, 'recovery codes', 'save your recovery codes')) {
    await b.clickText(page, 'Continue')
    await b.wait(page, 1_000)
    pageText = await b.text(page)
  }
  for (let i = 0; i < 30 && !has(pageText, 'recovery codes', 'save your recovery codes'); i++) {
    await b.wait(page, 500)
    pageText = await b.text(page)
  }
  html = await b.content(page)
  out.recoveryCodes = recoveryCodes(html || pageText)
  if (!has(pageText, 'recovery codes', 'save your recovery codes')) {
    out.totp = 'failed'
    out.notes.push('the recovery-code step did not appear after the authenticator code')
    out.screenshot = await b.snapshot(page, '2fa-confirm')
    return
  }

  // GitHub requires the codes to be downloaded before it will accept the acknowledgement. The download also unlocks
  // the "I have saved my recovery codes" button; poll the button rather than trusting a fixed delay.
  await b.click(page, 'button[data-action*="onDownloadClick"], button:has-text("Download")')
  for (let i = 0; i < 20; i++) {
    const current = await b.content(page)
    if (!/<button[^>]*data-target="[^"]*nextButton[^"]*"[^>]*\bdisabled\b/i.test(current)) break
    await b.wait(page, 250)
  }

  // GitHub asks the user to acknowledge the codes before finishing: a button now, a checkbox in older layouts.
  if (!(await b.clickText(page, 'I have saved my recovery codes'))) {
    await b.check(page, 'input[type="checkbox"]')
    await b.click(page, 'button[type="submit"], input[type="submit"]')
  }
  await b.wait(page, 1_500)

  // Enrollment is only durable after the acknowledgement; confirm on the page that owns the state.
  await b.goto(page, 'https://github.com/settings/security')
  pageText = await b.text(page)
  out.totp = twoFactorOn(pageText) ? 'enabled' : 'failed'
  if (out.totp === 'failed') {
    out.notes.push('the 2FA setup did not confirm')
    out.screenshot = await b.snapshot(page, '2fa-confirm')
  }
}

async function mintToken<P>(b: AdoptBrowser<P>, page: P, out: AdoptResult): Promise<void> {
  await b.goto(page, 'https://github.com/settings/tokens/new')
  const pageText = await b.text(page)
  if (has(pageText, 'sign in to github', 'sign in to your account')) {
    out.notes.push('the token page asked for a sign-in; run adopt again')
    return
  }

  await b.fill(page, 'input[name="oauth_access[description]"], #oauth_access_description', `gremlin-${Math.random().toString(36).slice(2, 8)}`)
  await b.check(page, 'input[value="repo"]')
  await b.click(page, 'input[type="submit"], button[type="submit"]')
  const body = await b.text(page)
  const token = /\b(ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{20,})\b/.exec(body)?.[1]
  if (!token) {
    out.notes.push('no token appeared on the result page')
    out.screenshot = await b.snapshot(page, 'token')
    return
  }
  out.token = token
}

/** Adopt the signed-in account: TOTP first (it is the recovery path), then a PAT. */
export async function adoptGithub<P>(page: P, b: AdoptBrowser<P>, opts: AdoptOptions): Promise<AdoptResult> {
  const out: AdoptResult = { totp: 'skipped', notes: [] }
  if (!(await b.signedIn(page)) && !(await b.signIn(page, opts.login, opts.password, opts.totp ? totp(opts.totp) : undefined))) {
    out.notes.push('could not sign in with the stored password')
    out.screenshot = await b.snapshot(page, 'adopt-login')
    return out
  }
  try {
    await enableTotp(b, page, opts, out)
  } catch (e) {
    out.totp = 'failed'
    out.notes.push(`2FA setup failed: ${(e as Error).message}`)
  }
  try {
    await mintToken(b, page, out)
  } catch (e) {
    out.notes.push(`token creation failed: ${(e as Error).message}`)
  }
  if (!out.token) out.screenshot ??= await b.snapshot(page, 'adopt')
  return out
}
