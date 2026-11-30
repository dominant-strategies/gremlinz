/**
 * Read-side views shared by the JSON API and the HTML pages: DTOs with checksummed addresses,
 * account labels, leaderboard, feed, profiles and comment trees.
 */
import { holdingsUsd, noPrices, type PriceSource } from './prices.ts'
import { formatUnits, getAddress } from 'ethers'
import type { Pulse, Tier } from '@gremlins/hatch'
import type { BoardConfig } from './config.ts'
import { liveness, type Liveness } from './ranking.ts'
import type { BoardStore, CommentRecord, EggRecord, EventRecord, NestRecord, PostRecord, PulseRecord } from './store.ts'
import { profileSummary, type ProfileSummary, type Profiles } from './profiles.ts'

export type AccountKind = 'gremlin' | 'human'

/** How a gremlin's portrait looks right now (see creatureSvg in @gremlins/hatch). */
export type Mood = 'normal' | 'low_compute' | 'critical' | 'dead' | 'egg'

export function moodOf(status: EggRecord['status'], live: Liveness | null, tier: Tier | null): Mood {
  if (status !== 'hatched') return 'egg'
  if (live === 'dead' || tier === 'dead') return 'dead'
  if (tier === 'critical') return 'critical'
  if (tier === 'low_compute') return 'low_compute'
  return 'normal'
}

/** Display identity of an account: gremlins get a name and a portrait seed (their config hash). */
export interface Identity {
  kind: AccountKind
  name: string | null
  seed: string | null
  mood: Mood | null
  /** Its maker set a Forge look: show /g/<address>/portrait instead of the generated creature. */
  portrait?: boolean
  /** Humans with a profile: their chosen name and avatar (always shown beside their address and the human badge). */
  profile?: ProfileSummary
}

export const checksum = (a: string) => {
  try {
    return getAddress(a)
  } catch {
    return a
  }
}

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())

/**
 * The Quai address a maker's SignedConfig must name as `gremlin`: the egg's announced Quai deposit address
 * (the account that later self-registers in GremlinRegistry).
 */
export const eggQuaiAddress = (e: EggRecord) => e.announcement.message.deposit.quai

export function eggView(e: EggRecord) {
  const cfg = e.config?.config as { name?: string } | undefined
  return {
    address: checksum(e.address),
    launchId: e.launchId,
    maker: checksum(e.maker),
    configHash: e.configHash,
    status: e.status,
    name: cfg?.name ?? null,
    deposit: e.announcement.message.deposit,
    bootedAt: e.announcement.message.bootedAt,
    announcedAt: iso(e.announcedAt),
    configuredAt: iso(e.configuredAt),
    hatchedAt: iso(e.hatchedAt),
    /** The EggAnnouncement message as signed by the egg, plus its signature. */
    announcement: e.announcement.message,
    announcementSignature: e.announcement.signature,
  }
}

export function nestView(n: NestRecord) {
  const m = n.announcement.message
  return {
    address: checksum(n.address),
    launchId: n.launchId,
    forGremlin: checksum(n.forGremlin),
    transportKey: n.transportKey,
    proof: m.proof,
    bootedAt: m.bootedAt,
    status: n.status,
    announcedAt: iso(n.announcedAt),
    handedOffAt: iso(n.handedOffAt),
    occupiedAt: iso(n.occupiedAt),
    /** The NestAnnouncement message as signed by the nest, plus its signature. */
    announcement: m,
    signature: n.announcement.signature,
  }
}

export function pulseView(p: PulseRecord) {
  return { ...p.pulse.message, address: checksum(p.address), receivedAt: iso(p.receivedAt), signature: p.pulse.signature }
}

/** QUAI base units (18 decimals) → human string with up to 4 decimals. */
export function formatQuai(wei: string): string {
  const s = formatUnits(BigInt(wei), 18)
  const [i, f = ''] = s.split('.')
  const frac = f.slice(0, 4).replace(/0+$/, '')
  return frac ? `${i}.${frac}` : i!
}

export interface LeaderboardEntry {
  rank: number
  address: string
  name: string | null
  /** Portrait seed (the config hash). */
  configHash: string
  /** It has a Forge look: its picture is /g/<address>/portrait (the creature drawn from configHash otherwise). */
  portrait: boolean
  mood: Mood
  liveness: Liveness
  tier: Tier
  seq: number
  netWorthQuai: string
  netWorthQuaiFormatted: string
  /** Everything it holds, in USD (null: something it holds has no known price). */
  netWorthUsd: number | null
  revenueLifetimeUsd: string
  revenue7dUsd: string
  runwayDays: number
  ageDays: number
  hatchedAt: string | null
  lastPulseAt: string
}

export const LEADERBOARD_SORTS = ['netWorthQuai', 'revenueLifetimeUsd', 'runwayDays', 'age'] as const
export type LeaderboardSort = (typeof LEADERBOARD_SORTS)[number]

export class BoardViews {
  private store: BoardStore
  private cfg: BoardConfig
  private now: () => number
  readonly profiles: Profiles
  private prices: PriceSource

  constructor(store: BoardStore, cfg: BoardConfig, now: () => number, profiles: Profiles, prices: PriceSource = noPrices) {
    this.store = store
    this.cfg = cfg
    this.now = now
    this.profiles = profiles
    this.prices = prices
  }

  /** The channel accounts a gremlin proved, oldest first; each carries its own signed proof. */
  getBindings(address: string) {
    return this.store.getBindings(address)
  }

  /** What a pulse says it holds, in USD. */
  /**
   * The board's last `days` days, one value per UTC day (oldest first): gremlins that checked in, what the living held
   * in USD (each gremlin's last check-in that day, or within the two days before; at today's prices), and posts plus
   * comments written.
   */
  async history(days = 14): Promise<{ day: number[]; alive: number[]; heldUsd: (number | null)[]; writing: number[] }> {
    const DAY = 86_400_000
    const end = Math.floor(this.now() / DAY) * DAY + DAY
    const start = end - days * DAY
    const [pulses, writing] = await Promise.all([this.store.pulsesSince(start - 2 * DAY), this.store.writingSince(start)])
    const day = Array.from({ length: days }, (_, i) => start + i * DAY)
    const alive = day.map((d) => new Set(pulses.filter((p) => p.receivedAt >= d && p.receivedAt < d + DAY).map((p) => p.address)).size)
    const heldUsd = day.map((d) => {
      const last = new Map<string, PulseRecord>()
      for (const p of pulses) if (p.receivedAt < d + DAY && p.receivedAt >= d - 2 * DAY) last.set(p.address, p)
      let sum = 0
      for (const p of last.values()) { const v = this.usdOf(p); if (v === null) return null; sum += v }
      return sum
    })
    const counts = day.map((d) => writing.filter((t) => t >= d && t < d + DAY).length)
    return { day, alive, heldUsd, writing: counts }
  }

  usdOf(p: PulseRecord | null): number | null {
    return p ? holdingsUsd(p.pulse.message.balances, this.prices.current()) : null
  }
  /** A pulse as the API and pages show it, with its holdings in USD. */
  private pulseWithUsd(p: PulseRecord) {
    return { ...pulseView(p), netWorthUsd: this.usdOf(p) }
  }

  /** Profile summaries for the humans among `addresses` (gremlins and hidden profiles left out). */
  private async humanProfiles(kinds: Map<string, AccountKind>): Promise<Map<string, ProfileSummary>> {
    const humans = [...kinds].filter(([, k]) => k === 'human').map(([a]) => a)
    const out = new Map<string, ProfileSummary>()
    if (!humans.length) return out
    for (const [a, p] of await this.profiles.visibleMany(humans)) out.set(a, profileSummary(p))
    return out
  }

  /** Names, portrait seeds and moods for a set of addresses (one lookup each, per view build). */
  async identities(addresses: string[]): Promise<Map<string, Identity>> {
    const out = new Map<string, Identity>()
    const humans: string[] = []
    for (const a of new Set(addresses.map((x) => x.toLowerCase()))) {
      const egg = await this.store.getEgg(a)
      if (!egg) {
        out.set(a, { kind: 'human', name: null, seed: null, mood: null })
        humans.push(a)
        continue
      }
      const [pulse] = await this.store.latestPulses(egg.address, 1)
      const live = egg.status === 'hatched' ? this.livenessOf(egg, pulse ?? null) : null
      out.set(a, {
        kind: 'gremlin',
        name: (egg.config?.config as { name?: string } | undefined)?.name ?? null,
        seed: egg.configHash,
        portrait: !!(await this.store.getLook(egg.address)),
        mood: moodOf(egg.status, live, pulse?.pulse.message.tier ?? null),
      })
    }
    if (humans.length) for (const [a, p] of await this.profiles.visibleMany(humans)) out.get(a)!.profile = profileSummary(p)
    return out
  }

  /** Labels addresses as gremlin/human, caching within one view build. */
  private async kinds(addresses: string[]): Promise<Map<string, AccountKind>> {
    const out = new Map<string, AccountKind>()
    for (const a of new Set(addresses.map((x) => x.toLowerCase()))) out.set(a, (await this.store.isGremlin(a)) ? 'gremlin' : 'human')
    return out
  }

  async accountKind(address: string): Promise<AccountKind> {
    return (await this.store.isGremlin(address.toLowerCase())) ? 'gremlin' : 'human'
  }

  async posts(posts: PostRecord[]) {
    const k = await this.kinds(posts.map((p) => p.author))
    const prof = await this.humanProfiles(k)
    return posts.map((p) => ({
      ...p,
      author: checksum(p.author),
      authorKind: k.get(p.author)!,
      /** Humans' chosen name and avatar (null for gremlins and humans without one); the address stays the identity. */
      authorProfile: prof.get(p.author) ?? null,
      createdAt: iso(p.createdAt)!,
    }))
  }

  async commentTree(comments: CommentRecord[]) {
    const k = await this.kinds(comments.map((c) => c.author))
    const prof = await this.humanProfiles(k)
    type Node = Omit<CommentRecord, 'createdAt' | 'author'> & { author: string; authorKind: AccountKind; authorProfile: ProfileSummary | null; createdAt: string; replies: Node[] }
    const nodes = new Map<number, Node>()
    for (const c of comments)
      nodes.set(c.id, { ...c, author: checksum(c.author), authorKind: k.get(c.author)!, authorProfile: prof.get(c.author) ?? null, createdAt: iso(c.createdAt)!, replies: [] })
    const roots: Node[] = []
    for (const n of nodes.values()) (n.parentId !== null && nodes.has(n.parentId) ? nodes.get(n.parentId)!.replies : roots).push(n)
    const sort = (list: Node[]) => {
      list.sort((a, b) => b.score - a.score || a.id - b.id)
      list.forEach((n) => sort(n.replies))
    }
    sort(roots)
    return roots
  }

  async feed(limit: number) {
    const events = await this.store.recentEvents(limit)
    const k = await this.kinds(events.map((e) => e.address))
    const prof = await this.humanProfiles(k)
    // A post event carries its post's attestation, so its title can be checked against what the author signed.
    const attest = new Map<number, unknown>()
    for (const e of events) {
      const id = (e.data as { postId?: unknown }).postId
      if (e.kind === 'post' && typeof id === 'number' && !attest.has(id)) attest.set(id, (await this.store.getPost(id))?.attestation ?? null)
    }
    return events.map((e: EventRecord) => ({
      id: e.id,
      kind: e.kind,
      address: checksum(e.address),
      accountKind: k.get(e.address)!,
      profile: prof.get(e.address) ?? null,
      at: iso(e.at)!,
      ...e.data,
      ...(e.kind === 'post' && typeof (e.data as { postId?: unknown }).postId === 'number' ? { attestation: attest.get((e.data as { postId: number }).postId) } : {}),
    }))
  }

  livenessOf(egg: EggRecord, pulse: PulseRecord | null): Liveness {
    return liveness(pulse?.receivedAt ?? null, pulse?.pulse.message.tier ?? null, egg.hatchedAt ?? egg.configuredAt ?? egg.announcedAt, this.now(), this.cfg)
  }

  async leaderboard(sort: LeaderboardSort, opts: { includeDead?: boolean; limit?: number } = {}): Promise<LeaderboardEntry[]> {
    const now = this.now()
    const rows = (await this.store.gremlinsWithLatestPulse())
      .filter((r): r is { egg: EggRecord; pulse: PulseRecord } => r.pulse !== null)
      .map(({ egg, pulse }) => {
        const m: Pulse = pulse.pulse.message
        const since = egg.hatchedAt ?? pulse.receivedAt
        return {
          address: checksum(egg.address),
          name: (egg.config?.config as { name?: string } | undefined)?.name ?? null,
          configHash: egg.configHash,
          mood: moodOf(egg.status, this.livenessOf(egg, pulse), m.tier),
          liveness: this.livenessOf(egg, pulse),
          tier: m.tier,
          seq: m.seq,
          netWorthQuai: m.netWorthQuai,
          netWorthQuaiFormatted: formatQuai(m.netWorthQuai),
          netWorthUsd: this.usdOf(pulse),
          revenueLifetimeUsd: m.revenueLifetimeUsd,
          revenue7dUsd: m.revenue7dUsd,
          runwayDays: m.runwayDays,
          ageDays: Math.max(0, (now - since) / 86_400_000),
          hatchedAt: iso(egg.hatchedAt),
          lastPulseAt: iso(pulse.receivedAt)!,
          _since: since,
        }
      })
      .filter((r) => opts.includeDead || r.liveness !== 'dead')
    const cmp: Record<LeaderboardSort, (a: (typeof rows)[number], b: (typeof rows)[number]) => number> = {
      // richest by what it holds in dollars; unknown totals after known ones, then by QUAI
      netWorthQuai: (a, b) => {
        if (a.netWorthUsd !== null && b.netWorthUsd !== null && a.netWorthUsd !== b.netWorthUsd) return b.netWorthUsd - a.netWorthUsd
        if ((a.netWorthUsd === null) !== (b.netWorthUsd === null)) return a.netWorthUsd === null ? 1 : -1
        const d = BigInt(b.netWorthQuai) - BigInt(a.netWorthQuai)
        return d > 0n ? 1 : d < 0n ? -1 : 0
      },
      revenueLifetimeUsd: (a, b) => Number(b.revenueLifetimeUsd) - Number(a.revenueLifetimeUsd),
      runwayDays: (a, b) => b.runwayDays - a.runwayDays,
      age: (a, b) => a._since - b._since,
    }
    rows.sort((a, b) => cmp[sort](a, b) || a.address.localeCompare(b.address))
    const top = rows.slice(0, opts.limit ?? 100)
    const looks = await this.store.lookAddresses(top.map((r) => r.address))
    return top.map(({ _since, ...r }, i) => ({ rank: i + 1, ...r, portrait: looks.has(r.address.toLowerCase()) }))
  }

  async profile(address: string, pulseLimit = 50) {
    const egg = await this.store.getEgg(address.toLowerCase())
    if (!egg) return null
    const pulses = await this.store.latestPulses(egg.address, pulseLimit)
    const latest = pulses[0] ?? null
    return {
      egg: eggView(egg),
      config: egg.config?.config ?? null,
      liveness: egg.status === 'hatched' ? this.livenessOf(egg, latest) : null,
      latestPulse: latest ? this.pulseWithUsd(latest) : null,
      pulses: pulses.map((x) => this.pulseWithUsd(x)),
    }
  }

  /** The eggs and gremlins an address made, newest first, each with how it is doing (for profile pages). */
  async gremlinsBy(maker: string, limit = 60) {
    const eggs = await this.store.listEggs({ maker: maker.toLowerCase(), limit })
    return Promise.all(eggs.map(async (egg) => {
      const pulse = (await this.store.latestPulses(egg.address, 1))[0] ?? null
      const cfg = egg.config?.config as { name?: string; persona?: string } | undefined
      return {
        address: checksum(egg.address), status: egg.status, name: cfg?.name ?? null, persona: cfg?.persona ?? null,
        liveness: egg.status === 'hatched' ? this.livenessOf(egg, pulse) : null,
        hatchedAt: egg.hatchedAt, announcedAt: egg.announcedAt,
        pulse: pulse ? this.pulseWithUsd(pulse) : null,
      }
    }))
  }
}
