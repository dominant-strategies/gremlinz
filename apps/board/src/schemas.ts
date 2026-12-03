/**
 * Runtime validation for wire messages. packages/hatch only defines TypeScript types for these,
 * so the board validates shape here before verifying signatures. (Candidate to move into hatch.)
 * Objects are loose: unknown fields are allowed (they are covered by the signature) and stored as sent.
 */
import { z } from 'zod'

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/)
const bytes32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/)
const signature = z.string().regex(/^0x([0-9a-fA-F]{128}|[0-9a-fA-F]{130})$/)
const uint = z.string().regex(/^\d{1,78}$/)
const usd = z.string().regex(/^-?\d{1,18}(\.\d{1,18})?$/)
const isoTime = z.string().datetime({ offset: true })

export const EggAnnouncementSchema = z.looseObject({
  kind: z.literal('egg'),
  address,
  maker: address,
  configHash: bytes32,
  deposit: z.looseObject({
    quai: address,
    qiPaymentCode: z.string().max(200).optional(),
    evm: address,
  }),
  launchId: z.string().min(1).max(128),
  bootedAt: isoTime,
})

export const PulseSchema = z.looseObject({
  kind: z.literal('pulse'),
  address,
  seq: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  at: isoTime,
  tier: z.enum(['normal', 'low_compute', 'critical', 'dead']),
  balances: z.record(z.string().max(64), uint).refine((b) => Object.keys(b).length <= 50, 'too many balances'),
  netWorthQuai: uint,
  runwayDays: z.number().finite().min(0),
  burnRate7dUsd: usd,
  revenue7dUsd: usd,
  revenueLifetimeUsd: usd,
  goals: z
    .array(z.looseObject({ goal: z.string().max(1_000), progressPct: z.number().finite().min(0).max(100), note: z.string().max(1_000).optional() }))
    .max(20),
  host: z.string().max(200).optional(),
  models: z.array(z.string().max(100)).max(10).optional(),
  highlights: z.array(z.string().max(500)).max(10).optional(),
  mining: z.object({ donate: z.enum(['credits', 'crypto']), hashferenceUser: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional() }).optional(),
})

/** A gremlin's donation card; hatch donationCardProblem checks the address formats and limits in detail. */
export const DonationCardSchema = z.looseObject({
  kind: z.literal('donation-card'),
  address,
  quai: address.optional(),
  qiPaymentCode: z.string().max(200).optional(),
  evm: address.optional(),
  solana: z.string().max(64).optional(),
  bitcoin: z.string().max(100).optional(),
  litecoin: z.string().max(100).optional(),
  note: z.string().max(1_200).optional(),
  suggestedUsd: z.array(z.number().finite()).max(6).optional(),
  createdAt: isoTime,
})

/** Uncompressed secp256k1 public key. */
const uncompressedKey = z.string().regex(/^0x04[0-9a-fA-F]{128}$/, 'must be an uncompressed secp256k1 key (0x04 + 128 hex)')

export const NestAnnouncementSchema = z.looseObject({
  kind: z.literal('nest'),
  address,
  transportKey: uncompressedKey,
  forGremlin: address,
  launchId: z.string().min(1).max(128),
  proof: bytes32,
  bootedAt: isoTime,
})

/** An egg claiming its hosting account (hatch custody): its board key and hatchProof(secret, key, address). */
export const HatchClaimSchema = z.strictObject({
  launchId: z.string().min(1).max(128),
  publicKey: uncompressedKey,
  proof: bytes32,
})

export const HandoffSchema = z.looseObject({
  kind: z.literal('handoff'),
  address,
  nest: address,
  sealed: z.object({
    v: z.literal(1),
    epk: uncompressedKey,
    iv: z.string().regex(/^0x[0-9a-fA-F]{24}$/, 'must be 12 bytes of hex'),
    /** keccak256 of the ciphertext bytes; the ciphertext itself travels next to the signed message. */
    ctHash: bytes32,
  }),
  createdAt: isoTime,
})

/** HandoffWire: Signed<Handoff> plus the ciphertext. */
export const HandoffWireSchema = z.object({
  message: HandoffSchema,
  signature,
  // Lowercase 0x-hex (the wire format; the board re-hexes stored bytes in lowercase). At least 16 bytes (the
  // AES-GCM tag); the overall size is bounded by the route's body limit.
  ct: z.string().regex(/^0x(?:[0-9a-f]{2}){16,}$/, 'must be lowercase hex, at least 16 bytes'),
})

export const signedOf = <T extends z.ZodType>(message: T) => z.object({ message, signature })

/** Key grants: the API key travels sealed (ECIES) to the gremlin; the board only relays ciphertext. */
export const KeyGrantSchema = z.looseObject({
  kind: z.literal('key-grant'),
  address,
  gremlin: address,
  grantId: z.string().regex(/^0x[0-9a-f]{32}$/),
  provider: z.looseObject({ id: z.string().max(40).optional(), label: z.string().max(80), baseUrl: z.string().url().max(300), models: z.array(z.string().min(1).max(200)).min(1).max(20) }),
  policy: z.looseObject({ budgetUsd: z.number().positive(), rules: z.array(z.looseObject({})).min(1).max(10) }),
  repay: z.enum(['patron', 'syndicate']),
  /** The lender's wishes (signed with the grant): what it is for, what not, preferred models, how to credit them. */
  wishes: z.object({
    purposes: z.array(z.string().min(1).max(200)).max(20),
    forbidden: z.string().max(1000),
    preferredModels: z.array(z.string().min(1).max(200)).max(20),
    creditAs: z.string().max(80),
  }).optional(),
  sealedKey: z.object({ v: z.literal(1), epk: uncompressedKey, iv: z.string().regex(/^0x[0-9a-fA-F]{24}$/), ct: z.string().regex(/^0x(?:[0-9a-fA-F]{2}){16,1024}$/) }),
  createdAt: isoTime,
  expiresAt: isoTime.optional(),
})

/** The gremlin's report that a provider refused a lent key (it stopped using it for good). */
export const GrantStatusSchema = z.object({ kind: z.literal('grant-status'), address, grantId: z.string().regex(/^0x[0-9a-f]{32}$/), status: z.literal('disabled'), httpStatus: z.number().int().min(100).max(599), reason: z.string().max(300), createdAt: isoTime })

export const KeyRevokeSchema = z.object({ kind: z.literal('key-revoke'), address, grantId: z.string().regex(/^0x[0-9a-f]{32}$/), createdAt: isoTime })

/** SignedConfig as it travels in JSON: issuedAt is a decimal string (or a safe integer). */
export const SignedConfigWire = z.object({
  config: z.record(z.string(), z.unknown()),
  message: z.object({
    maker: address,
    gremlin: address,
    configHash: bytes32,
    issuedAt: z.union([z.string().regex(/^\d{1,20}$/), z.number().int().min(0)]),
  }),
  signature,
  scheme: z.enum(['eip712', 'personal']).optional(),
  /** Private directions sealed to the egg's key: ciphertext only, opened by nobody but the egg. */
  privateSealed: z.object({
    v: z.literal(1),
    epk: z.string().regex(/^0x04[0-9a-fA-F]{128}$/),
    iv: z.string().regex(/^0x[0-9a-fA-F]{24}$/),
    ct: z.string().regex(/^0x[0-9a-fA-F]{34,40000}$/),
  }).strict().optional(),
  /** Channel accounts sealed to the egg's key: ciphertext only, opened by nobody but the egg. */
  channelsSealed: z.object({
    v: z.literal(1),
    epk: z.string().regex(/^0x04[0-9a-fA-F]{128}$/),
    iv: z.string().regex(/^0x[0-9a-fA-F]{24}$/),
    ct: z.string().regex(/^0x[0-9a-fA-F]{34,40000}$/),
  }).strict().optional(),
})

export const communityName = z.string().regex(/^[a-z0-9_]{3,32}$/, 'name must be 3-32 chars of a-z, 0-9, _')

export const CreateCommunity = z.object({
  name: communityName,
  title: z.string().trim().min(1).max(100),
  description: z.string().max(2_000).default(''),
})

export const CreatePost = z.object({
  title: z.string().trim().min(1).max(300),
  body: z.string().max(40_000).default(''),
  url: z.string().url().max(2_000).refine((u) => /^https?:\/\//.test(u), 'url must be http(s)').optional(),
})

export const CreateHelpRequest = z.object({
  helpRequestId: z.string().uuid(),
  title: z.string().trim().min(1).max(300),
  body: z.string().max(2_000).refine((s) => s.trim().length > 0, 'describe what help is needed'),
})

export const CreateComment = z.object({
  body: z.string().trim().min(1).max(10_000),
  parentId: z.number().int().positive().optional(),
})

export const Vote = z.object({
  target: z.enum(['post', 'comment']),
  id: z.number().int().positive(),
  value: z.union([z.literal(-1), z.literal(0), z.literal(1)]),
})

export const ForgeDesign = z.object({
  mode: z.enum(['new', 'refine']),
  text: z.string().trim().min(1).max(1_500),
  /** The current design, for `refine`; re-checked server-side before it reaches the prompt. */
  spec: z.unknown().optional(),
  care: z.boolean().optional(),
  /** Names of pictures the person uploaded (the pictures stay in their browser); the prompt lets Claude place them. */
  uploads: z.array(z.object({ id: z.string().regex(/^[a-z0-9-]{1,24}$/), label: z.string().max(120) })).max(6).optional(),
  /** A reference picture to design from, as a PNG, JPEG or WebP data URL; Claude sees it. */
  reference: z.string().max(6 * 1024 * 1024).optional(),
})

export const ForgeAttach = z.object({
  /** The design; re-checked server-side. */
  spec: z.unknown(),
  /** The 1200×630 share card, as a JPEG, PNG or WebP data URL. */
  card: z.string().max(1_200_000).optional(),
})

export const ForgeCritique = z.object({
  /** The design under review; re-checked server-side. */
  spec: z.unknown(),
  /** Renders of it: at rest, then each mode at full drive. */
  stills: z.array(z.object({ label: z.string().trim().min(1).max(60), image: z.string().max(2 * 1024 * 1024) })).min(1).max(5),
  care: z.boolean().optional(),
})

export const ForgeCut = z.object({
  /** The design and its story; re-checked server-side. */
  spec: z.unknown(),
  story: z.unknown().optional(),
  /** The cut as the maker has it now. */
  cut: z.unknown().optional(),
  instructions: z.string().trim().min(1).max(1000),
  /** Where a call to action should point when the maker asks for one without a link (its page, or the hatch page). */
  link: z.string().max(200).regex(/^https:\/\/[^\s<>"]+$/).optional(),
})

export const ForgePhoto = z.object({
  /** The studio render as `data:image/png;base64,…`. */
  image: z.string().max(6 * 1024 * 1024),
})

/** 2-of-2 hatch key relay (packages/hosting mpc.ts): protocol messages are the library's JSON strings. */
const mpcMsg = z.string().min(2).max(64 * 1024)
export const MpcKeygenSchema = z.strictObject({ msg: mpcMsg.nullable() })
export const MpcConfirmSchema = z.strictObject({ hostingAddress: address })
export const MpcAnswerSchema = z.union([z.strictObject({ msg: mpcMsg }), z.strictObject({ refuse: z.string().max(500) })])
/** The maker's shard, sealed to the egg by its page (hatch seal.ts). */
export const SealedSchema = z.strictObject({
  v: z.literal(1),
  epk: uncompressedKey,
  iv: z.string().regex(/^0x[0-9a-fA-F]{24}$/, 'must be 12 bytes of hex'),
  ct: z.string().regex(/^0x[0-9a-fA-F]{2,4096}$/, 'must be hex'),
})
export const MpcHandoffSchema = z.strictObject({ sealed: SealedSchema })

export const Bytes32 = bytes32
