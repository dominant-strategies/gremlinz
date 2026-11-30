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
import { begin, emailLocal, hdSigner, type Binding } from '@gremlins/hatch'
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
