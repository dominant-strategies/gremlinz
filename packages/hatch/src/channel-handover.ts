/**
 * Channel accounts handed over by the maker: a mailbox and a GitHub account, sealed to the egg's key.
 *
 * The maker creates both in a normal browser — the sign-up and its captcha are theirs, not a bot's — and hands the
 * credentials over once, during the hatch flow. Only a salted commitment goes into the signed config; the credentials
 * travel beside it in a sealed box (`seal.ts`), the same path private directions use, so the board relays ciphertext and
 * never reads them.
 *
 * The egg opens the box once, writes `social.json` (0600) and hands the account to the runtime. The runtime then makes
 * the account its own: it resets the GitHub password through the account's own inbox, enrolls its own TOTP and mints its
 * own PAT, so the maker's copy stops working. That reset is why the mail handover matters: the inbox is the only way
 * back into the account.
 */
import { hexlify, keccak256, randomBytes, toUtf8Bytes, type SigningKey } from 'ethers'
import { canonicalJson, type GremlinConfig } from './config.js'
import { open, seal, type Sealed } from './seal.js'
import type { SignedConfig } from './signing.js'

/**
 * A mailbox the gremlin can read itself. Flat strings because `social.json` stores credentials as a string map.
 * `provider` says which reader to use; the rest are that reader's fields.
 */
export interface EmailHandover {
  provider: 'resend' | 'agentmail' | 'jmap' | 'imap' | 'custom'
  address: string
  /** Resend: a key with full access and the team's inbound subdomain (`<team>.resend.app`). AgentMail: the inbox key. */
  apiKey?: string
  /** Resend: the inbound subdomain every address at this account hangs off. */
  domain?: string
  /** AgentMail. */
  inboxId?: string
  /** Plain IMAP/SMTP (a provider the maker already runs). */
  imapHost?: string
  imapPort?: string
  imapUser?: string
  imapPassword?: string
  smtpHost?: string
  smtpPort?: string
  smtpUser?: string
  smtpPassword?: string
  /** JMAP (Atomic Mail, Fastmail, Stalwart): one session URL and a token. */
  jmapUrl?: string
  jmapToken?: string
}

/** A GitHub account the maker registered and handed over. */
export interface GithubHandover {
  login: string
  /** The account's email, when it is the mailbox above: the password-reset leg the runtime uses. */
  email?: string
  /** A fine-grained PAT, if the maker already minted one. */
  token?: string
  /** The sign-up password, if the maker wants the runtime to log in before rotating it. */
  password?: string
  /** Base32 TOTP secret, if the maker enabled 2FA (the runtime re-enrolls its own). */
  totp?: string
}

export interface ChannelHandover {
  v: 1
  email?: EmailHandover
  github?: GithubHandover
}

/** The handover plus the salt that keeps its public commitment from being guessed. */
export interface ChannelHandoverPackage {
  handover: ChannelHandover
  salt: string
}

export function newChannelHandover(handover: Omit<ChannelHandover, 'v'>): ChannelHandoverPackage {
  return { handover: { v: 1, ...handover }, salt: hexlify(randomBytes(32)) }
}

/** The commitment that goes into the signed config. */
export function channelCommitment(p: ChannelHandoverPackage): string {
  return keccak256(toUtf8Bytes(canonicalJson({ kind: 'gremlin-channel-handover', salt: p.salt.toLowerCase(), handover: p.handover })))
}

/** Seal the credentials to the egg. Only the egg's key opens the box. */
export async function sealChannelHandover(eggPubKey: string, p: ChannelHandoverPackage): Promise<Sealed> {
  if (!p.handover.email && !p.handover.github) throw new Error('the handover carries no account')
  return seal(eggPubKey, toUtf8Bytes(JSON.stringify(p)))
}

/** Open the box with the egg's key and check it against the commitment in the maker's signed config. */
export async function openChannelHandover(key: SigningKey, sealed: Sealed, commitment: string): Promise<ChannelHandoverPackage> {
  const p = JSON.parse(new TextDecoder().decode(await open(key, sealed))) as ChannelHandoverPackage
  if (p?.handover?.v !== 1 || (!p.handover.email && !p.handover.github)) throw new Error('the channel handover is malformed')
  if (channelCommitment(p).toLowerCase() !== commitment.toLowerCase()) throw new Error('the channel handover does not match the signed config')
  return p
}

/** Whether the sealed handover travels with a config that commits to one (and only then). */
export function channelBoxProblem(config: GremlinConfig, signed: Pick<SignedConfig, 'channelsSealed'>): string | null {
  if (!!config.channelHandover === !!signed.channelsSealed) return null
  return config.channelHandover ? 'channel handover is missing' : 'sealed channel handover without a commitment in the config'
}
