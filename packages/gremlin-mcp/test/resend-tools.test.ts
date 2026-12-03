import { createServer as createHttp, type Server } from 'node:http'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Wallet } from 'ethers'
import { createServer } from '../src/server.js'

const phrase = Wallet.createRandom().mnemonic!.phrase

let http: Server
let client: Client
let home: string
/** What the fake Resend was asked for, in order. */
const asked: { email: string; password: string }[] = []
let confirmed: string | undefined

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args })
  return (r.content as { text: string }[]).map((c) => c.text).join('\n')
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'resend-tools-'))
  process.env.GREMLIN_HOME = home
  writeFileSync(join(home, 'seed'), phrase)

  // Resend's receiving API, keyed by the team's own key. No domain or DNS is involved in the real thing either.
  http = createHttp((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (req.headers.authorization !== 'Bearer re_test') return res.writeHead(401).end('{}')
    if (url.pathname === '/emails/receiving') {
      const to = url.searchParams.get('to') ?? ''
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        object: 'list',
        has_more: false,
        data: [{ id: 'm1', to: [to], from: 'noreply@github.com', subject: '🚀 Your GitHub launch code', created_at: '2026-12-02T00:00:00.000Z' }],
      }))
    }
    if (url.pathname === '/emails/receiving/m1') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        object: 'email', id: 'm1', from: 'noreply@github.com', subject: '🚀 Your GitHub launch code', text: 'Your GitHub launch code is 12345678',
      }))
    }
    res.writeHead(404).end('{}')
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  process.env.GREMLIN_RESEND_BASE = `http://127.0.0.1:${(http.address() as { port: number }).port}`

  const [a, b] = InMemoryTransport.createLinkedPair()
  await createServer({
    social: {
      // The throwaway inbox the confirmation lands in; only the link matters.
      bootstrap: async () => ({
        address: 'boot@inbox.test',
        password: 'boot-pass',
        find: async () => 'https://resend.com/auth/confirm-account?token=t',
      }),
      // The browser-driven account creation, replaced: it would hand back the key and the inbound subdomain.
      resend: async (opts) => {
        asked.push({ email: opts.email, password: opts.password })
        // The real flow reads the confirmation link before it can finish; the tool must hand it one.
        confirmed = await opts.findLink()
        return { apiKey: 're_test', domain: 'agentmail.to', email: opts.email, password: opts.password }
      },
    },
  }).connect(a)
  client = new Client({ name: 'test', version: '0' })
  await client.connect(b)
})

afterAll(async () => {
  await client.close()
  http.closeAllConnections()
  await new Promise<void>((r) => http.close(() => r()))
})

describe('a Resend mailbox', () => {
  it('makes an account, puts the signed name on its inbound domain and verifies it', async () => {
    const out = await call('inbox_create')
    expect(out).toContain('Your mailbox is …@agentmail.to')
    // The confirmation really came from the throwaway inbox, not a fixed link.
    expect(confirmed).toBe('https://resend.com/auth/confirm-account?token=t')
    expect(asked).toHaveLength(1)
    expect(asked[0]!.email).toBe('boot@inbox.test')

    const f = JSON.parse(readFileSync(join(home, 'social.json'), 'utf8'))
    expect(f.credentials.email).toMatchObject({ provider: 'resend', apiKey: 're_test', domain: 'agentmail.to' })
    const email = f.bindings.filter((x: { channel: string }) => x.channel === 'email').at(-1)
    // The signed local part is the whole proof; the domain is the account's inbound subdomain. 29 characters, so
    // GitHub (100-character address cap) and any RFC 5321 mail system take it.
    expect(email.handle).toMatch(/^[0-9a-z]{8}\.[0-9a-z]{16}[0-9a-z]{4}@agentmail\.to$/)
    expect(email.handle.length).toBeLessThanOrEqual(100)
    expect(email.stale).toBeNull()
    expect(email.verified).not.toBeNull()
  })

  it('reads mail through the receiving API, filtered by the address', async () => {
    const list = await call('inbox_read')
    expect(list).toContain('noreply@github.com')
    expect(list).toContain('Your GitHub launch code')
    expect(list).toContain('UNTRUSTED MAIL')
    expect(await call('inbox_read', { message_id: 'm1' })).toContain('12345678')
  })

  it('keeps the mailbox on a second call', async () => {
    expect(await call('inbox_create')).toMatch(/already have a mailbox/)
    expect(asked).toHaveLength(1)
  })
})
