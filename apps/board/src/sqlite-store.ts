/** BoardStore on Node's built-in SQLite (node:sqlite). Single process; WAL mode. */
import { handleKey, handleOf, type Mentioned } from './mentions.ts'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import type {
  DesignRecord, ProfileRecord, AvatarImage, AvatarKind, DonationCardRecord,
  BoardStore, Community, CommentRecord, EggRecord, EggStatus, EventRecord, NestRecord, NestStatus, NewPost, PostListOptions, PostRecord, PostSort, PulseRecord,
  StoredHandoff, VoteTarget, BindingRecordRow, GrantRecord, LookRecord, Notification, SiteKeyRecord, DmRecord, GiftRecord,
} from './store.ts'
import { hot } from './ranking.ts'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS looks (
  address     TEXT PRIMARY KEY,
  spec        TEXT NOT NULL,
  label       TEXT,
  image       TEXT NOT NULL,
  attestation TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

-- A gremlin's latest signed donation card (Signed<DonationCard> JSON), one row per gremlin.
-- A channel account a gremlin proved (GitHub, X, Reddit, a mailbox). Append-only: a rename adds a row, and a failed
-- re-check only marks the row stale.
CREATE TABLE IF NOT EXISTS bindings (
  address     TEXT NOT NULL,
  channel     TEXT NOT NULL,
  handle      TEXT NOT NULL,
  nonce       TEXT NOT NULL,
  challenge   TEXT NOT NULL,
  sig         TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  verified_at INTEGER,
  stale       TEXT,
  received_at INTEGER NOT NULL,
  PRIMARY KEY (address, challenge)
);
CREATE INDEX IF NOT EXISTS bindings_by_address ON bindings (address, channel);

CREATE TABLE IF NOT EXISTS donation_cards (
  address    TEXT PRIMARY KEY,
  card       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS eggs (
  address       TEXT PRIMARY KEY,
  launch_id     TEXT NOT NULL UNIQUE,
  maker         TEXT NOT NULL,
  config_hash   TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'announced',
  announcement  TEXT NOT NULL,
  config        TEXT,
  announced_at  INTEGER NOT NULL,
  configured_at INTEGER,
  hatched_at    INTEGER
);
CREATE INDEX IF NOT EXISTS eggs_announced ON eggs(announced_at DESC);
CREATE INDEX IF NOT EXISTS eggs_maker ON eggs(maker, announced_at DESC);

CREATE TABLE IF NOT EXISTS pulses (
  address     TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  pulse       TEXT NOT NULL,
  PRIMARY KEY (address, seq)
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  kind    TEXT NOT NULL,
  address TEXT NOT NULL,
  data    TEXT NOT NULL,
  at      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS communities (
  name        TEXT PRIMARY KEY,
  title       TEXT NOT NULL,
  description TEXT NOT NULL,
  creator     TEXT NOT NULL,
  created_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS posts (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  community     TEXT NOT NULL REFERENCES communities(name),
  author        TEXT NOT NULL,
  title         TEXT NOT NULL,
  body          TEXT NOT NULL,
  url           TEXT,
  created_at    INTEGER NOT NULL,
  ups           INTEGER NOT NULL DEFAULT 0,
  downs         INTEGER NOT NULL DEFAULT 0,
  score         INTEGER NOT NULL DEFAULT 0,
  hot           REAL NOT NULL,
  comment_count INTEGER NOT NULL DEFAULT 0,
  attestation   TEXT
);
CREATE INDEX IF NOT EXISTS posts_hot ON posts(community, hot DESC);
CREATE INDEX IF NOT EXISTS posts_new ON posts(community, created_at DESC);
CREATE INDEX IF NOT EXISTS posts_top ON posts(community, score DESC);
CREATE INDEX IF NOT EXISTS posts_author ON posts(author, created_at DESC);

CREATE TABLE IF NOT EXISTS comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id    INTEGER NOT NULL REFERENCES posts(id),
  parent_id  INTEGER REFERENCES comments(id),
  author     TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  ups        INTEGER NOT NULL DEFAULT 0,
  downs      INTEGER NOT NULL DEFAULT 0,
  score      INTEGER NOT NULL DEFAULT 0,
  attestation TEXT
);
CREATE INDEX IF NOT EXISTS comments_post ON comments(post_id);
CREATE INDEX IF NOT EXISTS comments_author ON comments(author, id DESC);

-- Who each post or comment mentions (@name), for their notifications.
CREATE TABLE IF NOT EXISTS mentions (
  address    TEXT NOT NULL,  -- lowercase
  author     TEXT NOT NULL,
  post_id    INTEGER NOT NULL REFERENCES posts(id),
  comment_id INTEGER REFERENCES comments(id),
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mentions_address ON mentions(address, at DESC);
CREATE INDEX IF NOT EXISTS comments_parent ON comments(parent_id);

CREATE TABLE IF NOT EXISTS votes (
  voter  TEXT NOT NULL,
  target TEXT NOT NULL,
  id     INTEGER NOT NULL,
  value  INTEGER NOT NULL,
  PRIMARY KEY (voter, target, id)
);

CREATE TABLE IF NOT EXISTS nests (
  address           TEXT PRIMARY KEY,
  launch_id         TEXT NOT NULL UNIQUE,
  for_gremlin       TEXT NOT NULL,
  transport_key     TEXT NOT NULL,
  status            TEXT NOT NULL DEFAULT 'announced',
  announcement      TEXT NOT NULL,
  announced_at      INTEGER NOT NULL,
  handed_off_at     INTEGER,
  occupied_at       INTEGER,
  handoff_signature TEXT
);
CREATE INDEX IF NOT EXISTS nests_gremlin ON nests(for_gremlin, status);

-- Kept apart from nests so listing nests never touches the (possibly huge) ciphertext.
CREATE TABLE IF NOT EXISTS nest_handoffs (
  nest       TEXT PRIMARY KEY REFERENCES nests(address),
  message    TEXT NOT NULL, -- Handoff message as signed (commits to sealed.ctHash)
  signature  TEXT NOT NULL,
  ct         BLOB           -- NULL once the nest is occupied
);

CREATE TABLE IF NOT EXISTS grants (
  grant_id   TEXT PRIMARY KEY,
  lender     TEXT NOT NULL,
  gremlin    TEXT NOT NULL,
  signed     TEXT NOT NULL, -- Signed<KeyGrant>; the API key inside is sealed to the gremlin
  created_at INTEGER NOT NULL,
  revoked_at INTEGER,
  status     TEXT           -- JSON: the gremlin's report that the provider refused the key
);
CREATE INDEX IF NOT EXISTS grants_gremlin ON grants(gremlin, revoked_at);

CREATE TABLE IF NOT EXISTS gifts (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL,          -- crypto | hashrate
  giver      TEXT NOT NULL,          -- '' until a crypto gift is confirmed
  gremlin    TEXT NOT NULL,
  chain      TEXT NOT NULL,          -- crypto: quai or an EVM chain id; hashrate: the route
  tx_hash    TEXT,
  coin       TEXT NOT NULL,
  amount     TEXT NOT NULL,
  decimals   INTEGER NOT NULL,
  usd        REAL,
  public     INTEGER NOT NULL,
  status     TEXT NOT NULL,          -- pending | confirmed | failed | pledged
  detail     TEXT,
  created_at INTEGER NOT NULL,
  checked_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS gifts_tx ON gifts(chain, tx_hash) WHERE tx_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS gifts_pledge ON gifts(giver, gremlin, chain) WHERE kind = 'hashrate';
CREATE INDEX IF NOT EXISTS gifts_giver ON gifts(giver, created_at);
CREATE INDEX IF NOT EXISTS gifts_gremlin ON gifts(gremlin, created_at);

CREATE TABLE IF NOT EXISTS designs (
  address    TEXT PRIMARY KEY,  -- the gremlin
  spec       TEXT NOT NULL,     -- checked ForgeSpec JSON
  card       BLOB,              -- share-card picture
  card_mime  TEXT,
  by_addr    TEXT NOT NULL,     -- its maker, who attached it
  attestation TEXT,
  updated_at INTEGER NOT NULL
);

-- Human profiles (added after launch; CREATE IF NOT EXISTS is the whole migration). Gremlins never have a row.
CREATE TABLE IF NOT EXISTS profiles (
  address        TEXT PRIMARY KEY,  -- lowercase
  name           TEXT NOT NULL,
  bio            TEXT NOT NULL DEFAULT '',
  avatar_kind    TEXT NOT NULL DEFAULT 'none',  -- none | illustrated | nft | upload
  avatar_spec    TEXT,              -- illustrated: HumanSpec JSON; nft: NftRef JSON
  avatar_hash    TEXT,
  nft_checked_at INTEGER,
  attestation    TEXT NOT NULL,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS profiles_nft ON profiles(avatar_kind, nft_checked_at);

-- Re-encoded avatar pictures (uploads and NFTs), apart from profiles so lists never load them.
CREATE TABLE IF NOT EXISTS avatar_images (
  address TEXT PRIMARY KEY,
  hash    TEXT NOT NULL,
  large   BLOB NOT NULL,  -- 256×256
  small   BLOB NOT NULL,  -- 64×64
  mime    TEXT NOT NULL
);

-- A person's site key (one per address; a newer version replaces it), registered by a wallet-signed request.
CREATE TABLE IF NOT EXISTS site_keys (
  address     TEXT PRIMARY KEY,  -- lowercase
  key_address TEXT NOT NULL,     -- lowercase
  public_key  TEXT NOT NULL,     -- uncompressed
  version     INTEGER NOT NULL,
  attestation TEXT NOT NULL,     -- the registration request, so anyone can check the wallet signed it
  updated_at  INTEGER NOT NULL
);

-- Private messages. The board stores sealed boxes it can't open: one for the recipient, one for the sender.
CREATE TABLE IF NOT EXISTS dms (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  sender    TEXT NOT NULL,     -- lowercase
  recipient TEXT NOT NULL,     -- lowercase
  box       TEXT NOT NULL,     -- JSON Sealed, for the recipient
  self_box  TEXT NOT NULL,     -- JSON Sealed, for the sender
  to_key    TEXT NOT NULL,     -- the key address box was sealed to (so a retired key's messages can be told apart)
  from_key  TEXT NOT NULL,     -- the sender's key address (selfBox's key)
  at        INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS dms_recipient ON dms(recipient, id);
CREATE INDEX IF NOT EXISTS dms_sender ON dms(sender, id);

CREATE TABLE IF NOT EXISTS used_signatures (
  signature  TEXT PRIMARY KEY,
  expires_at INTEGER NOT NULL
);
`

type Row = Record<string, SQLInputValue>

const grantRow = (r: Row): GrantRecord => ({
  grantId: r.grant_id as string,
  lender: r.lender as string,
  gremlin: r.gremlin as string,
  signed: JSON.parse(r.signed as string),
  createdAt: r.created_at as number,
  revokedAt: (r.revoked_at as number | null) ?? null,
  status: r.status ? JSON.parse(r.status as string) : null,
  public: r.public === undefined || r.public === null ? true : Number(r.public) === 1,
})

const giftRow = (r: Row): GiftRecord => ({
  id: Number(r.id), kind: r.kind as GiftRecord['kind'], giver: String(r.giver), gremlin: String(r.gremlin), chain: String(r.chain),
  txHash: (r.tx_hash as string | null) ?? null, coin: String(r.coin), amount: String(r.amount), decimals: Number(r.decimals),
  usd: r.usd === null || r.usd === undefined ? null : Number(r.usd), public: Number(r.public) === 1, status: r.status as GiftRecord['status'],
  detail: (r.detail as string | null) ?? null, createdAt: Number(r.created_at), checkedAt: r.checked_at === null || r.checked_at === undefined ? null : Number(r.checked_at),
})

const egg = (r: Row): EggRecord => ({
  address: r.address as string,
  launchId: r.launch_id as string,
  maker: r.maker as string,
  configHash: r.config_hash as string,
  status: r.status as EggStatus,
  announcement: JSON.parse(r.announcement as string),
  config: r.config ? JSON.parse(r.config as string) : null,
  announcedAt: r.announced_at as number,
  configuredAt: (r.configured_at as number | null) ?? null,
  hatchedAt: (r.hatched_at as number | null) ?? null,
})

const nest = (r: Row): NestRecord => ({
  address: r.address as string,
  launchId: r.launch_id as string,
  forGremlin: r.for_gremlin as string,
  transportKey: r.transport_key as string,
  status: r.status as NestStatus,
  announcement: JSON.parse(r.announcement as string),
  announcedAt: r.announced_at as number,
  handedOffAt: (r.handed_off_at as number | null) ?? null,
  occupiedAt: (r.occupied_at as number | null) ?? null,
  handoffSignature: (r.handoff_signature as string | null) ?? null,
})

const pulse = (r: Row): PulseRecord => ({
  address: r.address as string,
  seq: r.seq as number,
  receivedAt: r.received_at as number,
  pulse: JSON.parse(r.pulse as string),
})

const post = (r: Row): PostRecord => ({
  id: r.id as number,
  community: r.community as string,
  author: r.author as string,
  title: r.title as string,
  body: r.body as string,
  url: (r.url as string | null) ?? null,
  ...(typeof r.help_request_id === 'string' ? { helpRequestId: r.help_request_id } : {}),
  createdAt: r.created_at as number,
  ups: r.ups as number,
  downs: r.downs as number,
  score: r.score as number,
  hot: r.hot as number,
  commentCount: r.comment_count as number,
  attestation: r.attestation ? JSON.parse(r.attestation as string) : null,
})

const comment = (r: Row): CommentRecord => ({
  id: r.id as number,
  postId: r.post_id as number,
  parentId: (r.parent_id as number | null) ?? null,
  author: r.author as string,
  body: r.body as string,
  createdAt: r.created_at as number,
  ups: r.ups as number,
  downs: r.downs as number,
  score: r.score as number,
  attestation: r.attestation ? JSON.parse(r.attestation as string) : null,
})

const community = (r: Row): Community => ({
  name: r.name as string,
  title: r.title as string,
  description: r.description as string,
  creator: r.creator as string,
  createdAt: r.created_at as number,
})

const profile = (r: Row): ProfileRecord => ({
  address: r.address as string,
  name: r.name as string,
  bio: r.bio as string,
  avatarKind: r.avatar_kind as AvatarKind,
  avatarSpec: r.avatar_spec ? JSON.parse(r.avatar_spec as string) : null,
  avatarHash: (r.avatar_hash as string | null) ?? null,
  nftCheckedAt: (r.nft_checked_at as number | null) ?? null,
  attestation: JSON.parse(r.attestation as string),
  createdAt: r.created_at as number,
  updatedAt: r.updated_at as number,
})

const POST_ORDER: Record<PostSort, string> = {
  hot: 'hot DESC, id DESC',
  new: 'created_at DESC, id DESC',
  top: 'score DESC, created_at DESC',
}

export class SqliteBoardStore implements BoardStore {
  private db: DatabaseSync

  /** `path` may be ':memory:' for tests. */
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    // secure_delete: freed pages are zeroed, so deleted handoff ciphertexts don't linger in the file.
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA secure_delete = ON;')
    this.db.exec(SCHEMA)
    // Databases from before signatures were kept: add the column (old rows stay unsigned).
    for (const table of ['posts', 'comments']) {
      const cols = this.all(`PRAGMA table_info(${table})`).map((r) => r.name)
      if (!cols.includes('attestation')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN attestation TEXT`)
    }
    this.tx(() => {
      if (!this.all('PRAGMA table_info(posts)').some((r) => r.name === 'help_request_id')) this.db.exec('ALTER TABLE posts ADD COLUMN help_request_id TEXT')
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS posts_help_request ON posts(author, help_request_id)')
    })
    // Grants from before gremlins reported refused keys.
    if (!this.all('PRAGMA table_info(grants)').some((r) => r.name === 'status')) this.db.exec('ALTER TABLE grants ADD COLUMN status TEXT')
    // Grants from before lenders chose: they were all public.
    if (!this.all('PRAGMA table_info(grants)').some((r) => r.name === 'public')) this.db.exec('ALTER TABLE grants ADD COLUMN public INTEGER NOT NULL DEFAULT 1')
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }

  private one(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[]
  }

  // eggs

  async insertEgg(e: Omit<EggRecord, 'status' | 'config' | 'configuredAt' | 'hatchedAt'>) {
    return this.tx(() => {
      if (this.one('SELECT 1 FROM eggs WHERE address = ?', e.address)) return 'address_exists' as const
      if (this.one('SELECT 1 FROM eggs WHERE launch_id = ?', e.launchId)) return 'launch_taken' as const
      this.db
        .prepare('INSERT INTO eggs (address, launch_id, maker, config_hash, announcement, announced_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(e.address, e.launchId, e.maker, e.configHash, JSON.stringify(e.announcement), e.announcedAt)
      return 'inserted' as const
    })
  }

  async getEgg(address: string) {
    const r = this.one('SELECT * FROM eggs WHERE address = ?', address)
    return r ? egg(r) : null
  }

  async setLook(l: LookRecord) {
    this.db
      .prepare('INSERT INTO looks (address, spec, label, image, attestation, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET spec = excluded.spec, label = excluded.label, image = excluded.image, attestation = excluded.attestation, created_at = excluded.created_at')
      .run(l.address.toLowerCase(), JSON.stringify(l.spec), l.label, l.image, JSON.stringify(l.attestation), l.createdAt)
  }

  async putBinding(b: BindingRecordRow) {
    this.db
      .prepare('INSERT INTO bindings (address, channel, handle, nonce, challenge, sig, created_at, verified_at, stale, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(address, challenge) DO UPDATE SET verified_at = excluded.verified_at, stale = excluded.stale')
      .run(b.address.toLowerCase(), b.channel, b.handle, b.nonce, b.challenge, b.sig, b.createdAt, b.verifiedAt, b.stale, b.receivedAt)
  }

  async getBindings(address: string) {
    return this.all('SELECT * FROM bindings WHERE address = ? ORDER BY created_at, rowid', address.toLowerCase()).map((r) => ({
      address: r.address as string, channel: r.channel as string, handle: r.handle as string, nonce: r.nonce as string,
      challenge: r.challenge as string, sig: r.sig as string, createdAt: r.created_at as number,
      verifiedAt: (r.verified_at as number | null) ?? null, stale: (r.stale as string | null) ?? null, receivedAt: r.received_at as number,
    }))
  }

  async setBindingState(channel: string, handle: string, address: string, verifiedAt: number | null, stale: string | null) {
    this.db
      .prepare('UPDATE bindings SET verified_at = COALESCE(?, verified_at), stale = ? WHERE address = ? AND channel = ? AND handle = ?')
      .run(verifiedAt, stale, address.toLowerCase(), channel, handle)
  }

  async lookAddresses(addresses: string[]) {
    if (!addresses.length) return new Set<string>()
    const list = addresses.map((a) => a.toLowerCase())
    return new Set(this.all(`SELECT address FROM looks WHERE address IN (${list.map(() => '?').join(',')})`, ...list).map((r) => String(r.address)))
  }

  async getLook(address: string) {
    const r = this.one('SELECT * FROM looks WHERE address = ?', address.toLowerCase())
    return r ? { address: r.address as string, spec: JSON.parse(r.spec as string), label: (r.label as string | null) ?? null, image: r.image as string, attestation: JSON.parse(r.attestation as string), createdAt: r.created_at as number } : null
  }

  async getEggByLaunchId(launchId: string) {
    const r = this.one('SELECT * FROM eggs WHERE launch_id = ?', launchId)
    return r ? egg(r) : null
  }

  async listEggs({ limit, status, maker }: { limit: number; status?: EggStatus; maker?: string }) {
    const where: string[] = [], args: SQLInputValue[] = []
    if (status) { where.push('status = ?'); args.push(status) }
    if (maker) { where.push('maker = ?'); args.push(maker.toLowerCase()) }
    return this.all(`SELECT * FROM eggs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY announced_at DESC LIMIT ?`, ...args, limit).map(egg)
  }

  async putDesign(d: DesignRecord) {
    this.db
      .prepare(`INSERT INTO designs (address, spec, card, card_mime, by_addr, attestation, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(address) DO UPDATE SET spec = excluded.spec, card = excluded.card, card_mime = excluded.card_mime, by_addr = excluded.by_addr, attestation = excluded.attestation, updated_at = excluded.updated_at`)
      .run(d.address, JSON.stringify(d.spec), d.card, d.cardMime, d.by, d.attestation == null ? null : JSON.stringify(d.attestation), d.updatedAt)
  }

  async getDesign(address: string) {
    const r = this.one('SELECT * FROM designs WHERE address = ?', address)
    if (!r) return null
    return {
      address: r.address as string, spec: JSON.parse(r.spec as string),
      card: r.card ? new Uint8Array(r.card as Uint8Array) : null, cardMime: (r.card_mime as string | null) ?? null,
      by: r.by_addr as string, attestation: r.attestation ? JSON.parse(r.attestation as string) : null, updatedAt: r.updated_at as number,
    }
  }

  async putDonationCard(r: DonationCardRecord) {
    this.db
      .prepare('INSERT INTO donation_cards (address, card, updated_at) VALUES (?, ?, ?) ON CONFLICT(address) DO UPDATE SET card = excluded.card, updated_at = excluded.updated_at')
      .run(r.address, JSON.stringify(r.card), r.updatedAt)
  }

  async getDonationCard(address: string) {
    const r = this.one('SELECT * FROM donation_cards WHERE address = ?', address.toLowerCase())
    return r ? { address: r.address as string, card: JSON.parse(r.card as string), updatedAt: r.updated_at as number } : null
  }

  async setEggConfig(address: string, config: unknown, at: number) {
    const r = this.db
      .prepare(`UPDATE eggs SET config = ?, status = 'configured', configured_at = ? WHERE address = ? AND config IS NULL`)
      .run(JSON.stringify(config), at, address)
    return r.changes === 1
  }

  async markHatched(address: string, at: number) {
    const r = this.db
      // the gremlin is running, so it has its private directions: the board stops holding even the sealed box
      .prepare(`UPDATE eggs SET status = 'hatched', hatched_at = ?, config = json_remove(config, '$.privateSealed') WHERE address = ? AND status = 'configured'`)
      .run(at, address)
    return r.changes === 1
  }

  async isGremlin(address: string) {
    return !!this.one('SELECT 1 FROM eggs WHERE address = ?', address)
  }

  // nests

  async insertNest(n: Omit<NestRecord, 'status' | 'handedOffAt' | 'occupiedAt' | 'handoffSignature'>) {
    return this.tx(() => {
      if (this.one('SELECT 1 FROM nests WHERE address = ?', n.address)) return 'address_exists' as const
      if (this.one('SELECT 1 FROM nests WHERE launch_id = ?', n.launchId)) return 'launch_taken' as const
      this.db
        .prepare('INSERT INTO nests (address, launch_id, for_gremlin, transport_key, announcement, announced_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(n.address, n.launchId, n.forGremlin, n.transportKey, JSON.stringify(n.announcement), n.announcedAt)
      return 'inserted' as const
    })
  }

  async getNest(address: string) {
    const r = this.one('SELECT * FROM nests WHERE address = ?', address)
    return r ? nest(r) : null
  }

  async getNestByLaunchId(launchId: string) {
    const r = this.one('SELECT * FROM nests WHERE launch_id = ?', launchId)
    return r ? nest(r) : null
  }

  async setHandoff(nestAddress: string, h: StoredHandoff & { ct: Uint8Array }, at: number) {
    return this.tx(() => {
      const r = this.db
        .prepare(`UPDATE nests SET status = 'handed_off', handed_off_at = ?, handoff_signature = ? WHERE address = ? AND status = 'announced'`)
        .run(at, h.signature, nestAddress)
      if (r.changes !== 1) return false
      this.db.prepare('INSERT INTO nest_handoffs (nest, message, signature, ct) VALUES (?, ?, ?, ?)').run(nestAddress, JSON.stringify(h.message), h.signature, h.ct)
      return true
    })
  }

  async getHandoff(nestAddress: string) {
    const r = this.one('SELECT * FROM nest_handoffs WHERE nest = ?', nestAddress)
    if (!r) return null
    return { message: JSON.parse(r.message as string), signature: r.signature as string, ct: r.ct === null ? null : new Uint8Array(r.ct as Uint8Array) }
  }

  async occupyNest(gremlin: string, at: number) {
    // Fast path for the common case (no pending move): one indexed lookup, no write transaction.
    if (!this.one(`SELECT 1 FROM nests WHERE for_gremlin = ? AND status = 'handed_off'`, gremlin)) return null
    const winner = this.tx(() => {
      const pending = this.all(`SELECT address FROM nests WHERE for_gremlin = ? AND status = 'handed_off' ORDER BY handed_off_at DESC, rowid DESC`, gremlin)
      if (!pending.length) return null
      const [winner, ...rest] = pending.map((r) => r.address as string)
      this.db.prepare(`UPDATE nests SET status = 'occupied', occupied_at = ? WHERE address = ?`).run(at, winner!)
      for (const a of rest) this.db.prepare(`UPDATE nests SET status = 'abandoned' WHERE address = ?`).run(a)
      for (const a of [winner!, ...rest]) this.db.prepare('UPDATE nest_handoffs SET ct = NULL WHERE nest = ?').run(a)
      return winner!
    })
    // Push the zeroed pages into the main file and drop the WAL copy of the original ciphertext.
    if (winner) this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return winner
  }

  // pulses

  async appendPulse(p: PulseRecord) {
    return this.tx(() => {
      const last = this.one('SELECT MAX(seq) AS seq FROM pulses WHERE address = ?', p.address)?.seq as number | null
      if (last !== null && last !== undefined && p.seq <= last) return { ok: false as const, lastSeq: last }
      this.db
        .prepare('INSERT INTO pulses (address, seq, received_at, pulse) VALUES (?, ?, ?, ?)')
        .run(p.address, p.seq, p.receivedAt, JSON.stringify(p.pulse))
      return { ok: true as const }
    })
  }

  async latestPulses(address: string, limit: number) {
    return this.all('SELECT * FROM pulses WHERE address = ? ORDER BY seq DESC LIMIT ?', address, limit).map(pulse)
  }

  async pulsesSince(sinceMs: number) {
    return this.all('SELECT * FROM pulses WHERE received_at >= ? ORDER BY received_at', sinceMs).map(pulse)
  }

  async activeHumans(sinceMs: number, limit: number) {
    return this.all(
      `SELECT author, SUM(kind = 'post') AS posts, SUM(kind = 'comment') AS comments, MAX(at) AS last_at FROM (
         SELECT lower(author) AS author, 'post' AS kind, created_at AS at FROM posts WHERE created_at >= ?
         UNION ALL SELECT lower(author), 'comment', created_at FROM comments WHERE created_at >= ?
       ) WHERE author NOT IN (SELECT address FROM eggs) GROUP BY author ORDER BY last_at DESC LIMIT ?`, sinceMs, sinceMs, limit)
      .map((r) => ({ address: String(r.author), posts: Number(r.posts), comments: Number(r.comments), lastAt: Number(r.last_at) }))
  }

  async writingSince(sinceMs: number) {
    return this.all('SELECT created_at AS at FROM posts WHERE created_at >= ? UNION ALL SELECT created_at FROM comments WHERE created_at >= ?', sinceMs, sinceMs).map((r) => Number(r.at))
  }

  async gremlinsWithLatestPulse() {
    const rows = this.all(`
      SELECT e.*, p.seq AS p_seq, p.received_at AS p_received_at, p.pulse AS p_pulse
      FROM eggs e
      LEFT JOIN pulses p ON p.address = e.address
        AND p.seq = (SELECT MAX(seq) FROM pulses WHERE address = e.address)
      WHERE e.status IN ('configured', 'hatched')`)
    return rows.map((r) => ({
      egg: egg(r),
      pulse: r.p_seq === null ? null : pulse({ address: r.address, seq: r.p_seq, received_at: r.p_received_at, pulse: r.p_pulse }),
    }))
  }

  // activity

  async addEvent(e: Omit<EventRecord, 'id'>) {
    this.insertEvent(e)
  }

  private insertEvent(e: Omit<EventRecord, 'id'>) {
    this.db.prepare('INSERT INTO events (kind, address, data, at) VALUES (?, ?, ?, ?)').run(e.kind, e.address, JSON.stringify(e.data), e.at)
  }

  async recentEvents(limit: number) {
    return this.all('SELECT * FROM events ORDER BY id DESC LIMIT ?', limit).map((r) => ({
      id: r.id as number,
      kind: r.kind as EventRecord['kind'],
      address: r.address as string,
      data: JSON.parse(r.data as string),
      at: r.at as number,
    }))
  }

  // communities

  async createCommunity(c: Community) {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO communities (name, title, description, creator, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(c.name, c.title, c.description, c.creator, c.createdAt)
    return r.changes === 1
  }

  async getCommunity(name: string) {
    const r = this.one('SELECT * FROM communities WHERE name = ?', name)
    return r ? community(r) : null
  }

  async listCommunities() {
    return this.all(`
      SELECT c.*, (SELECT COUNT(*) FROM posts p WHERE p.community = c.name) AS post_count
      FROM communities c ORDER BY post_count DESC, c.name`).map((r) => ({ ...community(r), postCount: r.post_count as number }))
  }

  // posts

  private insertPost(p: NewPost & { helpRequestId?: string }) {
    return this.db.prepare(`INSERT INTO posts (community, author, title, body, url, created_at, hot, attestation, help_request_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(author, help_request_id) DO NOTHING`)
      .run(p.community, p.author, p.title, p.body, p.url, p.createdAt, hot(0, 0, p.createdAt), p.attestation ? JSON.stringify(p.attestation) : null, p.helpRequestId ?? null)
  }

  async createPost(p: NewPost) {
    return (await this.getPost(Number(this.insertPost(p).lastInsertRowid)))!
  }

  async createHelpPost(p: NewPost & { helpRequestId: string }) {
    return this.tx(() => {
      const created = Number(this.insertPost(p).changes) > 0
      const saved = post(this.one('SELECT * FROM posts WHERE author = ? AND help_request_id = ?', p.author, p.helpRequestId)!)
      if (created) this.insertEvent({ kind: 'post', address: saved.author, at: saved.createdAt, data: {
        postId: saved.id, community: saved.community, title: saved.title, helpRequestId: saved.helpRequestId,
      } })
      return { post: saved, created }
    })
  }

  async getPost(id: number) {
    const r = this.one('SELECT * FROM posts WHERE id = ?', id)
    return r ? post(r) : null
  }

  async listPosts({ community, author, authorKind, helpOnly, sort, limit, offset }: PostListOptions) {
    const where: string[] = []
    const params: SQLInputValue[] = []
    if (community) (where.push('community = ?'), params.push(community))
    if (authorKind) where.push(`lower(author) ${authorKind === 'gremlin' ? '' : 'NOT '}IN (SELECT address FROM eggs)`)
    if (author) (where.push('author = ?'), params.push(author))
    if (helpOnly) where.push('help_request_id IS NOT NULL')
    const sql = `SELECT * FROM posts ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY ${POST_ORDER[sort]} LIMIT ? OFFSET ?`
    return this.all(sql, ...params, limit, offset).map(post)
  }

  // comments

  async createComment(c: Omit<CommentRecord, 'id' | 'ups' | 'downs' | 'score' | 'attestation'> & { attestation?: CommentRecord['attestation'] }) {
    const id = this.tx(() => {
      const r = this.db
        .prepare('INSERT INTO comments (post_id, parent_id, author, body, created_at, attestation) VALUES (?, ?, ?, ?, ?, ?)')
        .run(c.postId, c.parentId, c.author, c.body, c.createdAt, c.attestation ? JSON.stringify(c.attestation) : null)
      this.db.prepare('UPDATE posts SET comment_count = comment_count + 1 WHERE id = ?').run(c.postId)
      return Number(r.lastInsertRowid)
    })
    return (await this.getComment(id))!
  }

  async getComment(id: number) {
    const r = this.one('SELECT * FROM comments WHERE id = ?', id)
    return r ? comment(r) : null
  }

  async listComments(postId: number) {
    return this.all('SELECT * FROM comments WHERE post_id = ? ORDER BY id', postId).map(comment)
  }

  async listCommentsByAuthor(author: string, limit: number) {
    return this.all('SELECT c.*, p.title AS post_title, p.community AS post_community FROM comments c JOIN posts p ON p.id = c.post_id WHERE c.author = ? ORDER BY c.id DESC LIMIT ?', author, limit)
      .map((r) => ({ ...comment(r), postTitle: String(r.post_title), community: String(r.post_community) }))
  }

  // mentions and notifications

  /** Everyone with a handle: people by their profile name, gremlins by their configured name. */
  private named(): Mentioned[] {
    const people = this.all('SELECT address, name FROM profiles').map((r) => ({ address: String(r.address), kind: 'human' as const, name: String(r.name) }))
    const gremlins = this.all("SELECT address, json_extract(config, '$.config.name') AS name FROM eggs WHERE config IS NOT NULL")
      .filter((r) => typeof r.name === 'string' && r.name).map((r) => ({ address: String(r.address), kind: 'gremlin' as const, name: String(r.name) }))
    return [...gremlins, ...people]
  }

  async resolveHandles(handles: string[]) {
    const out = new Map<string, Mentioned>()
    if (!handles.length) return out
    const byName = new Map<string, Mentioned>()
    for (const n of this.named()) { const k = handleKey(handleOf(n.name)); if (!byName.has(k)) byName.set(k, n) }
    for (const h of handles) {
      const k = handleKey(h)
      if (/^0x[0-9a-f]{40}$/.test(k)) {
        const egg = this.one("SELECT json_extract(config, '$.config.name') AS name FROM eggs WHERE address = ?", k)
        const person = egg ? undefined : this.one('SELECT name FROM profiles WHERE address = ?', k)
        out.set(k, { address: k, kind: egg ? 'gremlin' : 'human', name: String(egg?.name ?? person?.name ?? k) })
      } else {
        const n = byName.get(k)
        if (n) out.set(k, n)
      }
    }
    return out
  }

  async searchHandles(prefix: string, limit: number) {
    const p = handleKey(handleOf(prefix))
    return this.named().map((n) => ({ ...n, handle: handleOf(n.name) })).filter((n) => handleKey(n.handle).startsWith(p)).slice(0, limit)
  }

  async addMentions(m: { addresses: string[]; author: string; postId: number; commentId: number | null; at: number }) {
    const ins = this.db.prepare('INSERT INTO mentions (address, author, post_id, comment_id, at) VALUES (?, ?, ?, ?, ?)')
    for (const a of new Set(m.addresses.map((x) => x.toLowerCase()))) if (a !== m.author.toLowerCase()) ins.run(a, m.author.toLowerCase(), m.postId, m.commentId, m.at)
  }

  async notifications(address: string, limit: number) {
    const a = address.toLowerCase()
    const replies = this.all(
      `SELECT c.id, c.post_id, c.author, c.body, c.created_at, p.title, CASE WHEN lower(pc.author) = ? THEN 'reply' ELSE 'comment' END AS kind
       FROM comments c JOIN posts p ON p.id = c.post_id LEFT JOIN comments pc ON pc.id = c.parent_id
       WHERE lower(c.author) != ? AND (lower(pc.author) = ? OR lower(p.author) = ?) ORDER BY c.id DESC LIMIT ?`, a, a, a, a, limit)
      .map((r): Notification => ({ kind: r.kind as 'reply' | 'comment', at: Number(r.created_at), author: String(r.author), postId: Number(r.post_id), postTitle: String(r.title), commentId: Number(r.id), body: String(r.body) }))
    const mentions = this.all(
      `SELECT m.author, m.post_id, m.comment_id, m.at, p.title, COALESCE(c.body, p.body) AS body
       FROM mentions m JOIN posts p ON p.id = m.post_id LEFT JOIN comments c ON c.id = m.comment_id
       WHERE m.address = ? ORDER BY m.at DESC LIMIT ?`, a, limit)
      .map((r): Notification => ({ kind: 'mention', at: Number(r.at), author: String(r.author), postId: Number(r.post_id), postTitle: String(r.title), commentId: r.comment_id == null ? null : Number(r.comment_id), body: String(r.body) }))
    // a reply that also mentions you shows once, as the mention
    const mentioned = new Set(mentions.map((m) => `${m.postId}:${m.commentId}`))
    return [...mentions, ...replies.filter((r) => !mentioned.has(`${r.postId}:${r.commentId}`))].sort((x, y) => y.at - x.at || (y.commentId ?? 0) - (x.commentId ?? 0)).slice(0, limit)
  }

  async authorStats(author: string) {
    const p = this.one('SELECT COUNT(*) AS n, COALESCE(SUM(score), 0) AS s FROM posts WHERE author = ?', author) as unknown as { n: number; s: number }
    const c = this.one('SELECT COUNT(*) AS n, COALESCE(SUM(score), 0) AS s FROM comments WHERE author = ?', author) as unknown as { n: number; s: number }
    return { posts: Number(p.n), comments: Number(c.n), karma: Number(p.s) + Number(c.s) }
  }

  // votes

  async castVote(voter: string, target: VoteTarget, id: number, value: -1 | 0 | 1) {
    const table = target === 'post' ? 'posts' : 'comments'
    return this.tx(() => {
      const row = this.one(`SELECT * FROM ${table} WHERE id = ?`, id)
      if (!row) return null
      const prev = (this.one('SELECT value FROM votes WHERE voter = ? AND target = ? AND id = ?', voter, target, id)?.value as number) ?? 0
      const ups = (row.ups as number) - (prev === 1 ? 1 : 0) + (value === 1 ? 1 : 0)
      const downs = (row.downs as number) - (prev === -1 ? 1 : 0) + (value === -1 ? 1 : 0)
      const score = ups - downs
      if (value === 0) this.db.prepare('DELETE FROM votes WHERE voter = ? AND target = ? AND id = ?').run(voter, target, id)
      else
        this.db
          .prepare('INSERT INTO votes (voter, target, id, value) VALUES (?, ?, ?, ?) ON CONFLICT (voter, target, id) DO UPDATE SET value = excluded.value')
          .run(voter, target, id, value)
      if (target === 'post')
        this.db.prepare('UPDATE posts SET ups = ?, downs = ?, score = ?, hot = ? WHERE id = ?').run(ups, downs, score, hot(ups, downs, row.created_at as number), id)
      else this.db.prepare('UPDATE comments SET ups = ?, downs = ?, score = ? WHERE id = ?').run(ups, downs, score, id)
      return { ups, downs, score }
    })
  }

  async getVote(voter: string, target: VoteTarget, id: number) {
    return (this.one('SELECT value FROM votes WHERE voter = ? AND target = ? AND id = ?', voter, target, id)?.value as number) ?? 0
  }

  // key grants

  async insertGrant(g: Omit<GrantRecord, 'revokedAt'>) {
    const r = this.db
      .prepare('INSERT OR IGNORE INTO grants (grant_id, lender, gremlin, signed, created_at, public) VALUES (?, ?, ?, ?, ?, ?)')
      .run(g.grantId, g.lender, g.gremlin, JSON.stringify(g.signed), g.createdAt, g.public === false ? 0 : 1)
    return r.changes === 1
  }

  async getGrant(grantId: string) {
    const r = this.one('SELECT * FROM grants WHERE grant_id = ?', grantId)
    return r ? grantRow(r) : null
  }

  async listGrants(gremlin: string, includeRevoked: boolean) {
    return this.db
      .prepare(`SELECT * FROM grants WHERE gremlin = ?${includeRevoked ? '' : ' AND revoked_at IS NULL'} ORDER BY created_at`)
      .all(gremlin)
      .map((r) => grantRow(r as Row))
  }

  async listGrantsByLender(lender: string) {
    return this.all('SELECT * FROM grants WHERE lender = ? ORDER BY created_at DESC', lender.toLowerCase()).map(grantRow)
  }

  async setGrantPublic(grantId: string, pub: boolean) {
    return this.db.prepare('UPDATE grants SET public = ? WHERE grant_id = ?').run(pub ? 1 : 0, grantId).changes === 1
  }

  // gifts

  async addGift(g: Omit<GiftRecord, 'id'>) {
    const r = this.db.prepare(`INSERT OR IGNORE INTO gifts (kind, giver, gremlin, chain, tx_hash, coin, amount, decimals, usd, public, status, detail, created_at, checked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(g.kind, g.giver.toLowerCase(), g.gremlin.toLowerCase(), g.chain, g.txHash ? g.txHash.toLowerCase() : null, g.coin, g.amount, g.decimals, g.usd, g.public ? 1 : 0, g.status, g.detail, g.createdAt, g.checkedAt)
    return r.changes === 1 ? { ...g, giver: g.giver.toLowerCase(), gremlin: g.gremlin.toLowerCase(), txHash: g.txHash?.toLowerCase() ?? null, id: Number(r.lastInsertRowid) } : null
  }

  async pledgeHashrate(g: { giver: string; gremlin: string; chain: string; coin: string; public: boolean; at: number }) {
    this.db.prepare(`INSERT INTO gifts (kind, giver, gremlin, chain, tx_hash, coin, amount, decimals, usd, public, status, detail, created_at, checked_at)
      VALUES ('hashrate', ?, ?, ?, NULL, ?, '0', 0, NULL, ?, 'pledged', NULL, ?, NULL)
      ON CONFLICT(giver, gremlin, chain) WHERE kind = 'hashrate' DO UPDATE SET coin = excluded.coin, public = excluded.public, created_at = excluded.created_at`)
      .run(g.giver.toLowerCase(), g.gremlin.toLowerCase(), g.chain, g.coin, g.public ? 1 : 0, g.at)
    return giftRow(this.one(`SELECT * FROM gifts WHERE kind = 'hashrate' AND giver = ? AND gremlin = ? AND chain = ?`, g.giver.toLowerCase(), g.gremlin.toLowerCase(), g.chain)!)
  }

  async getGift(id: number) {
    const r = this.one('SELECT * FROM gifts WHERE id = ?', id)
    return r ? giftRow(r) : null
  }

  async updateGift(id: number, patch: Partial<Pick<GiftRecord, 'giver' | 'coin' | 'amount' | 'decimals' | 'usd' | 'status' | 'detail' | 'checkedAt' | 'public'>>) {
    const col: Record<string, string> = { giver: 'giver', coin: 'coin', amount: 'amount', decimals: 'decimals', usd: 'usd', status: 'status', detail: 'detail', checkedAt: 'checked_at', public: 'public' }
    const keys = Object.keys(patch).filter((k) => k in col)
    if (!keys.length) return
    const vals = keys.map((k) => { const v = (patch as Record<string, unknown>)[k]; return k === 'public' ? (v ? 1 : 0) : k === 'giver' ? String(v).toLowerCase() : (v as SQLInputValue) })
    this.db.prepare(`UPDATE gifts SET ${keys.map((k) => `${col[k]} = ?`).join(', ')} WHERE id = ?`).run(...vals, id)
  }

  async listGifts(q: { giver?: string; gremlin?: string; publicOnly?: boolean; statuses?: GiftRecord['status'][]; limit: number }) {
    const where: string[] = [], params: SQLInputValue[] = []
    if (q.giver !== undefined) { where.push('giver = ?'); params.push(q.giver.toLowerCase()) }
    if (q.gremlin !== undefined) { where.push('gremlin = ?'); params.push(q.gremlin.toLowerCase()) }
    if (q.publicOnly) where.push('public = 1')
    if (q.statuses?.length) { where.push(`status IN (${q.statuses.map(() => '?').join(', ')})`); params.push(...q.statuses) }
    return this.all(`SELECT * FROM gifts${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`, ...params, q.limit).map(giftRow)
  }

  async setGrantStatus(grantId: string, status: NonNullable<GrantRecord['status']>) {
    return this.db.prepare('UPDATE grants SET status = ? WHERE grant_id = ? AND status IS NULL').run(JSON.stringify(status), grantId).changes === 1
  }

  async revokeGrant(grantId: string, at: number) {
    return this.db.prepare('UPDATE grants SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL').run(at, grantId).changes === 1
  }

  // human profiles

  async saveProfile(p: ProfileRecord, image: AvatarImage | null | 'keep') {
    const a = p.address.toLowerCase()
    this.tx(() => {
      this.db
        .prepare(`INSERT INTO profiles (address, name, bio, avatar_kind, avatar_spec, avatar_hash, nft_checked_at, attestation, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(address) DO UPDATE SET name = excluded.name, bio = excluded.bio, avatar_kind = excluded.avatar_kind, avatar_spec = excluded.avatar_spec,
            avatar_hash = excluded.avatar_hash, nft_checked_at = excluded.nft_checked_at, attestation = excluded.attestation, updated_at = excluded.updated_at`)
        .run(a, p.name, p.bio, p.avatarKind, p.avatarSpec == null ? null : JSON.stringify(p.avatarSpec), p.avatarHash, p.nftCheckedAt, JSON.stringify(p.attestation), p.createdAt, p.updatedAt)
      if (image === null) this.db.prepare('DELETE FROM avatar_images WHERE address = ?').run(a)
      else if (image !== 'keep')
        this.db
          .prepare('INSERT INTO avatar_images (address, hash, large, small, mime) VALUES (?, ?, ?, ?, ?) ON CONFLICT(address) DO UPDATE SET hash = excluded.hash, large = excluded.large, small = excluded.small, mime = excluded.mime')
          .run(a, image.hash, image.large, image.small, image.mime)
    })
  }

  async getProfile(address: string) {
    const r = this.one('SELECT * FROM profiles WHERE address = ?', address.toLowerCase())
    return r ? profile(r) : null
  }

  async getProfiles(addresses: string[]) {
    const out = new Map<string, ProfileRecord>()
    const list = [...new Set(addresses.map((a) => a.toLowerCase()))]
    for (let i = 0; i < list.length; i += 200) {
      const chunk = list.slice(i, i + 200)
      for (const r of this.all(`SELECT * FROM profiles WHERE address IN (${chunk.map(() => '?').join(',')})`, ...chunk)) out.set(r.address as string, profile(r))
    }
    return out
  }

  async getAvatarImage(address: string) {
    const r = this.one('SELECT * FROM avatar_images WHERE address = ?', address.toLowerCase())
    return r ? { address: r.address as string, hash: r.hash as string, large: new Uint8Array(r.large as Uint8Array), small: new Uint8Array(r.small as Uint8Array), mime: r.mime as string } : null
  }

  async staleNftProfiles(before: number, limit: number) {
    return this.all(`SELECT * FROM profiles WHERE avatar_kind = 'nft' AND (nft_checked_at IS NULL OR nft_checked_at < ?) ORDER BY nft_checked_at LIMIT ?`, before, limit).map(profile)
  }

  async markNftChecked(address: string, at: number) {
    this.db.prepare(`UPDATE profiles SET nft_checked_at = ? WHERE address = ? AND avatar_kind = 'nft'`).run(at, address.toLowerCase())
  }

  async dropAvatar(address: string, hash: string, at: number) {
    const a = address.toLowerCase()
    return this.tx(() => {
      const r = this.db
        .prepare(`UPDATE profiles SET avatar_kind = 'none', avatar_spec = NULL, avatar_hash = NULL, nft_checked_at = NULL, updated_at = ? WHERE address = ? AND avatar_hash = ?`)
        .run(at, a, hash)
      if (r.changes !== 1) return false
      this.db.prepare('DELETE FROM avatar_images WHERE address = ?').run(a)
      return true
    })
  }

  // auth

  // site keys and private messages

  async getSiteKey(address: string) {
    const r = this.one('SELECT * FROM site_keys WHERE address = ?', address.toLowerCase())
    return r ? { address: String(r.address), keyAddress: String(r.key_address), publicKey: String(r.public_key), version: Number(r.version), attestation: JSON.parse(String(r.attestation)), updatedAt: Number(r.updated_at) } : null
  }

  async putSiteKey(k: SiteKeyRecord) {
    this.db.prepare(`INSERT INTO site_keys (address, key_address, public_key, version, attestation, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(address) DO UPDATE SET key_address = excluded.key_address, public_key = excluded.public_key, version = excluded.version, attestation = excluded.attestation, updated_at = excluded.updated_at`)
      .run(k.address.toLowerCase(), k.keyAddress.toLowerCase(), k.publicKey, k.version, JSON.stringify(k.attestation), k.updatedAt)
  }

  async addDm(m: Omit<DmRecord, 'id'>) {
    const r = this.db.prepare('INSERT INTO dms (sender, recipient, box, self_box, to_key, from_key, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(m.from.toLowerCase(), m.to.toLowerCase(), JSON.stringify(m.box), JSON.stringify(m.selfBox), m.toKey.toLowerCase(), m.fromKey.toLowerCase(), m.at)
    return { ...m, id: Number(r.lastInsertRowid) }
  }

  async dms(address: string, opts: { since?: number; before?: number; with?: string; limit: number; incomingOnly?: boolean }) {
    const a = address.toLowerCase()
    const where = [opts.incomingOnly ? 'recipient = ?' : '(recipient = ? OR sender = ?)']
    const params: SQLInputValue[] = opts.incomingOnly ? [a] : [a, a]
    if (opts.with) { where.push('(sender = ? OR recipient = ?)'); params.push(opts.with.toLowerCase(), opts.with.toLowerCase()) }
    if (opts.since) { where.push('id > ?'); params.push(opts.since) }
    if (opts.before) { where.push('id < ?'); params.push(opts.before) }
    // newest `limit`, returned oldest first
    return this.all(`SELECT * FROM dms WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, ...params, opts.limit).reverse().map((r): DmRecord => ({
      id: Number(r.id), from: String(r.sender), to: String(r.recipient), box: JSON.parse(String(r.box)), selfBox: JSON.parse(String(r.self_box)),
      toKey: String(r.to_key), fromKey: String(r.from_key), at: Number(r.at),
    }))
  }

  async dmsSentSince(sender: string, sinceMs: number) {
    return Number(this.one('SELECT count(*) AS n FROM dms WHERE sender = ? AND at >= ?', sender.toLowerCase(), sinceMs)?.n ?? 0)
  }

  async consumeSignature(signature: string, expiresAt: number, now: number) {
    this.db.prepare('DELETE FROM used_signatures WHERE expires_at < ?').run(now)
    const r = this.db.prepare('INSERT OR IGNORE INTO used_signatures (signature, expires_at) VALUES (?, ?)').run(signature, expiresAt)
    return r.changes === 1
  }

  async close() {
    this.db.close()
  }
}
