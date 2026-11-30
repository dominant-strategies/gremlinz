import { existsSync, mkdtempSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { Wallet } from 'ethers'
import { begin, hdSigner, type Binding } from '@gremlins/hatch'
import { bindingView, publicView, socialStore } from '../src/social/store.js'

const dir = () => mkdtempSync(join(tmpdir(), 'social-'))
const binding = async (channel: Parameters<typeof begin>[1], handle: string): Promise<Binding> => {
  const w = Wallet.createRandom()
  const b = await begin(w.address, channel, channel === 'email' ? `${handle}@agentmail.to` : handle, hdSigner(w as never))
  return { ...b, verified: { at: b.created, checked: b.created } }
}

describe('social store', () => {
  it('starts empty and writes the file mode 0600', async () => {
    const path = join(dir(), 'social.json')
    const s = socialStore(path)
    expect(s.load()).toEqual({ v: 1, credentials: {}, bindings: [], checkedAt: null })
    s.put(await binding('reddit', 'snoo'))
    expect(statSync(path).mode & 0o777).toBe(0o600)
  })

  it('keeps the newest binding live and the older ones as history', async () => {
    const s = socialStore(join(dir(), 'social.json'))
    const first = await binding('github', 'gremlin-1')
    s.put(first)
    expect(s.live('github')?.handle).toBe('gremlin-1')
    s.put(await binding('github', 'gremlin-2'))
    expect(s.live('github')?.handle).toBe('gremlin-2')
    const all = s.load().bindings
    expect(all).toHaveLength(2)
    expect(all[0]!.stale).toBe('superseded by a newer binding')
    expect(all[0]!.handle).toBe('gremlin-1')
  })

  it('hides tokens and the signed local part from the public view', async () => {
    const path = join(dir(), 'social.json')
    const s = socialStore(path)
    const mail = await binding('email', 'abcdefgh')
    s.put(mail)
    s.save({ ...s.load(), credentials: { github: { token: 'ghp_secret' } } })
    const shown = bindingView(mail)
    expect(shown.shown).toBe('…@agentmail.to')
    const json = JSON.stringify(publicView(s.load()))
    expect(json).not.toContain('ghp_secret')
    expect(json).not.toContain(mail.sig)
    expect(json).not.toContain(mail.nonce)
  })

  it('keeps a corrupt file from costing the accounts', () => {
    const path = join(dir(), 'social.json')
    const s = socialStore(path)
    s.put({} as Binding)
    require('node:fs').writeFileSync(path, '{not json')
    expect(s.load().bindings).toEqual([])
    s.save(s.load())
    expect(JSON.parse(readFileSync(path, 'utf8')).v).toBe(1)
    expect(existsSync(path)).toBe(true)
  })

  it('treats a stale live binding as not live', async () => {
    const s = socialStore(join(dir(), 'social.json'))
    const b = await binding('x', 'gremlin_7')
    s.put(b)
    s.save({ ...s.load(), bindings: [{ ...b, stale: 'the pinned post is gone' }] })
    expect(s.live('x')).toBeUndefined()
  })
})
