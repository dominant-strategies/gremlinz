/**
 * Resend's own sign-up, in the gremlin's browser: the account behind the mailbox.
 *
 * One form, one confirmation mail, one API key, and the team's inbound subdomain. The confirmation goes to a throwaway
 * inbox (bootstrap.ts) because the gremlin has no mailbox yet; everything after that is the address it will keep.
 *
 * No domain is bought and no DNS is touched: a Resend team's `<team>.resend.app` already has MX records, which is the
 * whole reason Resend is the mailbox provider rather than only a sender. Every step reads the page as text (labels,
 * headings, form values), so a text-only model can drive and check it.
 */
import { STEP_TIMEOUT, goto, wait, text, content } from './browser.js'
import type { Page } from 'playwright-core'

/** The confirmation link Resend mails; only the token-bearing URL matters. */
export const CONFIRM_LINK = /https:\/\/resend\.com\/auth\/confirm-account\?[^\s"'<>]+/i

/** Whether the profile already has a signed-in Resend session (a previous run got this far). */
export async function resendSignedIn(page: Page): Promise<boolean> {
  await goto(page, 'https://resend.com/api-keys')
  await wait(page, 2_000)
  const t = await text(page)
  return /create api key/i.test(t) && !/check your email|sign in to resend/i.test(t)
}

/** Fill the sign-up form. Returns the page text so the caller can see whether it landed on "Check your email". */
export async function startResendSignup(page: Page, opts: { email: string; password: string }): Promise<string> {
  await goto(page, 'https://resend.com/signup')
  const email = page.locator('#email')
  await email.waitFor({ state: 'visible', timeout: STEP_TIMEOUT }).catch(() => {})
  if (!(await email.count())) return text(page)
  await email.fill(opts.email)
  await page.fill('#password', opts.password)
  await page.getByRole('button', { name: 'Create account', exact: true }).click({ timeout: 15_000 }).catch(() => {})
  await page.waitForLoadState('domcontentloaded', { timeout: STEP_TIMEOUT }).catch(() => {})
  await wait(page, 3_000)
  return text(page)
}

/** Open the mailed link and press Confirm. True when the account is now signed in. */
export async function confirmResend(page: Page, link: string): Promise<boolean> {
  await goto(page, link)
  await wait(page, 1_500)
  await page.getByRole('button', { name: 'Confirm account', exact: true }).click({ timeout: 15_000 }).catch(() => {})
  await wait(page, 2_500)
  return resendSignedIn(page)
}

/**
 * Mint an API key with full access (the default permission) and read it back. Resend shows the key once; a page that
 * closes the dialog after copying still leaves the value in the field.
 */
export async function createResendKey(page: Page, name: string): Promise<string | undefined> {
  await goto(page, 'https://resend.com/api-keys')
  await wait(page, 2_000)
  await page.getByText('Create API key', { exact: true }).first().click({ timeout: 15_000 }).catch(() => {})
  await wait(page, 1_000)
  if (!(await page.locator('#name').count())) return undefined
  await page.fill('#name', name)
  await page.getByRole('button', { name: /^Add/ }).click({ timeout: 15_000 }).catch(() => {})
  await wait(page, 2_500)
  const value = (await page.evaluate(`document.querySelector('#apiKey')?.value`).catch(() => undefined)) as string | undefined
  if (value?.startsWith('re_')) return value
  const shown = (await text(page)).match(/\bre_[A-Za-z0-9_]{20,}\b/)?.[0]
  return shown
}

/** The team's inbound subdomain, from the receiving page (the account's own mail domain). */
export async function resendInboundDomain(page: Page): Promise<string | undefined> {
  await goto(page, 'https://resend.com/emails/receiving')
  await wait(page, 2_500)
  const html = await content(page)
  return /"inboundSubdomain"\s*:\s*"([a-z0-9-]+\.resend\.app)"/i.exec(html)?.[1] ?? /[a-z0-9-]+\.resend\.app/i.exec(await text(page))?.[0]
}

export interface ResendAccount {
  apiKey: string
  /** The inbound subdomain every address hangs off. */
  domain: string
  /** The account's own sign-in address (the throwaway inbox). */
  email: string
  password: string
}

/**
 * Make the account end to end. `findLink` reads the confirmation URL from the throwaway inbox; it is injected so the
 * flow can be tested without the network.
 */
export async function openResendAccount(
  page: Page,
  opts: { email: string; password: string; findLink: () => Promise<string | undefined>; keyName?: string },
): Promise<ResendAccount> {
  if (!(await resendSignedIn(page))) {
    const after = await startResendSignup(page, opts)
    if (!/check your email/i.test(after)) {
      throw new Error(`Resend sign-up stopped at: ${after.replace(/\s+/g, ' ').slice(0, 200)}`)
    }
    const link = await opts.findLink()
    if (!link) throw new Error('the Resend confirmation mail never arrived')
    if (!(await confirmResend(page, link))) {
      throw new Error(`Resend did not confirm the account: ${(await text(page)).replace(/\s+/g, ' ').slice(0, 200)}`)
    }
  }
  const keyName = opts.keyName ?? 'gremlin'
  const apiKey = await createResendKey(page, keyName)
  if (!apiKey) throw new Error('Resend did not show the new API key')
  const domain = await resendInboundDomain(page)
  if (!domain) throw new Error('Resend did not show an inbound domain')
  return { apiKey, domain, email: opts.email, password: opts.password }
}
