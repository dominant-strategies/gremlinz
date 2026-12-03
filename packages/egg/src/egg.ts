/**
 * The egg state machine. Each call to `step` advances at most one stage and persists state, so a reboot
 * resumes where it left off.
 *
 *   booted ─announce─► announced ─valid maker config─► configured ─funds seen─► initialized ─first pulse─► hatched
 *
 * Moving out to a server under the gremlin's own keys, and handing over to the agent runtime, happen after
 * `hatched` and live elsewhere.
 */
import { openPrivateDirections, privateBoxProblem, channelBoxProblem, openChannelHandover, signMessage, verifySignedConfig, type ChannelHandover, type EggAnnouncement, type GremlinConfig, type Pulse, type SignedConfig } from '@gremlins/hatch'
import { tokenKey, FUNDING_TOKENS, CHAIN } from '@gremlins/treasury'
import type { BoardClient } from './board-client.js'
import { hasFunds, type BalanceReader, type Balances } from '@gremlins/treasury'
import type { EggKeys } from './keys.js'
import type { LaunchData } from './launch.js'

export type Stage = 'booted' | 'announced' | 'configured' | 'initialized' | 'hatched'

export interface EggState {
  stage: Stage
  bootedAt: string
  config?: GremlinConfig
  /** The maker's signed config; the runtime needs the signature to self-register in GremlinRegistry. */
  signed?: SignedConfig
  pulseSeq: number
  lastPulseAt?: string
  log: { at: string; event: string }[]
}

export interface StateStore {
  load(): EggState | undefined
  save(state: EggState): void
}

export interface EggDeps {
  keys: EggKeys
  launch: LaunchData
  board: BoardClient
  balances: BalanceReader
  store: StateStore
  now: () => Date
  /** Latest runtime status, merged into pulses. */
  readStatus?: () => RuntimeStatus
  /** Called once when the egg initializes; starts the agent runtime with the verified config. */
  /** `privateText`: the maker's private directions, opened with the egg's key (never kept in the egg's state). */
  /** `channels`: the mailbox and GitHub account the maker handed over, likewise opened only here. */
  onInitialized: (config: GremlinConfig, signed: SignedConfig, privateText?: string, channels?: ChannelHandover) => Promise<void>
  pulseEveryMs?: number
}

export function initialState(now: Date): EggState {
  return { stage: 'booted', bootedAt: now.toISOString(), pulseSeq: 0, log: [] }
}

function record(state: EggState, now: Date, event: string): EggState {
  return { ...state, log: [...state.log.slice(-99), { at: now.toISOString(), event }] }
}

/** The maker's private directions, opened now (so the egg's state never holds the text). */
async function privateText(deps: Pick<EggDeps, 'keys'>, config: GremlinConfig, signed: SignedConfig): Promise<string | undefined> {
  if (!config.privateDirections) return undefined
  if (!signed.privateSealed) throw new Error('private directions are missing')
  return (await openPrivateDirections(deps.keys.evm.signingKey, signed.privateSealed, config.privateDirections.commitment)).text
}

/** The maker's channel accounts, opened now (so the egg's state never holds the credentials). */
async function channelHandover(deps: Pick<EggDeps, 'keys'>, config: GremlinConfig, signed: SignedConfig): Promise<ChannelHandover | undefined> {
  if (!config.channelHandover) return undefined
  if (!signed.channelsSealed) throw new Error('channel handover is missing')
  return (await openChannelHandover(deps.keys.evm.signingKey, signed.channelsSealed, config.channelHandover.commitment)).handover
}

export function announcement(deps: Pick<EggDeps, 'keys' | 'launch'>, bootedAt: string): EggAnnouncement {
  return {
    kind: 'egg',
    address: deps.keys.evm.address,
    maker: deps.launch.maker,
    configHash: deps.launch.configHash,
    deposit: { quai: deps.keys.quai.address, qiPaymentCode: deps.keys.qiPaymentCode, evm: deps.keys.evm.address },
    launchId: deps.launch.launchId,
    bootedAt,
  }
}

/** What the agent runtime reports via GREMLIN_HOME/status.json (written by gremlin-mcp: packages/gremlin-mcp/src/status.ts). */
export interface RuntimeStatus {
  tier?: Pulse['tier']
  goals?: Pulse['goals']
  highlights?: string[]
  models?: string[]
  host?: string
  mining?: Pulse['mining']
}

export function buildPulse(state: EggState, keys: EggKeys, balances: Balances, now: Date, status: RuntimeStatus = {}): Pulse {
  const quaiKey = tokenKey({ symbol: 'QUAI', chainId: CHAIN.quai })
  return {
    kind: 'pulse',
    address: keys.evm.address,
    seq: state.pulseSeq + 1,
    at: now.toISOString(),
    // Tier, goals and highlights come from the runtime once it is running; the egg reports raw balances.
    tier: status.tier ?? 'normal',
    balances: Object.fromEntries(Object.entries(balances).map(([k, v]) => [k, v.toString()])),
    netWorthQuai: (balances[quaiKey] ?? 0n).toString(),
    runwayDays: 0,
    burnRate7dUsd: '0',
    revenue7dUsd: '0',
    revenueLifetimeUsd: '0',
    goals: status.goals ?? (state.config?.goals ?? []).map((goal) => ({ goal, progressPct: 0 })),
    highlights: status.highlights ?? (state.stage === 'initialized' ? ['Hatched.'] : []),
    ...(status.models ? { models: status.models } : {}),
    ...(status.host ? { host: status.host } : {}),
    ...(status.mining ? { mining: status.mining } : {}),
  }
}

async function readAll(deps: EggDeps): Promise<Balances> {
  return deps.balances.read({ quai: deps.keys.quai.address, evm: deps.keys.evm.address })
}

/** Advance the egg by at most one stage. Returns the new state (also persisted). */
export async function step(deps: EggDeps): Promise<EggState> {
  const now = deps.now()
  let state = deps.store.load() ?? initialState(now)

  switch (state.stage) {
    case 'booted': {
      await deps.board.announce(await signMessage(deps.keys.evm, announcement(deps, state.bootedAt)))
      state = record({ ...state, stage: 'announced' }, now, 'announced')
      break
    }
    case 'announced': {
      const signed = await deps.board.fetchConfig(deps.keys.evm.address)
      if (!signed) break
      // Verify independently: the board is not trusted with the egg's identity.
      const v = verifySignedConfig(signed, { maker: deps.launch.maker, configHash: deps.launch.configHash, gremlin: deps.keys.quai.address })
      if (!v.ok) {
        state = record(state, now, `rejected config: ${v.reason}`)
        break
      }
      // Private directions: the box must open with this egg's key and match the commitment the maker signed.
      if (v.config.privateDirections || signed.privateSealed) {
        const why = privateBoxProblem(v.config, signed) ?? (await privateText(deps, v.config, signed).then(() => '', (e: Error) => e.message))
        if (why) {
          state = record(state, now, `rejected config: ${why}`)
          break
        }
      }
      // Channel accounts: the box must open with this egg's key and match the commitment the maker signed.
      if (v.config.channelHandover || signed.channelsSealed) {
        const why = channelBoxProblem(v.config, signed) ?? (await channelHandover(deps, v.config, signed).then(() => '', (e: Error) => e.message))
        if (why) {
          state = record(state, now, `rejected config: ${why}`)
          break
        }
      }
      state = record({ ...state, stage: 'configured', config: v.config, signed }, now, 'configured')
      break
    }
    case 'configured': {
      if (!hasFunds(await readAll(deps))) break
      const signed = { ...state.signed!, message: { ...state.signed!.message, issuedAt: BigInt(state.signed!.message.issuedAt) } }
      await deps.onInitialized(state.config!, signed, await privateText(deps, state.config!, signed), await channelHandover(deps, state.config!, signed))
      state = record({ ...state, stage: 'initialized' }, now, 'initialized')
      break
    }
    case 'initialized':
    case 'hatched': {
      const due = !state.lastPulseAt || now.getTime() - new Date(state.lastPulseAt).getTime() >= (deps.pulseEveryMs ?? 60 * 60_000)
      if (!due) break
      const pulse = buildPulse(state, deps.keys, await readAll(deps), now, deps.readStatus?.() ?? {})
      await deps.board.postPulse(await signMessage(deps.keys.evm, pulse))
      state = { ...state, pulseSeq: pulse.seq, lastPulseAt: pulse.at }
      if (state.stage === 'initialized') state = record({ ...state, stage: 'hatched' }, now, 'hatched')
      break
    }
  }

  deps.store.save(state)
  return state
}

export const FUNDING_TOKEN_KEYS = FUNDING_TOKENS.map(tokenKey)
