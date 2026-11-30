/**
 * The gremlin's own channel accounts: mail, code hosting, X, Reddit, NIP-05.
 *
 * social.json holds the credentials, mode 0600, beside hosting.json and inside the move-out payload, so they are the
 * gremlin's and move with it. Nothing here is identity: the EVM address stays the identity, and every handle hangs off
 * it as a binding — a signature the gremlin's own key made over this address, placed where only the account's holder
 * could put it (channels.ts).
 *
 * A binding is re-checked daily and marked `stale` with the reason when a check fails. It is never deleted: an account
 * that outlives its proof is still true history, and a rename is a new binding beside the old one.
 */
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { writeJsonDurable } from '@gremlins/hatch/node'
import type { Binding, Channel } from '@gremlins/hatch'

export interface SocialFile {
  v: 1
  /** Per-channel tokens. Never leaves the gremlin. */
  credentials: Partial<Record<Channel, Record<string, string>>>
  /** Newest last. */
  bindings: Binding[]
  /** ISO time of the last re-check pass, so this runs about once a day rather than on every start. */
  checkedAt: string | null
}

const EMPTY: SocialFile = { v: 1, credentials: {}, bindings: [], checkedAt: null }

export interface SocialStore {
  load(): SocialFile
  save(f: SocialFile): void
  /** The binding this channel is currently proven by: fresh and verified. */
  live(channel: Channel): Binding | undefined
  /** Add a binding and keep the file to one per channel. */
  put(b: Binding): void
}

export function socialStore(path: string): SocialStore {
  const load = (): SocialFile => {
    if (!existsSync(path)) return { ...EMPTY, credentials: {}, bindings: [] }
    try {
      const f = JSON.parse(readFileSync(path, 'utf8')) as Partial<SocialFile>
      return { v: 1, credentials: f.credentials ?? {}, bindings: f.bindings ?? [], checkedAt: f.checkedAt ?? null }
    } catch {
      // A corrupt file must not cost the accounts; it is rewritten whole on the next save.
      return { ...EMPTY, credentials: {}, bindings: [] }
    }
  }
  const save = (f: SocialFile) => {
    writeJsonDurable(path, f)
    chmodSync(path, 0o600)
  }
  return {
    load,
    save,
    live: (channel) => load().bindings.filter((b) => b.channel === channel && b.verified && !b.stale).at(-1),
    put: (b) => {
      const f = load()
      // Only the newest proof per channel is live; older ones stay as history, marked stale for the reason.
      const bindings = f.bindings.map((x) =>
        x.channel === b.channel && !x.stale ? { ...x, stale: 'superseded by a newer binding', verified: null } : x,
      )
      save({ ...f, bindings: [...bindings, b] })
    },
  }
}

export interface BindingView {
  channel: Channel
  handle: string
  /** Masked for email, which is a 200-character signed local part and unreadable whole. */
  shown: string
  created: string
  verified: Binding['verified']
  stale: string | null
}

/** A binding as the board may show it: no tokens, no signatures. */
export const bindingView = (b: Binding): BindingView => ({
  channel: b.channel,
  handle: b.handle,
  shown: b.channel === 'email' ? `…@${b.handle.split('@')[1] ?? b.handle}` : b.handle,
  created: b.created,
  verified: b.verified,
  stale: b.stale,
})

/** The whole public side of social.json. */
export const publicView = (f: SocialFile) => f.bindings.map(bindingView)
