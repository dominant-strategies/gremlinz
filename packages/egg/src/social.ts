/**
 * Hatch-time email: make the mailbox name *now*, while the egg still has the key and before the gremlin can think.
 *
 * The name is the gremlin's signature in base-36, so whoever registers it cannot claim it without the key. The account
 * itself is made over x402 once the runtime has a wallet, and the GitHub signup code has to travel through a mailbox the
 * gremlin holds, which is why this cannot wait for the gremlin to decide. Only a pending row is written here (no token),
 * so nothing later depends on it: a mailbox that never gets registered simply stays unverified and goes stale.
 */
import { chmodSync, existsSync, readFileSync } from 'node:fs'
import { writeJsonDurable } from '@gremlins/hatch/node'
import { begin, emailLocal, hdSigner, type Binding, type ChannelHandover } from '@gremlins/hatch'
import type { EggKeys } from './keys.js'

export interface SocialFile {
  v: 1
  credentials: Record<string, Record<string, string>>
  bindings: Binding[]
  checkedAt: string | null
}

/** The local part the gremlin must register, or null when one is already recorded. */
export async function emailStep(path: string, keys: Pick<EggKeys, 'evm'>, now: () => Date = () => new Date()): Promise<string | null> {
  const file: SocialFile = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { v: 1, credentials: {}, bindings: [], checkedAt: null }
  if (file.bindings.some((b) => b.channel === 'email')) return null
  const b = await begin(keys.evm.address, 'email', '', hdSigner(keys.evm), now)
  const local = emailLocal(b)
  // The handle is filled in with the provider's domain once the account exists; the name is what matters.
  writeJsonDurable(path, { ...file, bindings: [...file.bindings, { ...b, handle: local }] })
  chmodSync(path, 0o600)
  return local
}

/** A handover record as the flat string map social.json stores. */
const flat = (o: object): Record<string, string> =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)]))

/**
 * Write the maker's handed-over accounts into social.json, mode 0600, before the runtime starts.
 *
 * Credentials only: the runtime adopts them and proves the bindings itself. When the mailbox was registered under the
 * signed local part fixed at boot (the name-as-proof case), the pending binding borrows the real address; otherwise
 * the runtime has to prove the mailbox another way (a signed challenge inside it).
 */
export function channelStep(path: string, channels: ChannelHandover): void {
  const file: SocialFile = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : { v: 1, credentials: {}, bindings: [], checkedAt: null }
  const credentials = { ...file.credentials }
  if (channels.email) credentials.email = { ...(credentials.email ?? {}), ...flat(channels.email) }
  if (channels.github) credentials.github = { ...(credentials.github ?? {}), ...flat(channels.github) }
  const address = channels.email?.address.toLowerCase()
  const local = address?.split('@')[0]
  const bindings = local
    ? file.bindings.map((b) => (b.channel === 'email' && !b.verified && b.handle === local ? { ...b, handle: address! } : b))
    : file.bindings
  writeJsonDurable(path, { ...file, credentials, bindings })
  chmodSync(path, 0o600)
}
