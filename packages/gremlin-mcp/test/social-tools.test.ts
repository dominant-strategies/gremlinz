import { createServer as createHttp, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Wallet } from 'ethers'
import { createServer } from '../src/server.js'

const phrase = Wallet.createRandom().mnemonic!.phrase
const me = Wallet.fromPhrase(phrase)

let http: Server
let client: Client
let home: string
let base = ''
/** The Reddit profile text the fake platform serves; tests overwrite it. */
let about: (b: { handle: string }) => string = () => ''
/** The fake AgentMail: what was asked to sign up, and the mail it pretends to hold. */
const signups: { username: string; human_email?: string }[] = []
const mail: { message_id: string; from: string; subject: string }[] = []

/** The fake AgentMail sign-up: records the name it was asked for and hands back a key. */
function signUpRoute(req: IncomingMessage, res: ServerResponse): void {
  let body = ''
  req.on('data', (c) => { body += c })
  req.on('end', () => {
    const asked = JSON.parse(body)
    signups.push(asked)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ organization_id: 'org', inbox_id: `${asked.username}@agentmail.to`, api_key: 'am_us_test' }))
  })
}

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args })
  return (r.content as { text: string }[]).map((c) => c.text).join('\n')
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'social-tools-'))
  process.env.GREMLIN_HOME = home
  writeFileSync(join(home, 'seed'), phrase)
  http = createHttp((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    url.pathname = decodeURIComponent(url.pathname)

    if (url.pathname === '/agent/sign-up') return signUpRoute(req, res)
    if (url.pathname.endsWith('@agentmail.to/messages')) {
      if (req.headers.authorization !== 'Bearer am_us_test') return res.writeHead(401).end('{}')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ count: mail.length, messages: mail }))
    }
    if (/@agentmail\.to\/messages\/[^/]+$/.test(url.pathname)) {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'Your GitHub code is 12345678', subject: 'Verify' }))
    }
    if (req.headers.authorization !== 'Bearer reddit-token') return res.writeHead(401).end('{}')
    const m = /^\/user\/([^/]+)\/about$/.exec(url.pathname)
    if (m) return res.writeHead(200).end(JSON.stringify({ subreddit: { display_name: m[1], public_description: about({ handle: m[1]! }) } }))
    res.writeHead(404).end('{}')
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  base = `http://127.0.0.1:${(http.address() as { port: number }).port}`
  process.env.GREMLIN_SOCIAL_BASE = base
  process.env.GREMLIN_AGENTMAIL_BASE = base
  const [a, b] = InMemoryTransport.createLinkedPair()
  await createServer().connect(a)
  client = new Client({ name: 'test', version: '0' })
  await client.connect(b)
})

afterAll(async () => {
  await client.close()
  http.closeAllConnections()
  await new Promise<void>((r) => http.close(() => r()))
})

describe('social tools', () => {
  it('says there are no accounts, then makes a mailbox at a signed name', async () => {
    expect(await call('social_status')).toMatch(/No accounts yet/)
    const out = await call('inbox_create', { maker_email: 'maker@example.org' })
    if (!signups.length) throw new Error('OUT ' + out)
    const local = signups[0]!.username
    expect(local).toMatch(/^[0-9a-z]{8}\.[0-9a-z]{106}[0-9a-z]{4}[0-9a-z]{106}[0-9a-z]{4}$/)
    expect(signups[0]!.human_email).toBe('maker@example.org')
    expect(out).toMatch(/Your mailbox is .*@agentmail\.to/)
    expect(out).toMatch(/can now send to you/)
    const f = JSON.parse(readFileSync(join(home, 'social.json'), 'utf8'))
    expect(f.credentials.email.apiKey).toBe('am_us_test')
    // A second call keeps the mailbox instead of making another.
    expect(await call('inbox_create')).toMatch(/already have a mailbox/)
    expect(signups).toHaveLength(1)
  })

  it('reads mail and marks it untrusted', async () => {
    if (!signups.length) await call('inbox_create')
    mail.push({ message_id: 'm1', from: 'noreply@github.com', subject: 'Verify your email' })
    const list = await call('inbox_read')
    expect(list).toContain('noreply@github.com')
    expect(list).toContain('UNTRUSTED MAIL')
    expect(await call('inbox_read', { message_id: 'm1' })).toContain('12345678')
  })

  it('stores a Reddit token 0600 and verifies it against the platform', async () => {
    const placed = await call('social_connect', { channel: 'reddit', handle: 'snoo', credential: { accessToken: 'reddit-token' }, place: true })
    expect(placed).toContain('reddit.com/r/u_snoo/about.json')
    const line = /@gremlinz gremlin(?:z) identity \S+ \w+/.exec(placed)![0]
    about = () => line
    const out = await call('social_verify', { channel: 'reddit' })
    expect(out).toMatch(/^Proven/)
    expect(statSync(join(home, 'social.json')).mode & 0o777).toBe(0o600)
  })

  it('shows the public view without the token or the signature', async () => {
    const out = await call('social_read')
    const parsed = JSON.parse(out) as { channel: string }[]
    expect(parsed.map((x) => x.channel)).toContain('reddit')
    expect(out).not.toContain('reddit-token')
    expect(out).not.toContain('"sig"')
  })

  it('forgets a credential and leaves the binding behind', async () => {
    expect(await call('social_forget', { channel: 'reddit' })).toMatch(/Forgotten/)
    const f = JSON.parse(readFileSync(join(home, 'social.json'), 'utf8'))
    expect(f.credentials.reddit).toBeUndefined()
    expect(f.bindings.length).toBeGreaterThan(0)
  })

  it('does not verify an account that points somewhere else', async () => {
    const made = await call('social_connect', { channel: 'x', handle: 'gremlin_7', place: true })
    expect(made).toContain('pinned post')
    const bare = await call('social_connect', { channel: 'nip05', handle: 'kiln.gremlinz.ai', place: false })
    expect(bare).toMatch(/No credential/)
  })
})
