import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Wallet } from 'ethers'
import { begin, hdSigner } from '@gremlins/hatch'

describe('the daily binding pass', () => {
  it('runs on its interval, reads social.json, and checks nothing when there is no file', async () => {
    const home = mkdtempSync(join(tmpdir(), 'periodic-'))
    process.env.GREMLIN_HOME = home
    vi.useFakeTimers()
    try {
      const { startSocialChecks } = await import('../src/social/periodic.js')
      const { stop, run } = startSocialChecks()
      expect(await run()).toBe(0)
      await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
      stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('marks a binding stale when its token no longer answers', async () => {
    const home = mkdtempSync(join(tmpdir(), 'periodic-'))
    process.env.GREMLIN_HOME = home
    process.env.GREMLIN_SOCIAL_BASE = 'http://127.0.0.1:1' // nothing listens, so every fetch fails
    const w = Wallet.createRandom()
    const b = await begin(w.address, 'x', 'gremlin_7', hdSigner(w as never))
    writeFileSync(join(home, 'social.json'), JSON.stringify({ v: 1, credentials: { x: { accessToken: 't' } }, bindings: [b], checkedAt: null }))
    const { startSocialChecks } = await import('../src/social/periodic.js')
    await startSocialChecks().run()
    const after = JSON.parse(readFileSync(join(home, 'social.json'), 'utf8')).bindings[0]
    expect(after.stale).toBe('the token no longer answers for an account')
    expect(after.sig).toBe(b.sig)
  })
})
