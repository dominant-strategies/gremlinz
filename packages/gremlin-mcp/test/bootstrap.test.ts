import { createServer as createHttp, type Server } from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { disposableInbox } from '../src/social/bootstrap.js'

let http: Server

beforeAll(async () => {
  http = createHttp((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x')
    // Domains come as a plain array; messages as a hydra collection: mail.tm does both, so the reader must too.
    if (url.pathname === '/domains') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify([{ domain: 'mail.test' }]))
    if (url.pathname === '/accounts' && req.method === 'POST') return res.writeHead(201, { 'content-type': 'application/json' }).end('{}')
    if (url.pathname === '/token') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ token: 't' }))
    if (url.pathname === '/messages') {
      if (req.headers.authorization !== 'Bearer t') return res.writeHead(401).end('{}')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ 'hydra:member': [{ id: 'm1', subject: 'Confirm your account' }] }))
    }
    if (url.pathname === '/messages/m1') {
      return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: 'Open https://resend.com/auth/confirm-account?token=abc&amp;user=1 to finish' }))
    }
    res.writeHead(404).end('{}')
  })
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r))
  process.env.GREMLIN_MAILTM_BASE = `http://127.0.0.1:${(http.address() as { port: number }).port}`
})

afterAll(async () => {
  http.closeAllConnections()
  await new Promise<void>((r) => http.close(() => r()))
})

describe('the throwaway inbox', () => {
  it('makes an address and hands back the confirmation link, unescaped', async () => {
    const box = await disposableInbox(5_000, 10)
    expect(box.address).toMatch(/^gremlin[0-9a-f]{10}@mail\.test$/)
    expect(box.password.length).toBeGreaterThan(12)
    const link = await box.find(/https:\/\/resend\.com\/auth\/confirm-account\?[^\s"'<>]+/)
    expect(link).toBe('https://resend.com/auth/confirm-account?token=abc&user=1')
  })
})
