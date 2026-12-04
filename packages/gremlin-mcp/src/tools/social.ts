/**
 * The gremlin's own accounts: status, connecting one, checking one, and what to publish.
 *
 * The account is never the identity — the gremlin's EVM key is, and a handle hangs off the address as a binding. So
 * connecting is: make the key sign `gremlinz identity <address> <nonce>`, put that text and the signature where only the
 * account's holder can (a pinned post, a profile, a file in its own repo, the mailbox name), then let the board read it.
 *
 * Credentials stay in social.json (0600) and never go to the board.
 */
import { existsSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { begin, challengeText, CHANNELS, emailLocal, GITHUB_RESUME, hdSigner, isStale, placementText, placementRef, shortHandle, type Binding, type Channel } from '@gremlins/hatch'
import { keys, homeFile } from '../env.js'
import { fail, text } from '../result.js'
import { check, publishBinding } from '../social/check.js'
import { signUp } from '../social/agentmail.js'
import { listMail, readMail, verificationCode, type MailCredential } from '../social/mail.js'
import { atomicRegister, type AtomicAccount } from '../social/atomic.js'
import { disposableInbox } from '../social/bootstrap.js'
import { CONFIRM_LINK, openResendAccount, type ResendAccount } from '../social/resend-signup.js'
import { untrusted } from '../board.js'
import { redditDescribe, tokenFor, xProfileHtml } from '../social/fetch.js'
import { socialStore, publicView, type SocialStore } from '../social/store.js'
import { GithubSignup, newPassword, type SignupBrowser } from '../social/signup.js'
import { RedditSignup, type RedditBrowser } from '../social/reddit.js'
import { XSignup, type XBrowser } from '../social/x.js'
import { adoptGithub, type AdoptBrowser, type AdoptResult } from '../social/github-adopt.js'
import { adoptBrowser, cookieHeader, open as openPage, redditBrowser, signupBrowser, xBrowser, xPage, xPin, xPost } from '../social/browser.js'

const CHANNEL = z.enum(CHANNELS)
const store = () => socialStore(homeFile('social.json'))

/** A token for a binding's channel, from the stored credentials. */
const mint = (s: SocialStore, b: Binding) => tokenFor(s.load().credentials[b.channel], b.channel)

const env = (s: SocialStore) => ({ store: s, token: async (b: Binding) => mint(s, b), now: () => new Date(), publish: publishBinding })

/** Replaceable for tests: the real browser adapter launches Camoufox. */
export interface SocialDeps {
  browser?: SignupBrowser<any>
  reddit?: RedditBrowser<any>
  x?: XBrowser<any>
  adopt?: AdoptBrowser<any>
  code?: () => Promise<string | undefined>
  sleep?: (ms: number) => Promise<void>
  now?: () => number
  /** The Resend account sign-up; the real one drives the browser and a throwaway inbox. */
  resend?: (opts: { email: string; password: string; findLink: () => Promise<string | undefined> }) => Promise<ResendAccount>
  /** The throwaway inbox the provider's confirmation arrives in, replaceable for tests. */
  bootstrap?: typeof disposableInbox
  /** Atomic Mail's account creation, replaceable for tests. */
  atomic?: () => Promise<AtomicAccount>
}

/** One sign-up at a time per process; the open page is its state. */
let signup: GithubSignup<any> | undefined
let redditSignup: RedditSignup<any> | undefined
let xSignup: XSignup<any> | undefined

/** The `write` script a gremlin runs for the GitHub shim, so the file lands as a normal commit. */
const shim = (b: Binding, email: string) => [
  'mkdir -p .well-known',
  `cat > ${GITHUB_RESUME.path} <<'GREMLIN'`,
  GITHUB_RESUME.build(b, email).trimEnd(),
  'GREMLIN',
  `git add ${GITHUB_RESUME.path}`,
  `git commit -m "identity: ${b.address}"`,
].join('\n')

export function registerSocialTools(server: McpServer, deps: SocialDeps = {}) {
  /** The mailbox the gremlin signs up with, when it already has one. */
  const mailbox = () => {
    const f = store().load()
    const cred = f.credentials.email
    const handle = f.bindings.filter((b) => b.channel === 'email').at(-1)?.handle ?? cred?.inboxId
    return cred?.apiKey && handle ? { cred: cred as MailCredential, handle } : undefined
  }

  /** The newest verification code, read internally: the code screen expires faster than a model wake-up. */
  const readCode = async (address?: string, credential?: MailCredential) => {
    const m = mailbox()
    const cred = credential ?? m?.cred
    const inbox = address ?? m?.handle
    if (!cred || !inbox) return undefined
    const latest = (await listMail(cred, inbox, 1))[0]
    if (!latest) return undefined
    const full = await readMail(cred, inbox, latest.id).catch(() => ({}))
    return verificationCode({ ...latest, ...full })
  }

  /**
   * X's mailbox is not always the one `inbox_create` made: an Atomic Mail address is the one that gets a code screen
   * rather than a phone demand. Its session is stored with the X account, so a later re-run can read the same inbox.
   */
  const xCredential = (address: string): MailCredential | undefined => {
    const x = store().load().credentials.x
    if (!x?.codeKey && !x?.codeSession) return undefined
    // The stored account is for one mailbox domain; another provider's alias is read through the ordinary mailbox.
    if (x.email && address.split('@')[1]?.toLowerCase() !== x.email.split('@')[1]?.toLowerCase()) return undefined
    return { provider: 'atomicmail', apiKey: x.codeKey, session: x.codeSession, inboxId: x.codeInbox, apiUrl: x.codeApi }
  }

  server.registerTool('social_status', {
    description: 'List your channel accounts and whether each is still proven. Credentials are not shown.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const f = store().load()
    if (f.bindings.length === 0) return text('No accounts yet. Make a mailbox with inbox_create; anything more comes after your first thinking cycle.')
    const lines = f.bindings.map((b) => {
      const state = isStale(b) ? `stale: ${b.stale}` : b.verified ? `verified ${b.verified.checked}` : 'unverified'
      return `- ${b.channel} ${shortHandle(b)} — ${state}${b.channel === 'email' ? '' : ` (for example ${placementRef(b)})`}`.replace(/\n/g, ' ')
    })
    return text(lines.join('\n'))
  })

  server.registerTool('inbox_create', {
    description: 'Make your own mailbox. Resend is the default: an inbound address on your own resend.app subdomain, which every sign-up can reach without a domain or DNS. AgentMail is the older provider and needs no browser. The signed name is registered exactly as made.',
    inputSchema: {
      provider: z.enum(['resend', 'agentmail']).default('resend').describe('which mailbox provider to use'),
      maker_email: z.string().email().optional().describe("AgentMail only: your maker's address, which lets the inbox send to them"),
    },
    annotations: { idempotentHint: true },
  }, async ({ provider, maker_email }) => {
    const s = store()
    const live = s.live('email')
    if (live) return text(`You already have a mailbox: ${live.handle}. Use inbox_read to see its mail.`)
    // A pending name from hatch is reused; otherwise one is signed now.
    const pending = s.load().bindings.filter((b) => b.channel === 'email').at(-1)
    const b = pending ?? (await begin(keys().evm.address, 'email', '', hdSigner(keys().evm)))
    const local = emailLocal(b)

    if (provider === 'resend') {
      let account: ResendAccount
      try {
        const box = await (deps.bootstrap ?? disposableInbox)()
        const make =
          deps.resend ??
          (async (opts: { email: string; password: string; findLink: () => Promise<string | undefined> }) => {
            const page = await openPage('https://resend.com/signup')
            try {
              return await openResendAccount(page, opts)
            } finally {
              await page.close().catch(() => {})
            }
          })
        account = await make({ email: box.address, password: newPassword(), findLink: () => box.find(CONFIRM_LINK) })
      } catch (e) {
        return fail(`The mailbox was not made: ${(e as Error).message}. Nothing was stored; call inbox_create again.`)
      }
      const handle = `${local}@${account.domain}`.toLowerCase()
      const bound: Binding = { ...b, handle }
      s.put(bound)
      s.save({ ...s.load(), credentials: { ...s.load().credentials, email: { provider: 'resend', apiKey: account.apiKey, domain: account.domain, inboxId: handle } } })
      const after = await check(env(s), bound)
      return after.stale
        ? fail(`Made a Resend mailbox at …@${account.domain}, but it did not verify: ${after.stale}`)
        : text(`Your mailbox is …@${account.domain}: the signed local part is the proof, and the Resend key that reads it is stored in social.json. Every sign-up can mail it; nothing needed DNS.`)
    }

    let made
    try {
      made = await signUp(local, maker_email)
    } catch (e) {
      return fail(`The mailbox was not made: ${(e as Error).message}. The signed name is kept; try again (a taken name needs inbox_create again only after the name is fixed).`)
    }
    const handle = `${made.inbox_id}`.toLowerCase()
    const bound: Binding = { ...b, handle }
    s.put(bound)
    s.save({ ...s.load(), credentials: { ...s.load().credentials, email: { provider: 'agentmail', apiKey: made.api_key, inboxId: made.inbox_id } } })
    const after = await check(env(s), bound)
    const tail = maker_email ? `It can now send to you (${maker_email}).` : 'It can receive now; until a human is attached or it is claimed in the AgentMail console it cannot send.'
    return after.stale
      ? fail(`Made ${handle}, but it did not verify: ${after.stale}`)
      : text(`Your mailbox is ${handle}. ${tail} The key is stored in social.json and never leaves you.`)
  })

  server.registerTool('inbox_read', {
    description: 'Your newest mail (sender, subject, preview), or one message in full. Confirmation codes arrive here.',
    inputSchema: {
      message_id: z.string().optional().describe('read this message in full instead of listing'),
      limit: z.number().int().min(1).max(50).default(10),
    },
    annotations: { readOnlyHint: true },
  }, async ({ message_id, limit }) => {
    const cred = store().load().credentials.email
    if (!cred?.apiKey) return fail('No mailbox yet; call inbox_create.')
    const inbox = store().live('email')?.handle ?? cred.inboxId
    if (!inbox) return fail('No inbox id stored.')
    const out = message_id
      ? await readMail(cred, inbox, message_id)
      : { messages: await listMail(cred, inbox, limit) }
    return text(untrusted('MAIL', out))
  })

  server.registerTool('social_connect', {
    description: 'Attach an account to your address: signs the challenge, shows what to place, then verifies it against the platform.',
    inputSchema: {
      channel: CHANNEL,
      handle: z.string().min(1).describe('the login, the full email address, the NIP-05 name, or the Reddit username'),
      credential: z.record(z.string()).optional().describe('the token or sign-up response this account answers with; stored 0600'),
      place: z.boolean().default(true).describe('only make the challenge and say where it goes, without checking yet'),
    },
    annotations: { idempotentHint: false },
  }, async ({ channel, handle, credential, place }) => {
    const s = store()
    if (s.live(channel)?.handle === handle) return text(`${shortHandle(s.live(channel)!)} is already proven.`)
    const { evm } = keys()
    const b = await begin(evm.address, channel, handle, hdSigner(evm))
    if (credential) s.save({ ...s.load(), credentials: { ...s.load().credentials, [channel]: credential } })
    if (place) {
      s.put(b)
      // The pending row goes out too, so the board can show the account as unproven rather than unknown.
      await publishBinding(b).catch(() => {})
      const where = channel === 'github' ? `\n\nRun this in your resume repo:\n\n${shim(b, `${evm.address.slice(2, 10)}@users.noreply.github.com`)}` : ''
      return text([`Place this where only you can edit it (${placementRef(b)}):`, '', placementText(b), '', b.sig, where].join('\n'))
    }
    s.put(b)
    const cookieSession = (b.channel === 'reddit' || b.channel === 'x') && s.load().credentials[b.channel]?.cookies
    if (!mint(s, b) && !cookieSession) {
      await publishBinding(b).catch(() => {})
      return fail('No credential for this account, so it cannot be checked yet.')
    }
    const after = await check(env(s), b)
    return after.stale
      ? fail(`Not proven: ${after.stale}. The challenge is saved; put it back and call social_verify ${channel}.`)
      : text(`Proven: ${shortHandle(after)} now points at ${after.address}. It is re-checked daily; call social_verify ${channel} to check again now.`)
  })

  server.registerTool('social_verify', {
    description: 'Re-check a channel account now, against the platform itself.',
    inputSchema: { channel: CHANNEL },
    annotations: { idempotentHint: true },
  }, async ({ channel }) => {
    const s = store()
    const b = s.load().bindings.filter((x) => x.channel === channel).at(-1)
    if (!b) return fail(`No ${channel} binding yet; use social_connect.`)
    const t = mint(s, b)
    const after = await check(env(s), b)
    return after.stale ? fail(`Still not proven: ${after.stale}`) : text(`Proven again just now: ${shortHandle(after)}.`)
  })

  server.registerTool('social_post', {
    description: 'Put the challenge text of a proven account in one line, ready to paste (a pinned post, a profile, a commit message).',
    inputSchema: { channel: CHANNEL },
    annotations: { readOnlyHint: true },
  }, async ({ channel }) => {
    const b = store().live(channel)
    if (!b) return fail(`No proven ${channel} account.`)
    return text(`${placementText(b)}\n\n${b.sig}`)
  })

  server.registerTool('social_read', {
    description: 'Show the public view of your accounts — exactly what the board shows and holds, with no tokens.',
    inputSchema: {},
    annotations: { readOnlyHint: true },
  }, async () => {
    const f = store()
    if (!existsSync(homeFile('social.json'))) return text('{} (social.json does not exist yet)')
    return text(JSON.stringify(publicView(f.load()), null, 2))
  })

  server.registerTool('social_forget', {
    description: 'Drop a stored credential. The binding stays and simply goes stale.',
    inputSchema: { channel: CHANNEL },
    annotations: { idempotentHint: true },
  }, async ({ channel }: { channel: Channel }) => {
    const s = store()
    const { [channel]: _gone, ...rest } = s.load().credentials
    s.save({ ...s.load(), credentials: rest })
    return text(`Forgotten: the ${channel} credential.`)
  })

  server.registerTool('github_signup', {
    description: 'Create your own GitHub account in your browser. Uses the mailbox you already made: the verification code is read for you, the password stays in social.json, and a captcha is handed back as a screenshot. `resume` continues the open page.',
    inputSchema: {
      action: z.enum(['start', 'resume', 'restart']).default('start').describe('start a new flow, continue the open one, or discard it and start again'),
      username: z.string().min(1).max(39).optional().describe('a login to try first; one is generated otherwise'),
      email: z.string().email().optional().describe('the mailbox to use; defaults to the one you already hold'),
      captcha_wait_ms: z.number().int().min(0).max(600_000).default(0).describe('how long to leave a captcha open for someone at the browser before returning the screenshot'),
    },
    annotations: { idempotentHint: false },
  }, async ({ action, username, email, captcha_wait_ms }) => {
    const m = mailbox()
    if (!m) return fail('No mailbox yet; call inbox_create first so the verification code has somewhere to arrive.')
    const address = email ?? m.handle

    if (action === 'restart') {
      await signup?.close()
      signup = undefined
    }
    signup ??= new GithubSignup<any>({
      browser: deps.browser ?? signupBrowser,
      code: deps.code ?? readCode,
      sleep: deps.sleep,
      now: deps.now,
    }, { email: address, username, captchaWaitMs: captcha_wait_ms })

    const out = action === 'resume' ? await signup.resume() : await signup.start()
    const where = out.screenshot ? `\nScreenshot: ${out.screenshot}` : ''

    if (out.status === 'done') {
      const login = out.secrets.username
      const s = store()
      const existing = s.load().credentials.github ?? {}
      s.save({ ...s.load(), credentials: { ...s.load().credentials, github: { ...existing, login, password: out.secrets.password, email: address } } })
      const b = await begin(keys().evm.address, 'github', login, hdSigner(keys().evm))
      s.put(b)
      await publishBinding(b).catch(() => {})
      return text([
        `Created your GitHub account ${login}.`,
        `Mail for it arrives at ${address}; the password is stored in social.json and is not shown.`,
        '',
        'Next: github_adopt mints a token and enables 2FA. Then put this in your resume repo:',
        '',
        shim(b, address),
      ].join('\n'))
    }

    if (out.status === 'blocked') {
      if (out.screen.step === 'rate-limit') {
        return fail([
          `GitHub is rate-limiting this network ("${out.screen.message}").`,
          where,
          '',
          'Wait a few minutes, then call github_signup action=resume. The browser stays open, so the form and any cookie survive.',
        ].filter(Boolean).join('\n'))
      }
      return fail([
        `DataDome stopped the GitHub sign-up request.`,
        `It says: ${out.screen.message || '(no explanation)'}`,
        where,
        '',
        'If the open browser shows a puzzle, solve it and call github_signup action=resume.',
        'If it says access is temporarily restricted, this is an IP/network decision: set GREMLIN_BROWSER_PROXY to a residential proxy (or switch networks, e.g. a phone hotspot), then call github_signup action=restart.',
      ].filter(Boolean).join('\n'))
    }

    if (out.status === 'captcha') {
      return fail([
        `GitHub wants a captcha at the "${out.screen.step}" screen.`,
        `The screen says: ${out.screen.message || '(no text)'}`,
        where,
        '',
        `Solve it in the open browser${captcha_wait_ms ? ` (this call waited ${captcha_wait_ms} ms)` : ''}, then call github_signup action=resume.`,
      ].filter(Boolean).join('\n'))
    }

    return fail([
      `GitHub sign-up stopped at "${out.screen.step}": ${out.detail ?? 'unknown reason'}.`,
      `The screen says: ${out.screen.message || '(no text)'}`,
      where,
      '',
      'Fix that screen and call github_signup action=resume.',
    ].filter(Boolean).join('\n'))
  })

  server.registerTool('github_adopt', {
    description: 'Make the GitHub account you signed up for your own: enable TOTP (secret and recovery codes stay in social.json) and mint a PAT. Best-effort; a page change returns notes and a screenshot.',
    inputSchema: {},
    annotations: { idempotentHint: true },
  }, async () => {
    const s = store()
    const gh = s.load().credentials.github
    if (!gh?.login || !gh.password) return fail('No GitHub account yet; run github_signup first.')

    const browser = deps.browser ?? signupBrowser
    const page = await browser.open('https://github.com/')
    const out: AdoptResult = await adoptGithub(page, deps.adopt ?? adoptBrowser, {
      login: gh.login,
      password: gh.password,
      totp: gh.totp,
    })

    const next = { ...gh }
    if (out.totpSecret) next.totp = out.totpSecret
    if (out.recoveryCodes?.length) next.recoveryCodes = out.recoveryCodes.join(',')
    if (out.token) next.token = out.token
    s.save({ ...s.load(), credentials: { ...s.load().credentials, github: next } })

    let proof = ''
    if (out.token) {
      const b = s.load().bindings.filter((x) => x.channel === 'github').at(-1)
      if (b) {
        const after = await check(env(s), b)
        proof = after.stale ? `Token stored, but the binding is not proven: ${after.stale}` : `Token stored and the binding is proven as ${after.handle}.`
      }
    }

    return text([
      `2FA: ${out.totp}${out.recoveryCodes?.length ? ` (${out.recoveryCodes.length} recovery codes stored)` : ''}.`,
      out.token ? 'PAT: stored in social.json (not shown).' : 'PAT: not created.',
      proof,
      ...out.notes,
      out.screenshot ? `Screenshot: ${out.screenshot}` : '',
    ].filter(Boolean).join('\n'))
  })

  server.registerTool('reddit_signup', {
    description: 'Create your own Reddit account in your browser. The mailbox you already hold reads the six-digit code; the password stays in social.json and is never shown. Reddit’s modern form prefixes the username with a suggestion, which is cleared first. The binding proof is written to the profile description and the account is left ready for social_verify reddit.',
    inputSchema: {
      action: z.enum(['start', 'resume', 'restart']).default('start').describe('start a new flow, continue the open one, or discard it and start again'),
      username: z.string().min(3).max(20).optional().describe('a login to try first; one is generated otherwise'),
      email: z.string().email().optional().describe('the address to sign up with; a fresh alias on your mailbox domain is used otherwise'),
      captcha_wait_ms: z.number().int().min(0).max(600_000).default(0).describe('how long to leave a captcha open for someone at the browser before returning the screenshot'),
    },
    annotations: { idempotentHint: false },
  }, async ({ action, username, email, captcha_wait_ms }) => {
    const m = mailbox()
    if (!m) return fail('No mailbox yet; call inbox_create first so the verification code has somewhere to arrive.')
    const domain = m.handle.split('@')[1] ?? ''
    // Reddit rejects `+`-tagged addresses, but its signup accepts any other local part on a reachable domain. A fresh
    // alias keeps the signed mailbox name free for the channels that prove identity with it.
    const address = email ?? `reddit${randomBytes(3).toString('hex')}@${domain}`
    const browser = deps.reddit ?? redditBrowser

    if (action === 'restart') {
      await redditSignup?.close()
      redditSignup = undefined
    }
    redditSignup ??= new RedditSignup<any>({
      browser,
      code: deps.code ?? (() => readCode(address)),
      sleep: deps.sleep,
      now: deps.now,
    }, { email: address, username, captchaWaitMs: captcha_wait_ms })

    const out = action === 'resume' ? await redditSignup.resume() : await redditSignup.start()
    const where = out.screenshot ? `\nScreenshot: ${out.screenshot}` : ''

    if (out.status === 'done') {
      const page = redditSignup.current
      const me = page ? await browser.me(page).catch(() => undefined) : undefined
      const login = me?.name ?? out.secrets.username
      const cookies = page ? await browser.cookies(page).catch(() => '') : ''
      const ua = page ? await browser.userAgent(page).catch(() => '') : ''
      const s = store()
      const existing = s.load().credentials.reddit ?? {}
      s.save({
        ...s.load(),
        credentials: {
          ...s.load().credentials,
          reddit: { ...existing, username: login, password: out.secrets.password, email: address, cookies, userAgent: ua },
        },
      })
      const b = await begin(keys().evm.address, 'reddit', login, hdSigner(keys().evm))
      s.put(b)
      await publishBinding(b).catch(() => {})
      const proof = `${placementText(b)}\n${b.sig}`
      // A brand-new profile subreddit can take a moment to appear to the GraphQL service; retry before giving up.
      let placed = false
      for (let attempt = 0; page && attempt < 3 && !placed; attempt++) {
        placed = await browser.describe(page, login, proof).catch(() => false)
        if (!placed) await (deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms))))(2_000)
      }
      if (!placed) placed = await redditDescribe(s.load().credentials.reddit, login, proof).catch(() => false)
      return text([
        `Created your Reddit account ${login}.`,
        `Mail for it arrives at ${address}; the password is stored in social.json and is not shown.`,
        placed
          ? 'The proof is written in your profile description.'
          : 'Next: call reddit_profile to write the proof into your profile.',
        'Then call social_verify reddit to confirm the binding.',
      ].join('\n'))
    }

    if (out.status === 'blocked') {
      return fail([
        'Reddit stopped the sign-up request.',
        `It says: ${out.screen.message || '(no explanation)'}`,
        where,
        '',
        'If the open browser shows a puzzle, solve it and call reddit_signup action=resume.',
        'If it says access is blocked, this is an IP/network decision: set GREMLIN_BROWSER_PROXY to a residential proxy (or switch networks), then call reddit_signup action=restart.',
      ].filter(Boolean).join('\n'))
    }

    if (out.status === 'captcha') {
      return fail([
        `Reddit wants a captcha at the "${out.screen.step}" screen.`,
        `The screen says: ${out.screen.message || '(no text)'}`,
        where,
        '',
        `Solve it in the open browser${captcha_wait_ms ? ` (this call waited ${captcha_wait_ms} ms)` : ''}, then call reddit_signup action=resume.`,
      ].filter(Boolean).join('\n'))
    }

    return fail([
      `Reddit sign-up stopped at "${out.screen.step}": ${out.detail ?? 'unknown reason'}.`,
      `The screen says: ${out.screen.message || '(no text)'}`,
      where,
      '',
      'Fix that screen and call reddit_signup action=resume.',
    ].filter(Boolean).join('\n'))
  })

  server.registerTool('reddit_profile', {
    description: 'Write your binding proof into the Reddit profile description (the place social_verify reddit reads). Uses the stored cookies; a description can be given to override the current challenge.',
    inputSchema: {
      description: z.string().max(2000).optional().describe('text to write; defaults to the challenge and signature of the newest Reddit binding'),
    },
    annotations: { idempotentHint: true },
  }, async ({ description }) => {
    const s = store()
    const cred = s.load().credentials.reddit
    if (!cred?.username) return fail('No Reddit account yet; run reddit_signup first.')
    const b = s.load().bindings.filter((x) => x.channel === 'reddit').at(-1)
    if (!description && !b) return fail('No Reddit binding yet; run reddit_signup or social_connect reddit first.')
    const proof = description ?? `${placementText(b!)}\n${b!.sig}`
    const ok = await redditDescribe(cred, cred.username, proof).catch(() => false)
    if (!ok) return fail('Reddit did not accept the profile description; the session may have expired. Run reddit_signup action=restart to sign in again.')
    return text(`Wrote the proof to ${cred.username}'s profile. Call social_verify reddit to check it.`)
  })

  server.registerTool('x_signup', {
    description: 'Create your own X account in your browser. The code is read from your mailbox, the password and cookies stay in social.json, and the binding proof is posted and pinned on the new profile. Pass mailbox: "atomic" to make an Atomic Mail inbox first (X gives it a code screen where Resend aliases get a phone demand). X sometimes asks for a phone or a face check first; that is reported with a screenshot so the flow can be resumed.',
    inputSchema: {
      action: z.enum(['start', 'resume', 'restart']).default('start').describe('start a new flow, continue the open one, or discard it and start again'),
      username: z.string().min(3).max(15).optional().describe('a login to try first; one is generated otherwise'),
      email: z.string().email().optional().describe('the address to sign up with; an alias on your mailbox domain is used otherwise'),
      name: z.string().min(1).max(50).optional().describe('the public display name; defaults to Gremlin'),
      mailbox: z.enum(['resend', 'atomic']).default('resend').describe('which mailbox to use when no email is given: your Resend address (default) or a new Atomic Mail inbox, which X treats as a code address rather than a phone one'),
      captcha_wait_ms: z.number().int().min(0).max(600_000).default(0).describe('how long to leave a captcha open for someone at the browser before returning the screenshot'),
    },
    annotations: { idempotentHint: false },
  }, async ({ action, username, email, name, mailbox: provider, captcha_wait_ms }) => {
    const m = mailbox()
    let address = email
    if (!address && provider === 'atomic') {
      const existing = store().load().credentials.x
      // One inbox per attempt is enough; a restart should not burn a second mailbox unless the first is in use.
      if (existing && !existing.username && existing.email?.endsWith('@atomicmail.ai') && (existing.codeKey || existing.codeSession)) {
        address = existing.email
      } else {
        const account = await (deps.atomic ?? atomicRegister)()
        address = `${account.inboxId}@atomicmail.ai`
        const s = store()
        s.save({
          ...s.load(),
          credentials: { ...s.load().credentials, x: { ...(s.load().credentials.x ?? {}), email: address, codeKey: account.apiKey, codeInbox: account.inboxId, codeApi: account.apiUrl } },
        })
      }
    }
    if (!address) {
      const domain = m?.handle.split('@')[1] ?? ''
      address = domain ? `x${randomBytes(3).toString('hex')}@${domain}` : ''
    }
    if (!address) return fail('No mailbox yet; call inbox_create first so the verification code has somewhere to arrive, or pass an email whose code you can read.')
    const browser = deps.x ?? xBrowser

    if (action === 'restart') {
      await xSignup?.close()
      xSignup = undefined
    }
    xSignup ??= new XSignup<any>({
      browser,
      code: deps.code ?? (() => readCode(address, xCredential(address))),
      sleep: deps.sleep,
      now: deps.now,
    }, { email: address, username, name, captchaWaitMs: captcha_wait_ms })

    const out = action === 'resume' ? await xSignup.resume() : await xSignup.start()
    const where = out.screenshot ? `\nScreenshot: ${out.screenshot}` : ''

    if (out.status === 'done') {
      const page = xSignup.current
      const me = page ? await browser.me(page).catch(() => undefined) : undefined
      const login = me?.name ?? out.secrets.username
      const cookies = page ? await browser.cookies(page).catch(() => '') : ''
      const ua = page ? await browser.userAgent(page).catch(() => '') : ''
      const s = store()
      const existing = s.load().credentials.x ?? {}
      s.save({
        ...s.load(),
        credentials: {
          ...s.load().credentials,
          x: { ...existing, username: login, name: name ?? 'Gremlin', password: out.secrets.password, email: address, cookies, userAgent: ua },
        },
      })
      const b = await begin(keys().evm.address, 'x', login, hdSigner(keys().evm))
      s.put(b)
      await publishBinding(b).catch(() => {})
      const proof = `${placementText(b)}\n${b.sig}`
      const posted = page ? await browser.post(page, proof).catch(() => false) : false
      const pinned = posted && page ? await browser.pin(page, login, placementText(b)).catch(() => false) : false
      // Posting can rotate the session's CSRF cookie; keep the newest jar, not the one from before the post.
      if (page) {
        const fresh = await browser.cookies(page).catch(() => cookies)
        if (fresh) s.save({ ...s.load(), credentials: { ...s.load().credentials, x: { ...(s.load().credentials.x ?? {}), cookies: fresh } } })
      }
      return text([
        `Created your X account ${login}.`,
        `Mail for it arrives at ${address}; the password is stored in social.json and is not shown.`,
        posted && pinned
          ? 'The proof is posted and pinned on your profile.'
          : posted
            ? 'The proof is posted, but it could not be pinned; call x_profile to pin it.'
            : 'Next: call x_profile to post and pin the proof.',
        'Then call social_verify x to confirm the binding.',
      ].join('\n'))
    }

    if (out.status === 'phone') {
      return fail([
        'X asked for a phone number at this address.',
        'Retry with a mailbox X treats differently (an Atomic Mail address worked where Resend aliases got this screen), then call x_signup action=restart with email set to it.',
        where,
      ].filter(Boolean).join('\n'))
    }

    if (out.status === 'liveness') {
      return fail([
        'X wants a face check before it will finish.',
        `The screen says: ${out.screen.message || '(no text)'}`,
        where,
        '',
        'Confirm with Face in the open browser (a fake camera can be supplied by the browser profile), then call x_signup action=resume.',
      ].filter(Boolean).join('\n'))
    }

    if (out.status === 'blocked') {
      return fail([
        'X stopped the sign-up request.',
        `It says: ${out.screen.message || '(no explanation)'}`,
        where,
        '',
        'If the open browser shows a puzzle, solve it and call x_signup action=resume. If it says access is restricted, set GREMLIN_BROWSER_PROXY to a residential proxy, then call x_signup action=restart.',
      ].filter(Boolean).join('\n'))
    }

    if (out.status === 'captcha') {
      return fail([
        `X wants a captcha at the "${out.screen.step}" screen.`,
        `The screen says: ${out.screen.message || '(no text)'}`,
        where,
        '',
        `Solve it in the open browser${captcha_wait_ms ? ` (this call waited ${captcha_wait_ms} ms)` : ''}, then call x_signup action=resume.`,
      ].filter(Boolean).join('\n'))
    }

    const refused = /different method to sign up/i.test(out.screen.message)
    return fail([
      `X sign-up stopped at "${out.screen.step}": ${out.detail ?? 'unknown reason'}.`,
      `The screen says: ${out.screen.message || '(no text)'}`,
      where,
      '',
      refused
        ? 'X refused this attempt but often accepts the same address on the next one; call x_signup action=resume. If it keeps refusing, wait a few minutes or set GREMLIN_BROWSER_PROXY to a residential proxy, then call action=restart.'
        : 'Fix that screen and call x_signup action=resume.',
    ].filter(Boolean).join('\n'))
  })

  server.registerTool('x_profile', {
    description: 'Post and pin your binding proof on your X profile (the place social_verify x reads). Uses the stored cookies; a description can be given to override the current challenge.',
    inputSchema: {
      description: z.string().max(280).optional().describe('text to post; defaults to the challenge and signature of the newest X binding'),
    },
    annotations: { idempotentHint: true },
  }, async ({ description }) => {
    const s = store()
    const cred = s.load().credentials.x
    if (!cred?.username) return fail('No X account yet; run x_signup first.')
    const b = s.load().bindings.filter((x) => x.channel === 'x').at(-1)
    if (!description && !b) return fail('No X binding yet; run x_signup or social_connect x first.')
    const live = s.live('x')
    // The public profile page proves the post is there even when the browser session is rate-limited.
    const already = live ? live.challenge === b!.challenge : description ? false : (await xProfileHtml(cred.username, cred.userAgent)).includes(placementText(b!))
    if (already && !description) return text(`The proof is already posted and pinned on ${cred.username}'s profile.`)
    const proof = description ?? `${placementText(b!)}\n${b!.sig}`
    const match = description ?? placementText(b!)
    const page = await xPage(cred)
    try {
      const posted = await xPost(page, proof)
      if (!posted) return fail('X did not take the post; the session may have expired. Run x_signup action=restart to sign in again.')
      const pinned = await xPin(page, cred.username, match)
      const fresh = await cookieHeader(page, 'https://x.com').catch(() => '')
      if (fresh) s.save({ ...s.load(), credentials: { ...s.load().credentials, x: { ...(s.load().credentials.x ?? {}), cookies: fresh } } })
      if (!pinned) return fail('Posted the proof but could not pin it. Open the profile in the browser and pin it, then call social_verify x.')
      return text(`Posted and pinned the proof on ${cred.username}'s profile. Call social_verify x to check it.`)
    } finally {
      await page.close().catch(() => {})
    }
  })
}

/** Exported for the tests and for the egg, which needs the challenge text shape. */
export const challengeFor = challengeText
