import { createServer, type Server } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Wallet } from 'ethers'
import { begin, hdSigner, placementText, type Binding } from '@gremlins/hatch'
import { check, checkDue, type CheckEnv } from '../src/social/check.js'
import { socialStore, type SocialStore } from '../src/social/store.js'

const DAY = 24 * 60 * 60_000
let server: Server
let base = ''
/** What the fake platform answers: driven per test. */
let routes: Record<string, (b: Binding) => unknown> = {}

beforeAll(async () => {
  server = createServer((req, res) => {
    const path = (req.url ?? '').split('?')[0]!
    if (process.env.LOG) console.log('HIT', path)
    const hit = routes[path]
    if (!hit) { res.writeHead(404).end('{}'); return }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(hit(current!)))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const addr = server.address() as { port: number }
  base = `http://127.0.0.1:${addr.port}`
})
afterAll(() => new Promise<void>((r) => {
  server.closeAllConnections()
  server.close(() => r())
}))

let current: Binding | null = null
let now = Date.parse('2026-11-24T00:00:00Z')

const env = (store: SocialStore): CheckEnv => ({
  store,
  token: async () => ({ base, auth: () => 'tok' }),
  now: () => new Date((now += 1000)),
})

async function xBinding(): Promise<Binding> {
  const w = Wallet.createRandom()
  const b = await begin(w.address, 'x', 'gremlin_7', hdSigner(w as never))
  return { ...b, verified: { at: b.created, checked: b.created } }
}

const fresh = () => socialStore(join(mkdtempSync(join(tmpdir(), 'check-')), 'social.json'))

describe('re-checking bindings', () => {
  it('stays fresh while the pinned post is there, and goes stale with the reason when it is removed', async () => {
    const b = await xBinding()
    current = b
    routes = {
      '/2/users/me': () => ({ data: { id: '42', username: 'gremlin_7' } }),
      '/2/users/42/tweets': () => ({ data: [{ id: '9' }] }),
      '/2/tweets/9': () => ({ data: { text: `@@ ${placementText(b)} ${b.sig}` } }),
    }
    const s = fresh()
    s.put({ ...b, stale: null })
    now = Date.parse('2026-11-24T00:00:00Z')
    const ok = await check(env(s), b)
    expect(ok.stale).toBeNull()
    expect(ok.verified?.checked).not.toBe(b.verified?.checked)

    routes['/2/tweets/9'] = () => ({})
    const gone = await check(env(s), ok)
    expect(gone.stale).toBe('no pinned post was read')
    expect(s.load().bindings[0]!.handle).toBe('gremlin_7')
  })

  it('records a token that no longer answers, without losing the binding', async () => {
    const b = await xBinding()
    current = b
    routes = { '/2/users/me': () => ({}) }
    const s = fresh()
    s.put(b)
    const after = await check(env(s), b)
    expect(after.stale).toBe('the token no longer answers for an account')
    expect(s.load().bindings).toHaveLength(1)
  })

  it('holds a Reddit binding against the profile name', async () => {
    const w = Wallet.createRandom()
    const b: Binding = { ...(await begin(w.address, 'reddit', 'snoo', hdSigner(w as never))), verified: { at: 'x', checked: 'x' } }
    current = b
    routes = { '/user/snoo/about': () => ({ subreddit: { display_name: 'other', public_description: `@gremlinz ${placementText(b)} ${b.sig}` } }) }
    const s = fresh()
    s.put(b)
    expect((await check(env(s), b)).stale).toBe('the token belongs to another account')
  })

  it('checks X from the browser cookies when no token exists', async () => {
    const w = Wallet.createRandom()
    const b: Binding = { ...(await begin(w.address, 'x', 'gremlin_7', hdSigner(w as never))), verified: { at: 'x', checked: 'x' } }
    current = b
    process.env.GREMLIN_X_WEB = base
    routes = {
      '/i/api/graphql/AMIBMjtxEEATh4z8V9GtRg/UserByScreenName': () => ({ data: { user: { result: { rest_id: '42', core: { screen_name: 'gremlin_7' } } } } }),
      '/i/api/graphql/ZFKu1DFS63hgrkLzR3Hsdw/UserOriginalsTimeline': () => ({
        data: { user: { result: { timeline: { timeline: { instructions: [{ entries: [{ content: { itemContent: { tweet_results: { result: { legacy: { full_text: `@@ ${placementText(b)} ${b.sig}` } } } } } }] }] } } } } },
      }),
    }
    const s = fresh()
    s.save({ ...s.load(), credentials: { x: { cookies: 'auth_token=test; ct0=csrf; twid=u%3D42', userAgent: 'UA' } } })
    s.put(b)
    const ok = await check(env(s), b)
    expect(ok.stale).toBeNull()

    // The same cookies for another account no longer claim this handle.
    s.save({ ...s.load(), credentials: { x: { cookies: 'auth_token=test; ct0=csrf; twid=u%3D43', userAgent: 'UA' } } })
    const other = await check(env(s), ok)
    expect(other.stale).toBe('the stored cookies no longer sign in')
    delete process.env.GREMLIN_X_WEB
  })

  it('falls back to the public profile page when the timeline read is limited', async () => {
    const w = Wallet.createRandom()
    const b: Binding = { ...(await begin(w.address, 'x', 'gremlin_7', hdSigner(w as never))), verified: { at: 'x', checked: 'x' } }
    current = b
    process.env.GREMLIN_X_WEB = base
    routes = {
      '/i/api/graphql/AMIBMjtxEEATh4z8V9GtRg/UserByScreenName': () => ({ data: { user: { result: { rest_id: '42', core: { screen_name: 'gremlin_7' } } } } }),
      '/i/api/graphql/ZFKu1DFS63hgrkLzR3Hsdw/UserOriginalsTimeline': () => ({ data: { user: { result: { timeline: { timeline: { instructions: [] } } } } } }),
      '/gremlin_7': () => `<html><body><article>@@ ${placementText(b)} ${b.sig}</article></body></html>`,
    }
    const s = fresh()
    s.save({ ...s.load(), credentials: { x: { cookies: 'auth_token=test; ct0=csrf; twid=u%3D42', userAgent: 'UA' } } })
    s.put(b)
    const ok = await check(env(s), b)
    expect(ok.stale).toBeNull()
    delete process.env.GREMLIN_X_WEB
  })

  it('only re-checks when a day has passed', async () => {
    const b = await xBinding()
    current = b
    routes = { '/2/users/me': () => ({ data: { id: '42', username: 'gremlin_7' } }) }
    const s = fresh()
    s.put(b)
    now = Date.parse('2026-11-24T00:00:00Z')
    // Nothing has been checked before, so the first pass is due straight away.
    expect(await checkDue(env(s))).toBe(1)
    now = Date.parse('2026-11-24T00:00:00Z') + 60_000
    expect(await checkDue(env(s))).toBe(0)
    now = Date.parse('2026-11-24T00:00:00Z') + DAY + 10_000
    expect(await checkDue(env(s))).toBe(1)
  })
})
