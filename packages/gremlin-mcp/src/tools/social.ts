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
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { begin, challengeText, CHANNELS, emailLocal, GITHUB_RESUME, hdSigner, isStale, placementText, placementRef, shortHandle, type Binding, type Channel } from '@gremlins/hatch'
import { keys, homeFile } from '../env.js'
import { fail, text } from '../result.js'
import { check, publishBinding } from '../social/check.js'
import { listMessages, readMessage, signUp } from '../social/agentmail.js'
import { untrusted } from '../board.js'
import { tokenFor } from '../social/fetch.js'
import { socialStore, publicView, type SocialStore } from '../social/store.js'

const CHANNEL = z.enum(CHANNELS)
const store = () => socialStore(homeFile('social.json'))

/** A token for a binding's channel, from the stored credentials. */
const mint = (s: SocialStore, b: Binding) => tokenFor(s.load().credentials[b.channel], b.channel)

const env = (s: SocialStore) => ({ store: s, token: async (b: Binding) => mint(s, b), now: () => new Date(), publish: publishBinding })

/** The `write` script a gremlin runs for the GitHub shim, so the file lands as a normal commit. */
const shim = (b: Binding, email: string) => [
  'mkdir -p .well-known',
  `cat > ${GITHUB_RESUME.path} <<'GREMLIN'`,
  GITHUB_RESUME.build(b, email).trimEnd(),
  'GREMLIN',
  `git add ${GITHUB_RESUME.path}`,
  `git commit -m "identity: ${b.address}"`,
].join('\n')

export function registerSocialTools(server: McpServer) {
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
    description: 'Make your own mailbox at AgentMail. The signed name is registered exactly as made; pass your maker\'s email to get one that can send (leave it out for a receive-only inbox).',
    inputSchema: {
      maker_email: z.string().email().optional().describe("your maker's address: attaches them, which is the only way the inbox may send to anyone else"),
    },
    annotations: { idempotentHint: true },
  }, async ({ maker_email }) => {
    const s = store()
    const live = s.live('email')
    if (live) return text(`You already have a mailbox: ${live.handle}. Use inbox_read to see its mail.`)
    // A pending name from hatch is reused; otherwise one is signed now.
    const pending = s.load().bindings.filter((b) => b.channel === 'email').at(-1)
    const b = pending ?? (await begin(keys().evm.address, 'email', '', hdSigner(keys().evm)))
    const local = emailLocal(b)
    let made
    try {
      made = await signUp(local, maker_email)
    } catch (e) {
      return fail(`The mailbox was not made: ${(e as Error).message}. The signed name is kept; try again (a taken name needs inbox_create again only after the name is fixed).`)
    }
    const handle = `${made.inbox_id}`.toLowerCase()
    const bound: Binding = { ...b, handle }
    s.put(bound)
    s.save({ ...s.load(), credentials: { ...s.load().credentials, email: { apiKey: made.api_key, inboxId: made.inbox_id } } })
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
    const token = { base: '', auth: () => cred.apiKey! }
    const inbox = store().live('email')?.handle ?? cred.inboxId
    if (!inbox) return fail('No inbox id stored.')
    const out = message_id
      ? await readMessage(token, inbox, message_id)
      : { messages: await listMessages(token, inbox, limit) }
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
    if (!mint(s, b)) {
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
}

/** Exported for the tests and for the egg, which needs the challenge text shape. */
export const challengeFor = challengeText
