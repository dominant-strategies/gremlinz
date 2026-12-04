import { createServer, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { atomicRegister } from '../src/social/atomic.js'
import { listMail, readMail, verificationCode } from '../src/social/mail.js'

/** A JWT-shaped string; the code only reads the payload and the service only echoes it. */
const jwt = (payload: Record<string, unknown>) => `head.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`

let server: Server
let authUrl = ''
let apiUrl = ''
const hits: string[] = []
/** How many signup attempts the fake service refuses before accepting. */
let rateLimitSignup = 0
/** How many generated names the fake service says already exist. */
let conflictSignup = 0

beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`)
    if (req.url === '/api/v1/challenge') {
      res.writeHead(200, { authorization: `Bearer ${jwt({ jti: 'chal', difficulty: 0 })}` }).end()
      return
    }
    if (req.url === '/api/v1/session') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body) as { apiKey?: string; powHex?: string; nonce?: string; username?: string }
        if (typeof parsed.username === 'string') {
          if (conflictSignup > 0) {
            conflictSignup--
            res.writeHead(409).end('inbox exists')
            return
          }
          if (rateLimitSignup > 0) {
            rateLimitSignup--
            res.writeHead(429, { 'retry-after': '0' }).end()
            return
          }
          res.writeHead(200, { 'content-type': 'application/json', authorization: `Bearer ${jwt({ exp: Math.floor(Date.now() / 1000) + 600, sub: 'session' })}` })
            .end(JSON.stringify({ apiKey: 'key-new' }))
          return
        }
        const ok = parsed.apiKey === 'key-1' && typeof parsed.powHex === 'string' && parsed.nonce === '0'
        res.writeHead(ok ? 200 : 401, { authorization: `Bearer ${jwt({ exp: Math.floor(Date.now() / 1000) + 600, sub: 'session' })}` }).end()
      })
      return
    }
    if (req.url === '/api/v1/capability') {
      res.writeHead(200, { authorization: `Bearer ${jwt({ exp: Math.floor(Date.now() / 1000) + 120, sub: 'capability' })}` }).end()
      return
    }
    if (req.url === '/jmap') {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const calls = (JSON.parse(body) as { methodCalls: [string, unknown][] }).methodCalls
        const first = calls[0]?.[0]
        const message = {
          id: 'm1', subject: '482913 is your X verification code', from: [{ email: 'info@x.com' }], receivedAt: '2026-12-03T21:00:00Z', preview: '482913',
          bodyValues: { t: { value: 'Enter 482913 to finish signing in.' } }, textBody: [{ partId: 't' }],
        }
        if (first === 'Email/query') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            methodResponses: [['Email/query', { ids: ['m1'] }, 'q'], ['Email/get', { list: [message] }, 'g']],
          }))
        } else if (first === 'Email/get') {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
            methodResponses: [['Email/get', { list: [message] }, 'g']],
          }))
        } else {
          res.writeHead(404).end()
        }
      })
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  authUrl = `http://127.0.0.1:${port}`
  apiUrl = authUrl
})

afterAll(() => new Promise<void>((r) => {
  server.closeAllConnections()
  server.close(() => r())
}))

const creds = () => ({ provider: 'atomicmail', apiKey: 'key-1', inboxId: 'gremlin', authUrl, apiUrl })

describe('Atomic Mail', () => {
  it('buys a session with the API key, then reads the newest mail through JMAP', async () => {
    hits.length = 0
    const list = await listMail(creds(), 'gremlin@atomicmail.ai', 5)
    expect(list).toHaveLength(1)
    expect(verificationCode(list[0]!)).toBe('482913')
    expect(hits).toContain('POST /api/v1/challenge')
    expect(hits).toContain('POST /api/v1/session')
    expect(hits).toContain('POST /api/v1/capability')
    expect(hits).toContain('POST /jmap')
  })

  it('reads one message in full', async () => {
    const body = await readMail(creds(), 'gremlin@atomicmail.ai', 'm1')
    expect(body.text).toContain('482913')
  })

  it('tries another name when the service says the inbox exists', async () => {
    hits.length = 0
    conflictSignup = 1
    const account = await atomicRegister(authUrl)
    expect(account.apiKey).toBe('key-new')
    expect(hits.filter((hit) => hit === 'POST /api/v1/challenge')).toHaveLength(2)
  })

  it('retries a rate-limited inbox creation once the service allows it', async () => {
    rateLimitSignup = 1
    const account = await atomicRegister(authUrl)
    expect(account.apiKey).toBe('key-new')
  })

  it('creates an inbox with proof of work and keeps the key it returns', async () => {
    hits.length = 0
    const account = await atomicRegister(authUrl)
    expect(account.inboxId).toMatch(/^gremlin[0-9a-f]{6}$/)
    expect(account.apiKey).toBe('key-new')
    expect(account.session).toBeTruthy()
    expect(hits).toContain('POST /api/v1/challenge')
    expect(hits).toContain('POST /api/v1/session')
  })
})
