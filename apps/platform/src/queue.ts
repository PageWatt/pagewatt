// One site's work queue: jobs, tasks, leases and verification. SPEC.md §4.3 and §6.
// Plain logic over a tiny SQL interface: the Durable Object passes its SQLite storage,
// tests pass node:sqlite. Nothing here knows about HTTP.

import { noChecks, type Checks, type ResultKind } from './checks.ts';
import {
  PASSAGE_WORDS, chunkParagraphs, taskPrice, taskUnits, hasMeasuredSpeed, speedUnit, type ReferenceSpeed,
  DEFAULT_MAX_OUTPUT, DEFAULT_TOLERANCE, SAME_BACKEND_ONLY, checkModelHash, isRunaway, fitsDevice, leaseRateKey, leaseSize, LEASE_TARGET_SECONDS, MOBILE_LEASE_SECONDS,
  sameResult, sha256Hex, taskInfo, validateJob, outputKind, generateParams, checkGenerated, sameGenerated, encodeGenerateInput,
  imagesOfPage, isPublicUrl, textMetric, SKIPPED, canLease, fleetInputProblems, fleetOutputOk, fragmentInputProblems, levelOf, isFheJob, fheSpec,
  variants, consensus, outliers,
  type Backend, type CreateJobRequest, type JobSpec, type JobStatus, type LeaseRequest, type LeaseResponse,
  type LeaseMode, type OutputKind, type SubmitRequest, type SubmitResponse, type TextMetric
} from '@pagewatt/spec';
import { MAX_SOURCE_URLS, isFactorJob, sourceProblems, type OrderSource } from '@pagewatt/spec';
import { decodeEntities, extractPage, onDomain, parseSitemap } from './extract.ts';

/** URLs a crawl may read: the site's verified domain, or for a buyer order's source any public https URL. */
const allowedUrl = (u: string, meta: { domain?: string; anyPublic?: boolean }) =>
  meta.anyPublic ? u.startsWith('https://') && isPublicUrl(u) : onDomain(u, meta.domain!);

export interface Sql {
  /** Runs one statement and returns its rows (empty for writes). */
  exec<T = Record<string, unknown>>(query: string, ...params: Array<string | number | null>): T[];
}

/** Evaluation keys: n8192 with 7 rotation steps is ~3.2 MB. Stored in 512 KB parts (SQLite rows stay small). */
const FHE_KEY_MAX_BYTES = 4_000_000, FHE_KEY_PART = 512 * 1024;

/** Seconds a lease stays valid. Leases are ~5 s of work; the rest covers model loading and slow networks. */
export const LEASE_TTL_SECONDS = 180;
/** A task that fails this many times (on any browsers) is marked failed so its job can finish. */
export const MAX_FAILURES = 5;
/** Strikes before a contributor is refused work on this site. A failed known answer counts double. */
export const BAN_AT_STRIKES = 2;
/**
 * Accepted results before a contributor key is trusted alone. Until then each of its results needs a
 * second, agreeing one, and its first lease carries a known answer: a fresh key buys nothing.
 */
export const TRUST_AFTER = 20;
/** Most pages read from one site's sitemap for one job. */
export const MAX_PAGES = 1000;
/** Pages fetched per crawl step (a Worker invocation may make 50 outgoing requests on the free plan). */
export const PAGES_PER_STEP = 40;
/** Known answers a job grows from results two independent contributors agreed on. */
export const GROWN_KNOWN_ANSWERS = 10;
/** Most images one sitemap image job takes (each image once, however many pages show it). */
export const MAX_IMAGES = 5000;

/** Fetches a public URL's text, or null when it is missing, too big or not text. */
export type FetchText = (url: string) => Promise<string | null>;

/** What a job is for, in the dashboard overview's words. */
export type JobKind = 'search' | 'transcript' | 'images' | 'prompt' | 'other';
export function jobKind(spec: Pick<JobSpec, 'preset' | 'task'>): JobKind {
  const p = spec.preset ?? '', t = spec.task ?? '';
  if (p === 'transcribe' || t === 'automatic-speech-recognition') return 'transcript';
  if (p === 'alt-text' || p === 'ocr' || p === 'image-embed' || t === 'image-to-text') return 'images';
  if (p === 'embed' || t === 'feature-extraction') return 'search';
  if (p === 'generate' || t === 'text-generation') return 'prompt';
  return 'other';
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, spec TEXT NOT NULL, state TEXT NOT NULL, priority INTEGER NOT NULL, created INTEGER NOT NULL)`,
  // kind: work | canary. state: queued (needs a result) | leased | done. dup: needs two agreeing results.
  // backend_lock: for kinds compared only within one backend, the backend of the first result.
  `CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, job TEXT NOT NULL, seq INTEGER NOT NULL, ref TEXT, input TEXT NOT NULL,
     kind TEXT NOT NULL, expected TEXT, dup INTEGER NOT NULL, state TEXT NOT NULL, lease TEXT, lease_expires INTEGER,
     backend_lock TEXT, result TEXT, verified INTEGER NOT NULL DEFAULT 0, disputes INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS tasks_pick ON tasks (job, kind, state, seq)`,
  // The dashboard overview lists running and recently finished jobs by state, newest first, without scanning.
  `CREATE INDEX IF NOT EXISTS jobs_state ON jobs (state, created)`,
  `CREATE TABLE IF NOT EXISTS results (task TEXT NOT NULL, contributor TEXT NOT NULL, backend TEXT NOT NULL, output TEXT NOT NULL,
     at INTEGER NOT NULL, PRIMARY KEY (task, contributor))`,
  // Row reads are billed: "has this contributor done it?" and "results this hour" must not scan the table.
  `CREATE INDEX IF NOT EXISTS results_by_contributor ON results (contributor, task)`,
  `CREATE INDEX IF NOT EXISTS results_at ON results (at)`,
  // Every lease first returns expired leases to the queue: read only the leased tasks, not the whole table.
  `CREATE INDEX IF NOT EXISTS tasks_leased ON tasks (lease_expires) WHERE state = 'leased'`,
  `CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, contributor TEXT NOT NULL, job TEXT NOT NULL, backend TEXT NOT NULL,
     tasks TEXT NOT NULL, expires INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0)`,
  // Credits still reserved by open leases of a job (exchange), and open leases by mode (stats).
  `CREATE INDEX IF NOT EXISTS leases_open ON leases (closed, job)`,
  `CREATE TABLE IF NOT EXISTS contributors (key TEXT PRIMARY KEY, accepted INTEGER NOT NULL DEFAULT 0,
     strikes INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0)`,
  // Sitemap jobs: every URL to read. kind: sitemap | page. state: todo | done | skipped.
  `CREATE TABLE IF NOT EXISTS crawl (job TEXT NOT NULL, url TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (job, url))`,
  // The crawl alarm looks for rows still to read across jobs.
  `CREATE INDEX IF NOT EXISTS crawl_todo ON crawl (state, job)`,
  `CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
  // Encrypted jobs: customers' evaluation keys (rotation keys, cannot decrypt), base64 in parts under the row size limit.
  `CREATE TABLE IF NOT EXISTS fhe_keys (sha TEXT NOT NULL, part INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (sha, part))`,
  // Credits a job has set aside for outside capacity (mirrors its escrow account), in millicredits.
  `CREATE TABLE IF NOT EXISTS exchange (job TEXT PRIMARY KEY, budget INTEGER NOT NULL DEFAULT 0, spent INTEGER NOT NULL DEFAULT 0)`,
  // Ledger writes that failed (the account database was unreachable): retried until they succeed.
  `CREATE TABLE IF NOT EXISTS unsettled (id INTEGER PRIMARY KEY AUTOINCREMENT, item TEXT NOT NULL)`
];
/** Columns added after the first deployment (existing site databases get them on start). */
const ADDED_COLUMNS = ['ALTER TABLE jobs ADD COLUMN meta TEXT', 'ALTER TABLE tasks ADD COLUMN meta TEXT',
  // Outside leases: which site's visitor (via), why (mode), and credits reserved for it (cost).
  // Failed attempts (errors, malformed or runaway output): after MAX_FAILURES a task is given up.
  'ALTER TABLE tasks ADD COLUMN failures INTEGER NOT NULL DEFAULT 0',
  // Watched (perpetual) sitemap jobs: a page's sitemap lastmod and the sha256 of its extracted text.
  'ALTER TABLE crawl ADD COLUMN lastmod TEXT', 'ALTER TABLE crawl ADD COLUMN hash TEXT',
  // Why a task was given up, when browsers reported its input unreadable ("skipped: …").
  'ALTER TABLE tasks ADD COLUMN reason TEXT',
  // 1: leased to an enrolled private-fleet device working outside its fleet (counted per device, not as a visitor).
  'ALTER TABLE leases ADD COLUMN device INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE leases ADD COLUMN via TEXT', "ALTER TABLE leases ADD COLUMN mode TEXT NOT NULL DEFAULT 'own'", 'ALTER TABLE leases ADD COLUMN cost INTEGER NOT NULL DEFAULT 0',
  // Model ladder: which of the job's models (0 = main, then alternates) a lease and a result used.
  'ALTER TABLE leases ADD COLUMN variant INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE results ADD COLUMN variant INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE results ADD COLUMN outlier INTEGER NOT NULL DEFAULT 0',
  // Market results: the selling site they came through (see lease: a second opinion comes from another one).
  'ALTER TABLE results ADD COLUMN via TEXT',
  // Crowd-voted transcripts: the consensus words with their confidence (JSON).
  'ALTER TABLE tasks ADD COLUMN detail TEXT',
  // Model ladder without crowd voting: a duplicate check compares two results of the same model (the first result's).
  'ALTER TABLE tasks ADD COLUMN variant_lock INTEGER',
  // When a job ended (done, cancelled or failed), and when its owners were told that its results will be erased.
  'ALTER TABLE jobs ADD COLUMN ended INTEGER', 'ALTER TABLE jobs ADD COLUMN warned INTEGER',
  // 1: leased to a phone or tablet (SPEC §11), for the desktop/mobile split of the stats page.
  'ALTER TABLE leases ADD COLUMN mobile INTEGER NOT NULL DEFAULT 0'];

/** Results of a finished job are erased this long after it ended, unless they are in use (Queue.retention). */
export const RESULT_DAYS = 90;
/** Owners are told this long before. */
export const WARN_DAYS = 7;
const DAY = 864e5;
/** Rows erased per step: a large job is erased over several steps (alarms), never in one long call. */
const ERASE_ROWS = 2000;

/** A crowd task that keeps drawing outliers stops asking after this many extra results. */
export const CROWD_EXTRA = 2;
/** Outlier votes before a contributor gets a strike (when they are also over 20% of their votes). */
export const CROWD_STRIKE_AFTER = 3;


/** What a submission settles: who did the work, for whom, and what it was worth. */
export interface Settlement {
  mode: LeaseMode; via: string | null; job: string; milli: number; tasks: number;
  /** For the contributor's impact: their key, busy time on this lease (capped by its duration), first submission of a page view. */
  contributor: string; busySeconds: number; visit: boolean;
  /** Leased to an enrolled private-fleet device working outside its fleet. */
  device: boolean;
  /** Leased to a phone or tablet. */
  mobile: boolean;
  /** Work units done, for models without a measured speed (their estimate grows from these, SPEC §5.1). */
  sample?: { model: string; label: string; unit: ReferenceSpeed['unit']; units: number };
  /** What each result was for: useful, a copy, a test or refused (checks.ts). */
  checks: Checks;
}
/** A visitor of another site (via). Market leases take one job, up to `limit` millicredits of work (a market claim). */
export type Outside = { via: string; mode: 'exchange' | 'platform' | 'math'; /** An enrolled private-fleet device. */ device?: boolean; /** Only jobs this queue's own readers could take (HELPS). */ ownOnly?: boolean } | { via: string; mode: 'market'; job: string; limit: number; openOnly?: boolean; device?: boolean };

/** A job open to outside capacity, for the exchange directory. */
export interface OpenWork {
  job: string; kind: 'exchange'; task: string; preset?: string;
  model: { id: string; sha256: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes'] };
  /** Millicredits still available. */
  available: number;
}

interface JobMeta {
  domain?: string; sitemap?: string; error?: string; watch?: Watch;
  /** A buyer order's source (OrderSource): any public https URL may be read, up to MAX_SOURCE_URLS pages. */
  anyPublic?: boolean;
  /** A buyer order's job crawls while its order waits: 'held' ends the crawl paused, 'released' (bid placed) active. */
  hold?: 'held' | 'released';
  /** Image jobs from a sitemap: only images with no alt attribute at all (alt="" marks a decorative image on purpose). */
  onlyMissingAlt?: boolean;
  /** A repeated round of a finished job (repeatJob): the original job's id and the round number. */
  round?: { of: string; n: number };
}
/** What a task remembers of where its input came from. */
interface TaskMeta { title?: string; url?: string; alt?: string | null }
/** Perpetual sitemap job: the sitemap is checked again every `everyHours`; new or changed pages get new tasks. */
export interface Watch { everyHours: number; lastCheck: number }
/** Shortest interval between two checks of a watched sitemap (free-plan friendly). */
export const MIN_WATCH_HOURS = 6;

const PRIORITY = { high: 0, normal: 1, low: 2 } as const;

interface TaskRow {
  id: string; job: string; ref: string | null; input: string; kind: 'work' | 'canary'; expected: string | null; dup: number;
  state: string; lease: string | null; backend_lock: string | null; result: string | null; verified: number; disputes: number;
}
interface JobRow { id: string; spec: string; state: JobStatus['state']; created?: number; meta?: string | null }
interface LeaseRow { id: string; contributor: string; job: string; backend: Backend; tasks: string; expires: number; closed: number; via: string | null; mode: LeaseMode; cost: number; variant: number; device: number; mobile: number }

/**
 * The model a device should run for a job: among the main model and its alternates that fit the
 * device, one it already has cached first, then the best (highest vote weight), then the smallest.
 */
export function rankVariants(spec: JobSpec, backend: Backend, device: LeaseRequest['device'], rates: LeaseRequest['rates'] = {}) {
  const cached = new Set(device.cachedModels ?? []);
  // Rates come from the browser: only finite non-negative numbers count.
  const rate = (sha: string) => { const r = rates && typeof rates === 'object' ? rates[leaseRateKey(sha, backend)] : undefined; return typeof r === 'number' && Number.isFinite(r) && r >= 0 ? r : undefined; };
  const fits = variants(spec).filter(v => {
    if (!fitsDevice(v.job, backend, device).ok) return false;
    // A model this device could not finish one task of within a lease (the runner records it) is not given again.
    const own = rate(v.job.model.sha256);
    if (own !== undefined && own < 1 / LEASE_TTL_SECONDS) return false;
    // Fast-device rungs (min_rate): only with a measured rate on the reference model at or above the floor.
    const min = v.index > 0 ? spec.alternates?.[v.index - 1]?.min_rate : undefined;
    return !min || (rate(min.sha256) ?? 0) >= min.tasks_per_second;
  });
  return fits.sort((a, b) => Number(cached.has(b.job.model.id)) - Number(cached.has(a.job.model.id))
    || b.weight - a.weight || (a.job.model.bytes[backend] ?? 0) - (b.job.model.bytes[backend] ?? 0) || a.index - b.index);
}

/** Independent results each task of a job needs (crowd voting), 1 without it. */
export const crowdOf = (spec: JobSpec) => (spec.task === 'automatic-speech-recognition' ? Math.max(1, spec.verification.crowd ?? 1) : 1);

export class Queue {
  constructor(private sql: Sql, private now: () => number = () => Date.now(), private random: () => number = Math.random,
    private trustAfter = TRUST_AFTER) {
    for (const s of SCHEMA) this.sql.exec(s);
    for (const s of ADDED_COLUMNS) { try { this.sql.exec(s); } catch { /* already there */ } }
  }

  /** Called when a job finishes (for webhooks). */
  onJobDone: (status: JobStatus) => void = () => {};

  // ---- Jobs ----

  async createJob(req: CreateJobRequest): Promise<{ id: string } | { errors: string[] }> {
    // Encrypted jobs (SPEC §6.6): the customer's spec gets the common fields; its evaluation key must be uploaded first.
    if (req.spec && isFheJob(req.spec)) {
      const raw = req.spec as unknown as Parameters<typeof fheSpec>[0];
      const fhe = validateJob(raw);
      if (!fhe.ok) return { errors: fhe.errors };
      if (this.fheKey(raw.fhe.eval_key_sha256) === null) return { errors: ['fhe.eval_key_sha256: upload the evaluation key first (PUT /v1/sites/:site/fhe-keys)'] };
      if (req.knownAnswers?.length) return { errors: ['knownAnswers: not for encrypted jobs (mix known items into your own ciphertexts instead)'] };
      req = { ...req, spec: fheSpec({ ...raw, eval_key_bytes: this.fheKeyBytes(raw.fhe.eval_key_sha256) }) };
    }
    const check = validateJob(req.spec);
    if (!check.ok) return { errors: check.errors };
    if (!(await checkModelHash(req.spec))) return { errors: ['model.sha256 does not match model.files'] };
    if (!Array.isArray(req.inputs) || req.inputs.length === 0) return { errors: ['inputs: give at least one task input'] };
    if (req.inputs.some(x => typeof x?.input !== 'string' || x.input.length === 0)) return { errors: ['inputs: every input must be a non-empty string'] };
    const privacy = this.privacyProblems(req);
    if (privacy.length) return { errors: privacy };

    const id = crypto.randomUUID();
    const spec = req.spec;
    this.sql.exec('INSERT INTO jobs (id, spec, state, priority, created) VALUES (?, ?, ?, ?, ?)',
      id, JSON.stringify(spec), 'active', PRIORITY[spec.priority ?? 'normal'], this.now());
    req.inputs.forEach((x, seq) => this.addTask(id, spec, seq, String(x.ref ?? seq), x.input, x.title || x.url ? { title: x.title, url: x.url } : null));
    for (const k of req.knownAnswers ?? []) {
      this.sql.exec(`INSERT INTO tasks (id, job, seq, input, kind, expected, dup, state) VALUES (?, ?, -1, ?, 'canary', ?, 0, 'queued')`,
        crypto.randomUUID(), id, k.input, JSON.stringify(k.expected));
    }
    return { id };
  }

  /**
   * Privacy rules a queue enforces on new jobs (SPEC §6.5). Private-fleet jobs live only in their
   * organization's fleet queue, and the platform never stores their content in clear: e2e inputs are
   * ciphertext, hybrid inputs are URLs, refs are opaque. Fragmented inputs must look pseudonymized.
   */
  private privacyProblems(req: CreateJobRequest): string[] {
    const level = levelOf(req.spec);
    if (level === 'private-fleet') {
      if (!this.fleetOrg()) return ['privacy: private-fleet jobs are created in your organization\'s private fleet (/v1/me/fleet/jobs), not on a site'];
      if (req.knownAnswers?.length) return ['knownAnswers: not for private-fleet jobs (the platform cannot read their results)'];
      const p = fleetInputProblems(req.inputs, req.spec.fleet!);
      req.inputs.forEach((x, i) => { if (x.ref !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(String(x.ref))) p.push(`inputs[${i}].ref: an opaque id (letters, digits, - and _), it is stored in clear`); });
      return p.slice(0, 20);
    }
    if (this.fleetOrg()) return ['privacy: a private fleet queue only takes private-fleet jobs'];
    if (level === 'fragmented') return fragmentInputProblems(req.inputs, req.spec.fragment!);
    return [];
  }

  /**
   * A new round of a finished open job, for the platform's standing market bids (house bids, market.ts):
   * the same spec and inputs (and known answers), with fresh results, sold only through the market.
   * Returns the new job's id, or null if the job isn't a finished open job. Keeps the original job and
   * the round just finished (a search widget keeps using it); older rounds are deleted, so storage stays flat.
   */
  repeatJob(id: string): string | null {
    const job = this.job(id);
    if (!job || job.state !== 'done') return null;
    const spec = JSON.parse(job.spec) as JobSpec;
    if (levelOf(spec) !== 'open' || isFheJob(spec)) return null;
    const meta = JSON.parse(job.meta ?? '{}') as JobMeta;
    const root = meta.round?.of ?? id, n = (meta.round?.n ?? 0) + 1;
    const tasks = this.sql.exec<{ seq: number; ref: string | null; input: string; kind: string; expected: string | null; meta: string | null }>(
      `SELECT seq, ref, input, kind, expected, meta FROM tasks WHERE job = ? AND (kind = 'canary' OR state = 'done') ORDER BY seq`, id);
    if (!tasks.some(t => t.kind === 'work')) return null;
    const next = crypto.randomUUID();
    this.sql.exec('INSERT INTO jobs (id, spec, state, priority, created, meta) VALUES (?, ?, ?, ?, ?, ?)',
      next, JSON.stringify({ ...spec, modes: ['market'] }), 'active', PRIORITY[spec.priority ?? 'normal'], this.now(), JSON.stringify({ round: { of: root, n } } satisfies JobMeta));
    for (const t of tasks)
      this.sql.exec(`INSERT INTO tasks (id, job, seq, ref, input, kind, expected, dup, state, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?)`,
        crypto.randomUUID(), next, t.seq, t.ref, t.input, t.kind, t.expected, t.kind === 'work' && this.random() < spec.verification.duplicate_rate ? 1 : 0, t.meta);
    // Rounds before the one just finished.
    const old = this.sql.exec<{ id: string; meta: string | null }>(`SELECT id, meta FROM jobs WHERE id NOT IN (?, ?) AND state IN ('done', 'cancelled') AND meta LIKE '%"round"%'`, id, next)
      .filter(r => (JSON.parse(r.meta ?? '{}') as JobMeta).round?.of === root);
    for (const r of old) {
      this.sql.exec('DELETE FROM results WHERE task IN (SELECT id FROM tasks WHERE job = ?)', r.id);
      for (const table of ['tasks', 'leases', 'crawl', 'exchange']) this.sql.exec(`DELETE FROM ${table} WHERE job = ?`, r.id);
      this.sql.exec('DELETE FROM jobs WHERE id = ?', r.id);
    }
    return next;
  }

  /** Stores an evaluation key (base64). Content-addressed: the sha256 of its bytes, which the job pins. */
  async putFheKey(b64: string): Promise<{ sha256: string; bytes: number } | { errors: string[] }> {
    if (typeof b64 !== 'string' || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64) || b64.length % 4 !== 0) return { errors: ['key: base64 text'] };
    const raw = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
    if (raw.length > FHE_KEY_MAX_BYTES) return { errors: [`key: at most ${FHE_KEY_MAX_BYTES / 1e6} MB`] };
    const sha256 = await sha256Hex(raw.buffer as ArrayBuffer);
    if (this.fheKey(sha256) === null) {
      for (let i = 0, part = 0; i < b64.length; i += FHE_KEY_PART, part++)
        this.sql.exec('INSERT OR REPLACE INTO fhe_keys (sha, part, data) VALUES (?, ?, ?)', sha256, part, b64.slice(i, i + FHE_KEY_PART));
    }
    return { sha256, bytes: raw.length };
  }
  fheKey(sha: string): string | null {
    const parts = this.sql.exec<{ data: string }>('SELECT data FROM fhe_keys WHERE sha = ? ORDER BY part', sha);
    return parts.length ? parts.map(p => p.data).join('') : null;
  }
  private fheKeyBytes(sha: string): number {
    return Math.floor(this.sql.exec<{ n: number }>('SELECT COALESCE(SUM(LENGTH(data)), 0) AS n FROM fhe_keys WHERE sha = ?', sha)[0]!.n * 3 / 4);
  }

  /** Private-fleet duplicate check: tasks run on two devices, with both encrypted results, for the dashboard to compare. */
  fleetDuplicates(job: string, limit = 500): Array<{ seq: number; ref: string | null; outputs: unknown[] }> {
    if (!this.fleetOrg()) return [];
    const rows = this.sql.exec<{ id: string; seq: number; ref: string | null }>(
      `SELECT id, seq, ref FROM tasks WHERE job = ? AND kind = 'work' AND dup = 1 AND state = 'done' ORDER BY seq LIMIT ?`, job, Math.min(limit, 2000));
    return rows.map(t => ({ seq: t.seq, ref: t.ref,
      outputs: this.sql.exec<{ output: string }>('SELECT output FROM results WHERE task = ? ORDER BY at LIMIT 2', t.id).map(r => JSON.parse(r.output)) }));
  }

  /** The organization whose private fleet this queue is, or null for a site's queue. */
  fleetOrg(): string | null { return this.fleetOrgCache === undefined ? (this.fleetOrgCache = this.getConfig('fleet-org')) : this.fleetOrgCache; }
  private fleetOrgCache: string | null | undefined;
  /** For the Private fleet page: contributor keys with a lease in the last 10 minutes, tasks done in the last hour. */
  fleetStats(now: number): { online: string[]; doneLastHour: number } {
    const online = this.sql.exec<{ contributor: string }>(`SELECT DISTINCT contributor FROM leases WHERE expires > ?`, now - 10 * 60_000 + LEASE_TTL_SECONDS * 1000).map(r => r.contributor);
    const doneLastHour = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM results WHERE at > ?`, now - 3600_000)[0]!.n;
    return { online, doneLastHour };
  }

  /** Makes this queue an organization's private fleet queue (once, when the fleet is first used). */
  setFleetOrg(org: string) { if (!this.fleetOrg()) { this.setConfig('fleet-org', org); this.fleetOrgCache = org; } }

  private addTask(job: string, spec: JobSpec, seq: number, ref: string, input: string, meta: TaskMeta | null) {
    // Prompt templates may use the page's {title} and {url}: generate tasks carry them in their input.
    if (spec.preset === 'generate' && meta && !input.startsWith('{"text":')) input = encodeGenerateInput({ text: input, title: meta.title, url: meta.url });
    // Private-fleet results are ciphertext or bare acks: the platform cannot compare them. Duplicates only on the
    // organization's opt-in (fleet.duplicate_check), compared after decryption in its dashboard.
    const rate = levelOf(spec) === 'private-fleet' ? spec.fleet?.duplicate_check ?? 0 : spec.verification.duplicate_rate;
    const dup = this.random() < rate ? 1 : 0;
    this.sql.exec(`INSERT INTO tasks (id, job, seq, ref, input, kind, dup, state, meta) VALUES (?, ?, ?, ?, ?, 'work', ?, 'queued', ?)`,
      crypto.randomUUID(), job, seq, ref, input, dup, meta ? JSON.stringify(meta) : null);
  }

  /**
   * A job whose tasks come from the site's own public pages: the sitemap is read in steps
   * (crawlStep), then the job becomes active. Only URLs on the verified domain are read.
   */
  async createSitemapJob(spec: JobSpec, sitemap: string, domain: string, watchHours?: number, opts: { onlyMissingAlt?: boolean } = {}): Promise<{ id: string } | { errors: string[] }> {
    if (watchHours !== undefined && (!Number.isFinite(watchHours) || watchHours < MIN_WATCH_HOURS || watchHours > 24 * 30))
      return { errors: [`watch.everyHours: from ${MIN_WATCH_HOURS} to 720`] };
    const check = validateJob(spec);
    if (!check.ok) return { errors: check.errors };
    if (!(await checkModelHash(spec))) return { errors: ['model.sha256 does not match model.files'] };
    const input = taskInfo(spec).input;
    if (input === 'audio') return { errors: ['sitemap jobs read page text or page images: pick a task with text or image input'] };
    if (input === 'image' && (spec.source.type !== 'sitemap' || spec.source.extract !== 'images')) return { errors: ['image tasks from a sitemap need source.extract "images"'] };
    if (this.fleetOrg() || levelOf(spec) !== 'open') return { errors: ['sitemap jobs read public pages: privacy "open" on a site only'] };
    if (!onDomain(sitemap, domain)) return { errors: [`sitemap must be an https URL on ${domain}`] };
    const id = crypto.randomUUID();
    this.sql.exec('INSERT INTO jobs (id, spec, state, priority, created, meta) VALUES (?, ?, ?, ?, ?, ?)',
      id, JSON.stringify(spec), 'preparing', PRIORITY[spec.priority ?? 'normal'], this.now(), JSON.stringify({ domain, sitemap, ...(input === 'image' && opts.onlyMissingAlt ? { onlyMissingAlt: true } : {}), ...(watchHours ? { watch: { everyHours: watchHours, lastCheck: this.now() } } : {}) } satisfies JobMeta));
    this.sql.exec(`INSERT INTO crawl (job, url, kind, state) VALUES (?, ?, 'sitemap', 'todo')`, id, sitemap);
    return { id };
  }

  /**
   * A buyer order's job whose inputs come from its `from` (OrderSource): read in steps like a sitemap job,
   * any public https URL allowed. Media tasks take listed URLs as their input files directly. Held (paused
   * at the end of the crawl) until the order's bid is placed.
   */
  createSourceJob(spec: JobSpec, from: OrderSource): { id: string } | { errors: string[] } {
    const problems = sourceProblems(from);
    if (problems.length) return { errors: problems };
    const check = validateJob(spec);
    if (!check.ok) return { errors: check.errors };
    if (levelOf(spec) !== 'open') return { errors: ['from: sources are read as public pages, so the job is privacy "open"'] };
    const input = taskInfo(spec).input;
    if (input === 'audio' && from.type === 'sitemap') return { errors: ['from: audio tasks take the audio files themselves (urls or a list), not a sitemap'] };
    const id = crypto.randomUUID();
    const meta: JobMeta = { anyPublic: true, hold: 'held', ...(from.type === 'sitemap' ? { sitemap: from.url } : {}) };
    this.sql.exec('INSERT INTO jobs (id, spec, state, priority, created, meta) VALUES (?, ?, ?, ?, ?, ?)',
      id, JSON.stringify(spec), 'preparing', PRIORITY[spec.priority ?? 'normal'], this.now(), JSON.stringify(meta));
    if (from.type === 'sitemap') this.sql.exec(`INSERT INTO crawl (job, url, kind, state) VALUES (?, ?, 'sitemap', 'todo')`, id, from.url);
    else if (from.type === 'list') this.sql.exec(`INSERT INTO crawl (job, url, kind, state) VALUES (?, ?, 'list', 'todo')`, id, from.url + (from.format === 'jsonl' ? '#jsonl' : ''));
    else this.addListed(id, spec, meta, '', from.urls.join('\n'));
    return { id };
  }

  /**
   * Inputs listed by an order's source: one URL per line, or JSON Lines of {url} or {ref, input}.
   * Media tasks get the URLs as their files; text tasks read the URLs as pages (crawl rows), and
   * {ref, input} lines become tasks directly (ref: the public page the text comes from).
   */
  private addListed(job: string, spec: JobSpec, meta: JobMeta, listUrl: string, text: string) {
    const media = taskInfo(spec).input !== 'text';
    const jsonl = listUrl.endsWith('#jsonl');
    let seq = this.sql.exec<{ n: number | null }>(`SELECT MAX(seq) AS n FROM tasks WHERE job = ?`, job)[0]!.n ?? -1;
    let room = MAX_SOURCE_URLS - this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM crawl WHERE job = ? AND kind = 'page'`, job)[0]!.n - (seq + 1);
    for (const line of text.split(/\r?\n/)) {
      if (room <= 0) break;
      const l = line.trim();
      if (!l || l.startsWith('#')) continue;
      let url: string | undefined, ref: string | undefined, input: string | undefined;
      if (jsonl) {
        try { const o = JSON.parse(l) as Record<string, unknown>; url = typeof o.url === 'string' ? o.url : undefined; ref = typeof o.ref === 'string' ? o.ref : undefined; input = typeof o.input === 'string' ? o.input : undefined; } catch { continue; }
      } else url = l;
      if (ref !== undefined && input !== undefined) {
        // Text the buyer extracted, from a public page it names (the review samples these pages).
        if (!allowedUrl(ref.split('#')[0]!, meta) || media && !allowedUrl(input, meta)) continue;
        this.addTask(job, spec, ++seq, ref, input.slice(0, 20_000), { url: ref.split('#')[0]! }); room--;
      } else if (url && allowedUrl(url, meta)) {
        if (media) { this.addTask(job, spec, ++seq, url, url, { url }); room--; }
        else if (!this.sql.exec(`SELECT 1 FROM crawl WHERE job = ? AND url = ?`, job, url.split('#')[0]!).length) {
          this.sql.exec(`INSERT INTO crawl (job, url, kind, state) VALUES (?, ?, 'page', 'todo')`, job, url.split('#')[0]!); room--;
        }
      }
    }
    if (!listUrl) {
      // from.urls: nothing to fetch for media; text pages are read by the next crawl steps.
      const left = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM crawl WHERE job = ? AND state = 'todo'`, job)[0]!.n;
      if (left === 0) this.sql.exec(`UPDATE jobs SET state = ?, ended = CASE WHEN ? = 'failed' THEN ? END WHERE id = ? AND state = 'preparing'`, seq >= 0 ? 'paused' : 'failed', seq >= 0 ? 'paused' : 'failed', this.now(), job);
    }
  }

  /** Reads up to `budget` URLs of preparing jobs. Returns true while there is more to read. */
  async crawlStep(fetchText: FetchText, budget = PAGES_PER_STEP): Promise<boolean> {
    // Preparing jobs, and watched jobs being checked again (their sitemap rows were set back to todo).
    const jobs = this.sql.exec<JobRow>(`SELECT id, spec, state, meta FROM jobs WHERE state = 'preparing'
      OR (state IN ('active', 'done', 'paused') AND meta LIKE '%"watch"%' AND id IN (SELECT job FROM crawl WHERE state = 'todo')) ORDER BY created`);
    for (const row of jobs) {
      if (budget <= 0) break;
      const spec = JSON.parse(row.spec) as JobSpec;
      const meta = JSON.parse(row.meta ?? '{}') as JobMeta;
      const todo = this.sql.exec<{ url: string; kind: string }>(
        `SELECT url, kind FROM crawl WHERE job = ? AND state = 'todo' ORDER BY kind DESC, rowid LIMIT ?`, row.id, budget);
      for (const item of todo) {
        budget--;
        const text = await fetchText(item.url).catch(() => null);
        if (this.job(row.id)?.state === 'cancelled') break; // cancelled meanwhile
        if (text === null) { this.sql.exec(`UPDATE crawl SET state = 'skipped' WHERE job = ? AND url = ?`, row.id, item.url); continue; }
        if (item.kind === 'sitemap') {
          const { pages, sitemaps, lastmod } = parseSitemap(text);
          const pageCount = () => this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM crawl WHERE job = ? AND kind = 'page'`, row.id)[0]!.n;
          for (const u of sitemaps.slice(0, 50)) if (allowedUrl(u, meta))
            this.sql.exec(`INSERT OR IGNORE INTO crawl (job, url, kind, state) VALUES (?, ?, 'sitemap', 'todo')`, row.id, u);
          let room = (meta.anyPublic ? MAX_SOURCE_URLS : MAX_PAGES) - pageCount();
          for (const u of pages) {
            if (room <= 0) break;
            if (!allowedUrl(u, meta)) continue;
            const page = u.split('#')[0]!, mod = lastmod[u] ?? null;
            const known = this.sql.exec<{ lastmod: string | null }>(`SELECT lastmod FROM crawl WHERE job = ? AND url = ?`, row.id, page)[0];
            if (known) {
              // Watched job: read the page again unless the sitemap says it has not changed.
              if (meta.watch && (mod === null || mod !== known.lastmod)) this.sql.exec(`UPDATE crawl SET state = 'todo', lastmod = ? WHERE job = ? AND url = ?`, mod, row.id, page);
              continue;
            }
            this.sql.exec(`INSERT INTO crawl (job, url, kind, state, lastmod) VALUES (?, ?, 'page', 'todo', ?)`, row.id, page, mod);
            room--;
          }
        } else if (item.kind === 'list') {
          this.addListed(row.id, spec, meta, item.url, text);
        } else if (taskInfo(spec).input === 'image') {
          this.addPageImages(row.id, spec, meta, item.url, text);
        } else {
          const page = extractPage(text);
          // Unchanged text (same hash as last time): nothing to do.
          const hash = await sha256Hex(page.title + '\n' + page.paragraphs.join('\n'));
          const before = this.sql.exec<{ hash: string | null }>(`SELECT hash FROM crawl WHERE job = ? AND url = ?`, row.id, item.url)[0]?.hash;
          this.sql.exec(`UPDATE crawl SET hash = ? WHERE job = ? AND url = ?`, hash, row.id, item.url);
          if (before === hash) { this.sql.exec(`UPDATE crawl SET state = 'done' WHERE job = ? AND url = ?`, row.id, item.url); continue; }
          // Generate jobs read bigger pieces (whole short pages): chunking.max characters, ~6 per word.
          const gen = spec.preset === 'generate';
          const maxWords = gen && spec.chunking?.unit === 'characters' ? Math.max(50, Math.floor(spec.chunking.max / 6)) : PASSAGE_WORDS;
          const passages = chunkParagraphs(page.paragraphs, maxWords);
          let seq = this.sql.exec<{ n: number | null }>(`SELECT MAX(seq) AS n FROM tasks WHERE job = ?`, row.id)[0]!.n ?? -1;
          passages.forEach((p, k) => this.addTask(row.id, spec, ++seq, `${item.url}#${k}`, k === 0 && page.title && !gen ? `${page.title}. ${p}` : p, { title: page.title || item.url, url: item.url }));
        }
        this.sql.exec(`UPDATE crawl SET state = 'done' WHERE job = ? AND url = ?`, row.id, item.url);
      }
      const left = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM crawl WHERE job = ? AND state = 'todo'`, row.id)[0]!.n;
      if (left === 0 && row.state !== 'preparing') {
        // A watched job's check is over: new tasks (if any) make a finished job active again.
        this.sql.exec(`UPDATE jobs SET state = 'active' WHERE id = ? AND state = 'done' AND id IN (SELECT job FROM tasks WHERE kind = 'work' AND state = 'queued')`, row.id);
      }
      if (left === 0 && this.job(row.id)?.state === 'preparing') {
        const tasks = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE job = ? AND kind = 'work'`, row.id)[0]!.n;
        if (tasks > 0) this.sql.exec(`UPDATE jobs SET state = ? WHERE id = ?`, meta.hold === 'held' ? 'paused' : 'active', row.id);
        else this.sql.exec(`UPDATE jobs SET state = 'failed', ended = ${this.now()}, meta = ? WHERE id = ?`,
          JSON.stringify({ ...meta, error: meta.anyPublic ? 'No readable public inputs found at the order\'s source.' : taskInfo(spec).input === 'image' ? (meta.onlyMissingAlt ? 'No public images without alt text found on the sitemap\'s pages.' : 'No public images found on the sitemap\'s pages.') : 'No readable pages found from the sitemap.' }), row.id);
      }
    }
    return this.sql.exec(`SELECT 1 FROM jobs WHERE state = 'preparing' LIMIT 1`).length > 0
      || this.sql.exec(`SELECT 1 FROM crawl c JOIN jobs j ON j.id = c.job WHERE c.state = 'todo' AND j.state IN ('active', 'done', 'paused') LIMIT 1`).length > 0;
  }

  /**
   * Starts the check of every watched job whose interval has passed: its sitemaps are read again on the
   * next crawl steps. Called on demand (leases, alarms), never on a timer per job. Returns true if any started.
   */
  dueWatches(): boolean {
    let started = false;
    for (const row of this.sql.exec<JobRow>(`SELECT id, spec, state, meta FROM jobs WHERE state IN ('active', 'done') AND meta LIKE '%"watch"%'`)) {
      const meta = JSON.parse(row.meta ?? '{}') as JobMeta;
      if (!meta.watch || this.now() - meta.watch.lastCheck < meta.watch.everyHours * 3600_000) continue;
      meta.watch.lastCheck = this.now();
      this.sql.exec(`UPDATE jobs SET meta = ? WHERE id = ?`, JSON.stringify(meta), row.id);
      this.sql.exec(`UPDATE crawl SET state = 'todo' WHERE job = ? AND kind = 'sitemap'`, row.id);
      started = true;
    }
    return started;
  }

  /**
   * One task per public image of a page (https, public host, not tiny, not SVG). An image shown on
   * several pages is done once: the crawl table remembers it.
   */
  private addPageImages(job: string, spec: JobSpec, meta: JobMeta, pageUrl: string, html: string) {
    const page = extractPage(html);
    let seq = this.sql.exec<{ n: number | null }>(`SELECT MAX(seq) AS n FROM tasks WHERE job = ?`, job)[0]!.n ?? -1;
    const count = () => this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM crawl WHERE job = ? AND kind = 'image'`, job)[0]!.n;
    let room = MAX_IMAGES - count();
    for (const img of imagesOfPage(html, pageUrl, isPublicUrl, decodeEntities)) {
      if (room <= 0) break;
      if (meta.onlyMissingAlt && img.alt !== null) continue;
      if (this.sql.exec(`SELECT 1 FROM crawl WHERE job = ? AND url = ?`, job, img.src).length) continue;
      this.sql.exec(`INSERT INTO crawl (job, url, kind, state) VALUES (?, ?, 'image', 'done')`, job, img.src);
      this.addTask(job, spec, ++seq, img.src, img.src, { title: page.title || pageUrl, url: pageUrl, alt: img.alt });
      room--;
    }
  }

  /** All jobs, newest first. */
  jobs(): JobStatus[] {
    return this.sql.exec<{ id: string }>(`SELECT id FROM jobs WHERE state != 'erasing' ORDER BY created DESC`).map(r => this.status(r.id)!);
  }

  /**
   * For the dashboard overview (overview.ts): running jobs with their progress (newest first, at most
   * `limit`) and the last few finished ones. Index reads only: jobs by (state, created), tasks by job.
   */
  overview(limit = 8): { running: Array<JobStatus & { kind: JobKind }>; finished: Array<{ id: string; name: string; state: string; created: number; kind: JobKind }> } {
    const pick = (states: string, n: number) => this.sql.exec<{ id: string; spec: string; state: string; created: number }>(
      `SELECT id, spec, state, created FROM jobs WHERE state IN (${states}) ORDER BY created DESC LIMIT ?`, n);
    const running = pick(`'preparing', 'active', 'paused'`, limit).map(r => ({ ...this.status(r.id)!, kind: jobKind(JSON.parse(r.spec) as JobSpec) }));
    const finished = pick(`'done', 'failed'`, 5).map(r => {
      const sp = JSON.parse(r.spec) as JobSpec;
      return { id: r.id, name: sp.name, state: r.state, created: r.created, kind: jobKind(sp) };
    });
    return { running, finished };
  }

  /** Private fleet: accepted results per contributor key since `since` (ms), through the results_at index. */
  fleetWork(since: number): Array<{ contributor: string; n: number }> {
    return this.sql.exec<{ contributor: string; n: number }>(`SELECT contributor, COUNT(*) AS n FROM results WHERE at > ? GROUP BY contributor`, since);
  }

  /**
   * The search index a widget should use when it asks for job "latest": the newest finished search
   * index, else the newest one still being built (keyword matching covers what isn't indexed yet).
   */
  latestSearch(): string | null {
    const rows = this.sql.exec<{ id: string; spec: string; state: string }>(`SELECT id, spec, state FROM jobs WHERE state IN ('done', 'active', 'preparing') ORDER BY created DESC`);
    const search = rows.filter(r => { const sp = JSON.parse(r.spec) as JobSpec; return sp.preset === 'embed' || sp.task === 'feature-extraction'; });
    return (search.find(r => r.state === 'done') ?? search[0])?.id ?? null;
  }

  /** Passages of a job for search widgets: ref, title, url and text. Public: it is the site's public text. */
  catalog(id: string): Array<{ ref: string; title: string; url: string; text: string }> {
    if (!this.job(id)) return [];
    return this.sql.exec<{ ref: string; input: string; meta: string | null }>(
      `SELECT ref, input, meta FROM tasks WHERE job = ? AND kind = 'work' ORDER BY seq`, id).map(r => {
      const m = JSON.parse(r.meta ?? '{}') as { title?: string; url?: string };
      const text = m.title && r.input.startsWith(m.title + '. ') ? r.input.slice(m.title.length + 2) : r.input;
      return { ref: r.ref, title: m.title ?? r.ref, url: m.url ?? '', text };
    });
  }

  getConfig(key: string): string | null { return this.sql.exec<{ value: string }>('SELECT value FROM config WHERE key = ?', key)[0]?.value ?? null; }
  setConfig(key: string, value: string | null) {
    if (value === null) this.sql.exec('DELETE FROM config WHERE key = ?', key);
    else this.sql.exec('INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)', key, value);
  }

  setJobState(id: string, state: 'active' | 'paused' | 'cancelled'): boolean {
    const job = this.job(id);
    if (!job || job.state === 'done' || job.state === 'cancelled' || job.state === 'failed') return false;
    if (job.state === 'preparing' && state !== 'cancelled') {
      // A buyer order's job still reading its source: remember the decision, the crawl applies it at the end.
      const meta = JSON.parse(job.meta ?? '{}') as JobMeta;
      if (!meta.hold) return false;
      this.sql.exec('UPDATE jobs SET meta = ? WHERE id = ?', JSON.stringify({ ...meta, hold: state === 'active' ? 'released' : 'held' }), id);
      return true;
    }
    this.sql.exec('UPDATE jobs SET state = ?, ended = ?, warned = NULL WHERE id = ?', state, state === 'cancelled' ? this.now() : null, id);
    return true;
  }

  status(id: string): JobStatus | null {
    const job = this.job(id);
    if (!job) return null;
    const c = this.sql.exec<{ state: string; n: number; v: number }>(
      `SELECT state, COUNT(*) AS n, SUM(verified) AS v FROM tasks WHERE job = ? AND kind = 'work' GROUP BY state`, id);
    const count = (s: string) => c.find(r => r.state === s)?.n ?? 0;
    const tasks = c.reduce((s, r) => s + r.n, 0);
    const meta = JSON.parse(job.meta ?? '{}') as JobMeta;
    const st: JobStatus = {
      id, name: (JSON.parse(job.spec) as JobSpec).name, state: job.state, created: job.created, tasks,
      done: count('done'), verified: c.find(r => r.state === 'done')?.v ?? 0, leased: count('leased'), queued: count('queued'), failed: count('failed')
    };
    if (meta.sitemap) {
      const p = this.sql.exec<{ state: string; n: number }>(`SELECT state, COUNT(*) AS n FROM crawl WHERE job = ? AND kind = 'page' GROUP BY state`, id);
      const n = (s: string) => p.find(r => r.state === s)?.n ?? 0;
      st.pages = { found: n('todo') + n('done') + n('skipped'), read: n('done'), skipped: n('skipped') };
      if (meta.watch) st.watch = { everyHours: meta.watch.everyHours, lastCheck: meta.watch.lastCheck };
    }
    if (meta.error) st.error = meta.error;
    const ex = this.sql.exec<{ budget: number; spent: number }>('SELECT budget, spent FROM exchange WHERE job = ?', id)[0];
    if (ex) st.exchange = { budget: ex.budget, spent: ex.spent };
    if (['done', 'cancelled', 'failed'].includes(job.state)) {
      const ended = this.sql.exec<{ e: number }>('SELECT COALESCE(ended, created) AS e FROM jobs WHERE id = ?', id)[0]!.e;
      st.erases = this.inUse().has(id) ? null : ended + RESULT_DAYS * DAY;
    }
    return st;
  }

  /**
   * A standing market job (house bid) in which every task left only waits for a second device that has not come
   * for 10 minutes: those single results are kept as done and unverified, like the tasks that are not sampled
   * for a second check, if their contributor is trusted. A task whose results disagree is given up. Without
   * this, one connected computer alone would stop the bid for good. Returns whether the job is now done.
   */
  closeStalledRound(id: string): boolean {
    const job = this.job(id);
    if (!job || job.state !== 'active') return false;
    const left = (more: string) => this.sql.exec<{ id: string }>(`SELECT id FROM tasks WHERE job = ? AND kind = 'work' AND state IN ('queued', 'leased') ${more}`, id);
    if (left(`AND NOT EXISTS (SELECT 1 FROM results r WHERE r.task = tasks.id) LIMIT 1`).length) return false;
    const tasks = left('LIMIT 500').map(t => ({ id: t.id, results: this.sql.exec<{ output: string; at: number; ok: number }>(
      'SELECT r.output, r.at, (c.accepted >= ? AND c.banned = 0) AS ok FROM results r JOIN contributors c ON c.key = r.contributor WHERE r.task = ?', this.trustAfter, t.id) }));
    if (tasks.some(t => t.results.some(r => this.now() - r.at < 600_000 || !r.ok))) return false;
    for (const t of tasks) {
      if (t.results.length === 1) this.sql.exec(`UPDATE tasks SET state = 'done', lease = NULL, result = ?, verified = 0 WHERE id = ?`, t.results[0]!.output, t.id);
      else this.sql.exec(`UPDATE tasks SET state = 'failed', lease = NULL WHERE id = ?`, t.id);
    }
    this.finishJobIfDone(id);
    return this.job(id)?.state === 'done';
  }

  /** The job spec: public, since every contributor receives it. */
  spec(id: string): JobSpec | null { const j = this.job(id); return j ? JSON.parse(j.spec) as JobSpec : null; }

  /** Finished results in input order. */
  results(id: string, after = -1, limit = 500): Array<{ seq: number; ref: string; output: unknown; verified: boolean; words?: Array<[string, number]> }> {
    if (!this.job(id)) return []; // unknown, or being erased
    return this.sql.exec<{ seq: number; ref: string; result: string; verified: number; detail: string | null }>(
      `SELECT seq, ref, result, verified, detail FROM tasks WHERE job = ? AND kind = 'work' AND state = 'done' AND seq > ? ORDER BY seq LIMIT ?`,
      id, after, Math.min(limit, 1000)
    ).map(r => ({ seq: r.seq, ref: r.ref, output: JSON.parse(r.result), verified: r.verified === 1, ...(r.detail ? { words: JSON.parse(r.detail) } : {}) }));
  }

  /** Inputs given up as unreadable ("skipped: …" from browsers), with the last reason given. */
  skipped(id: string, limit = 5000): Array<{ ref: string; input: string; reason: string }> {
    return this.sql.exec<{ ref: string; input: string; reason: string }>(
      `SELECT ref, input, reason FROM tasks WHERE job = ? AND kind = 'work' AND state = 'failed' AND reason IS NOT NULL ORDER BY seq LIMIT ?`, id, limit);
  }

  /** Where each finished task's input came from (page URL, title, existing alt), for exports. */
  sources(id: string, after = -1, limit = 1000): Array<{ seq: number; input: string; meta: TaskMeta }> {
    return this.sql.exec<{ seq: number; input: string; meta: string | null }>(
      `SELECT seq, input, meta FROM tasks WHERE job = ? AND kind = 'work' AND state = 'done' AND seq > ? ORDER BY seq LIMIT ?`, id, after, Math.min(limit, 1000)
    ).map(r => ({ seq: r.seq, input: r.input, meta: JSON.parse(r.meta ?? '{}') as TaskMeta }));
  }

  /** What runs on this site now, for the consent banner. Public. */
  info(): Array<{ id: string; name: string; task: string; preset?: string; model: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes']; tasks: number; done: number; devices?: 'computers';
    alternates?: Array<{ model: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes'] }> }> {
    return this.sql.exec<JobRow>(`SELECT id, spec, state FROM jobs WHERE state = 'active' ORDER BY priority, created`).flatMap(row => {
      const spec = JSON.parse(row.spec) as JobSpec;
      if (spec.modes && !spec.modes.includes('own')) return []; // sold through the market only: not this site's own work
      const st = this.status(row.id)!;
      return { id: row.id, name: spec.name, task: spec.task, preset: spec.preset, model: spec.model.id, dtype: spec.model.dtype, bytes: spec.model.bytes, tasks: st.tasks, done: st.done,
        ...(spec.devices === 'computers' ? { devices: 'computers' as const } : {}),
        ...(spec.alternates?.length ? { alternates: spec.alternates.map(a => ({ model: a.model.id, dtype: a.model.dtype, bytes: a.model.bytes })) } : {}) };
    });
  }

  // ---- Leases ----

  /**
   * Leases work. Without `outside`, any active job (the site's own visitors). With it, a visitor of
   * another site: only jobs open to that mode, and for exchange only as much as the job's credits cover.
   */
  lease(req: LeaseRequest, outside?: Outside, fleetOrg: string | null = null): LeaseResponse & { cost?: number } {
    if (this.stopped()) return { lease: null, retryAfter: 600, reason: 'Work for this site is stopped by the platform.' };
    const who = this.contributor(req.contributor);
    if (who.banned) return { lease: null, retryAfter: 3600, reason: 'This contributor key is not accepted on this site.' };
    this.expireLeases();

    const jobs = this.sql.exec<JobRow>(`SELECT id, spec, state FROM jobs WHERE state = 'active' ORDER BY priority, created`);
    const target = req.device.mobile ? MOBILE_LEASE_SECONDS : LEASE_TARGET_SECONDS;
    for (const row of jobs) {
      const spec = JSON.parse(row.spec) as JobSpec;
      // The privacy lease filter (SPEC §6.5): private-fleet work only to a device proven to be in this queue's organization.
      if (!canLease(levelOf(spec), { queueOrg: this.fleetOrg(), fleetOrg: outside ? null : fleetOrg, encrypted: req.device.fhe === true })) continue;
      // A job sold only through the market (repeatJob) is not done for free by its own site's readers.
      if (!outside && spec.modes && !spec.modes.includes('own')) continue;
      // Fleet devices and capacity providers selling idle time take open-level work only.
      if (outside?.mode === 'market' && outside.openOnly && levelOf(spec) !== 'open') continue;
      if (outside?.mode === 'market' && row.id !== outside.job) continue;
      // Jobs limited to computers (SPEC §11) skip phones and tablets.
      if (spec.devices === 'computers' && req.device.mobile) continue;
      // Donated math work (spec math.ts): only jobs open to it, and those jobs only to it.
      if (outside && (outside.mode === 'math') !== !!spec.modes?.includes('math')) continue;
      if (outside && 'ownOnly' in outside && outside.ownOnly && spec.modes && !spec.modes.includes('own')) continue;
      let available = Infinity;
      if (outside?.mode === 'exchange') {
        available = this.available(row.id);
        if (available <= 0) continue;
      }
      if (outside?.mode === 'market') available = outside.limit;
      // Paid work: a seller must not confirm its own answers with a second key, so every opinion on a task comes from another site.
      const sold = outside?.mode === 'market' ? outside.via : null;
      for (const backend of req.device.backends) {
        const ranked = rankVariants(spec, backend, req.device, req.rates);
        if (!ranked.length) continue;
        const queued = (variant: number, n: number, fresh: boolean) => this.sql.exec<{ id: string; input: string }>(
          `SELECT id, input FROM tasks WHERE job = ? AND kind = 'work' AND state = 'queued'
             AND (backend_lock IS NULL OR backend_lock = ?)
             AND (variant_lock IS NULL OR variant_lock = ?)
             AND NOT EXISTS (SELECT 1 FROM results rc WHERE rc.task = tasks.id AND rc.contributor = ?)
             AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM results rv WHERE rv.task = tasks.id AND rv.via = ?))
             ${fresh ? 'AND NOT EXISTS (SELECT 1 FROM results r WHERE r.task = tasks.id AND r.variant = ?)' : 'AND ? IS NOT NULL'}
           ORDER BY seq LIMIT ?`, row.id, backend, variant, req.contributor, sold, sold, variant, n);
        // Crowd jobs: votes should come from different models. The device takes the best model it
        // fits that has not voted on some queued task yet; only if every model it fits has, the best one.
        let pick = ranked[0]!, work: Array<{ id: string; input: string }> = [];
        if (crowdOf(spec) > 1) {
          for (const v of ranked.slice(0, 3)) {
            work = queued(v.index, leaseSize(req.rates?.[leaseRateKey(v.job.model.sha256, backend)], target), true);
            if (work.length) { pick = v; break; }
          }
        }
        // Otherwise the best model it fits that has work: duplicate checks wait for a second result of the
        // same model (variant_lock), so a device may serve a lower rung of the ladder when the top one has none.
        if (!work.length) for (const v of ranked) {
          work = queued(v.index, leaseSize(req.rates?.[leaseRateKey(v.job.model.sha256, backend)], target), false);
          if (work.length) { pick = v; break; }
        }
        const run = pick.job;
        let cost = 0;
        if (outside?.mode === 'exchange' || outside?.mode === 'market') {
          const fit: typeof work = [];
          for (const t of work) {
            const price = taskPrice(run, t.input);
            if (price === null || cost + price > available) break;
            cost += price; fit.push(t);
          }
          work = fit;
        }
        if (work.length === 0) continue;

        const tasks = [...work];
        // Known-answer tasks, mixed in unseen. Not every lease: on average known_answer_rate per task.
        // Known answers come from the main model; other models are checked by the crowd vote instead.
        const firstCheck = pick.index === 0 && who.accepted < this.trustAfter &&
          this.sql.exec(`SELECT 1 FROM results r JOIN tasks t ON t.id = r.task WHERE r.contributor = ? AND t.job = ? AND t.kind = 'canary' LIMIT 1`, req.contributor, row.id).length === 0;
        if (firstCheck || (pick.index === 0 && this.random() < Math.min(1, work.length * spec.verification.known_answer_rate))) {
          const [canary] = this.sql.exec<{ id: string; input: string }>(
            `SELECT id, input FROM tasks WHERE job = ? AND kind = 'canary'
               AND NOT EXISTS (SELECT 1 FROM results rc WHERE rc.task = tasks.id AND rc.contributor = ?) ORDER BY RANDOM() LIMIT 1`, row.id, req.contributor);
          if (canary) tasks.splice(Math.floor(this.random() * (tasks.length + 1)), 0, canary);
        }

        const lease = crypto.randomUUID();
        const expires = this.now() + LEASE_TTL_SECONDS * 1000;
        for (const t of work) this.sql.exec(`UPDATE tasks SET state = 'leased', lease = ?, lease_expires = ? WHERE id = ?`, lease, expires, t.id);
        this.sql.exec('INSERT INTO leases (id, contributor, job, backend, tasks, expires, via, mode, cost, variant, device, mobile) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          lease, req.contributor, row.id, backend, JSON.stringify(tasks.map(t => t.id)), expires, outside?.via ?? null, outside?.mode ?? 'own', cost, pick.index, outside?.device ? 1 : 0, req.device.mobile ? 1 : 0);
        // The browser gets the job as it should run it: with the model picked for it.
        return { lease, expires, job: run, backend, tasks, mode: outside?.mode ?? 'own', ...(outside?.mode === 'market' ? { cost } : {}) };
      }
    }
    return { lease: null, retryAfter: 60, reason: 'No work that fits this device right now.' };
  }

  submit(req: SubmitRequest): SubmitResponse & { settlement?: Settlement } {
    const lease = this.sql.exec<LeaseRow>('SELECT * FROM leases WHERE id = ?', req.lease)[0];
    const total = Array.isArray(req.results) ? req.results.length : 0;
    if (!lease || lease.contributor !== req.contributor || lease.closed || lease.expires < this.now())
      return { accepted: 0, rejected: total };
    this.sql.exec('UPDATE leases SET closed = 1 WHERE id = ?', lease.id);

    const spec = JSON.parse(this.job(lease.job)!.spec) as JobSpec;
    const run = variants(spec)[lease.variant ?? 0]?.job ?? spec;
    const crowd = crowdOf(spec);
    const kind = outputKind(spec);
    const tolerance = spec.verification.tolerance ?? DEFAULT_TOLERANCE[kind];
    // Preset "generate": outputs are checked against the job's mode (exact label, JSON schema) and compared per mode.
    const gen = spec.preset === 'generate' ? generateParams(spec.params) : null;
        const metric = textMetric(spec);
    // Encrypted results: SEAL evaluation is deterministic, so honest duplicates match byte for byte.
    const same = (a: unknown, b: unknown) => spec.runtime === 'fhe' || isFactorJob(spec) ? a === b : (gen ? sameGenerated(gen, a, b, spec.verification.tolerance) : sameResult(kind, a, b, tolerance, metric));
    const maxBytes = spec.output.max_bytes ?? DEFAULT_MAX_OUTPUT;
    const inLease = new Set<string>(JSON.parse(lease.tasks));
    // Transcripts stuck in a loop (a known Whisper failure) are rejected, never stored.
    const runawayCheck = spec.task === 'automatic-speech-recognition';
    const fleet = levelOf(spec) === 'private-fleet' ? spec.fleet! : null;
    const trusted = this.contributor(req.contributor).accepted >= this.trustAfter;
    let accepted = 0, rejected = 0, worth = 0, workDone = 0, units = 0;
    const checks = noChecks();
    const tally = (k: ResultKind, input?: string) => {
      if (fleet) return;
      checks.count[k]++; checks.milli[k] += input === undefined ? 0 : taskPrice(run, input) ?? 0;
      if (!trusted) checks.fresh++;
    };

    for (const r of req.results ?? []) {
      if (!r || typeof r !== 'object' || typeof r.id !== 'string') { rejected++; continue; }
      const task = inLease.has(r.id) ? this.task(r.id) : undefined;
      inLease.delete(r.id);
      if (!task || (task.kind === 'work' && task.lease !== lease.id)) { rejected++; continue; }
      if ('error' in r) {
        const reason = typeof r.error === 'string' && r.error.startsWith(SKIPPED) ? r.error.slice(SKIPPED.length, SKIPPED.length + 200) : null;
        if (task.kind === 'work') this.failed(task.id, reason);
        tally('refused'); rejected++; continue;
      }

      const text = JSON.stringify(r.output);
      // Private-fleet results: ciphertext (e2e) or { ack: true } (hybrid) only, never content in clear.
      if (fleet && (task.kind !== 'work' || !fleetOutputOk(r.output, fleet) || (text?.length ?? Infinity) > maxBytes * 1.5 + 64)) {
        if (task.kind === 'work') this.failed(task.id);
        rejected++; continue;
      }
      if (fleet) {
        this.sql.exec('INSERT OR REPLACE INTO results (task, contributor, backend, output, at) VALUES (?, ?, ?, ?, ?)', task.id, req.contributor, lease.backend, text, this.now());
        // Opt-in duplicate check: keep both ciphertexts (a second device runs the task), never compare here.
        const n = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM results WHERE task = ?', task.id)[0]!.n;
        if (task.dup && n < 2) this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE id = ?`, task.id);
        else this.sql.exec(`UPDATE tasks SET state = 'done', lease = NULL, result = COALESCE(result, ?), verified = 0 WHERE id = ?`, text, task.id);
        accepted++; workDone++;
        continue;
      }
      if (text === undefined || text.length > maxBytes || !(gen ? checkGenerated(gen, r.output) : wellFormed(kind, r.output))
          || (runawayCheck && typeof r.output === 'string' && isRunaway(r.output))) {
        if (task.kind === 'work') this.failed(task.id);
        tally('refused', task.input); rejected++; continue;
      }

      if (task.kind === 'canary') {
        tally('tests', task.input);
        const expected = (JSON.parse(task.expected!) as Partial<Record<Backend, unknown>>)[lease.backend];
        this.sql.exec('INSERT OR REPLACE INTO results (task, contributor, backend, output, at) VALUES (?, ?, ?, ?, ?)',
          task.id, req.contributor, lease.backend, text, this.now());
        if (expected !== undefined && !same(r.output, expected)) { this.strike(req.contributor, 2); rejected++; }
        else accepted++;
        continue;
      }

      const copy = (task.dup || crowd > 1) && this.sql.exec('SELECT 1 FROM results WHERE task = ? LIMIT 1', task.id).length > 0;
      tally(copy ? 'copies' : 'useful', task.input);
      this.sql.exec('INSERT OR REPLACE INTO results (task, contributor, backend, output, at, variant, via) VALUES (?, ?, ?, ?, ?, ?, ?)',
        task.id, req.contributor, lease.backend, text, this.now(), lease.variant ?? 0, lease.mode === 'market' ? lease.via : null);
      if (crowd > 1) this.settleCrowd(task, spec, crowd);
      else {
        if (!trusted && !task.dup) { this.sql.exec('UPDATE tasks SET dup = 1 WHERE id = ?', task.id); task.dup = 1; }
        this.settle(task, kind, same, lease.backend, text, lease.variant ?? 0);
      }
      accepted++;
      workDone++;
      worth += taskPrice(run, task.input) ?? 0;
      units += taskUnits(run, task.input);
    }

    // Tasks in the lease that came back without a result go back to the queue.
    for (const id of inLease) { const t = this.task(id); if (t?.kind === 'work' && t.lease === lease.id) this.requeue(id); }
    if (accepted) this.sql.exec('UPDATE contributors SET accepted = accepted + ? WHERE key = ?', accepted, req.contributor);
    // Exchange work is paid from the job's credits; never more than it set aside (the reservation covers it).
    if (lease.mode === 'exchange') {
      worth = Math.min(worth, lease.cost);
      this.sql.exec('UPDATE exchange SET spent = spent + ? WHERE job = ?', worth, lease.job);
    }
    // Market work is paid by the market for at most what the claim covered.
    if (lease.mode === 'market') worth = Math.min(worth, lease.cost);
    this.finishJobIfDone(lease.job);
    const busySeconds = Math.min(Math.max(Number(req.busySeconds) || 0, 0), LEASE_TTL_SECONDS);
    const settlement: Settlement = { mode: lease.mode, via: lease.via, job: lease.job, milli: worth, tasks: workDone, contributor: lease.contributor, busySeconds, visit: req.visit === true, device: !!lease.device, mobile: !!lease.mobile, checks };
    if (workDone > 0 && !hasMeasuredSpeed(spec)) settlement.sample = { model: spec.model.sha256, label: spec.model.id, unit: speedUnit(spec), units };
    return { accepted, rejected, settlement };
  }

  /** Lease id and job of a submit, before it is processed (the market settles by lease). */
  leaseOf(id: string) { return this.sql.exec<{ id: string; mode: LeaseMode }>('SELECT id, mode FROM leases WHERE id = ?', id)[0]; }

  /**
   * Work a job has not finished yet, in millicredits (queued and out on lease), for market bids.
   * Reads at most `cap` tasks: an auction only needs to know whether there is more than one interval's
   * worth, and Durable Object storage bills every row read.
   */
  remainingMilli(job: string, cap = 100): number {
    const row = this.job(job);
    if (!row || row.state !== 'active') return 0;
    const spec = JSON.parse(row.spec) as JobSpec;
    return this.sql.exec<{ input: string }>(`SELECT input FROM tasks WHERE job = ? AND kind = 'work' AND state IN ('queued', 'leased') LIMIT ?`, job, cap)
      .reduce((s, t) => s + (taskPrice(spec, t.input) ?? 0), 0);
  }

  // ---- Exchange ----

  /** Millicredits a job can still pay outside capacity: set aside − spent − reserved by open leases. */
  available(job: string): number {
    const ex = this.sql.exec<{ budget: number; spent: number }>('SELECT budget, spent FROM exchange WHERE job = ?', job)[0];
    if (!ex) return 0;
    const reserved = this.sql.exec<{ r: number | null }>(
      `SELECT SUM(cost) AS r FROM leases WHERE job = ? AND mode = 'exchange' AND closed = 0 AND expires >= ?`, job, this.now())[0]!.r ?? 0;
    return ex.budget - ex.spent - reserved;
  }

  /** Adds credits set aside for a job (after the ledger moved them to the job's escrow). */
  addBudget(job: string, milli: number): boolean {
    const j = this.job(job);
    if (!j || !['active', 'paused', 'preparing'].includes(j.state)) return false;
    this.sql.exec('INSERT INTO exchange (job, budget) VALUES (?, ?) ON CONFLICT (job) DO UPDATE SET budget = budget + excluded.budget', job, milli);
    return true;
  }

  /**
   * Credits to return from a finished or cancelled job: what is neither spent nor still reserved by
   * open leases. Marks them returned (the caller moves them back in the ledger).
   */
  takeRefund(job: string): number {
    const j = this.job(job);
    if (!j || ['active', 'paused', 'preparing'].includes(j.state)) return 0;
    const left = this.available(job);
    if (left <= 0) return 0;
    this.sql.exec('UPDATE exchange SET budget = budget - ? WHERE job = ?', left, job);
    return left;
  }

  /** Keeps a ledger write for a later retry. */
  keepUnsettled(item: unknown) { this.sql.exec('INSERT INTO unsettled (item) VALUES (?)', JSON.stringify(item)); }
  unsettled(): Array<{ id: number; item: any }> {
    return this.sql.exec<{ id: number; item: string }>('SELECT id, item FROM unsettled ORDER BY id LIMIT 50').map(r => ({ id: r.id, item: JSON.parse(r.item) }));
  }
  dropUnsettled(id: number) { this.sql.exec('DELETE FROM unsettled WHERE id = ?', id); }

  // ---- Retention ----

  /** Finished jobs whose results are in use and kept: the search index widgets read, and watched (perpetual) jobs. */
  private inUse(): Set<string> {
    const keep = new Set<string>();
    const search = this.latestSearch();
    if (search) keep.add(search);
    for (const r of this.sql.exec<{ id: string }>(`SELECT id FROM jobs WHERE meta LIKE '%"watch"%' AND state != 'erasing'`)) keep.add(r.id);
    return keep;
  }

  /**
   * Erases the results of jobs that ended more than RESULT_DAYS ago, except those in use, and finds the jobs to warn
   * about (WARN_DAYS before; once each). Jobs whose unspent exchange credits are not returned yet wait.
   */
  retention(): { warn: Array<{ id: string; name: string; erases: number }>; erased: Array<{ id: string; name: string }> } {
    const now = this.now(), keep = this.inUse(), warn: Array<{ id: string; name: string; erases: number }> = [], erased: Array<{ id: string; name: string }> = [];
    const rows = this.sql.exec<{ id: string; spec: string; e: number; warned: number | null }>(
      `SELECT id, spec, COALESCE(ended, created) AS e, warned FROM jobs WHERE state IN ('done', 'cancelled', 'failed')`);
    for (const r of rows) {
      if (keep.has(r.id)) continue;
      const name = (JSON.parse(r.spec) as JobSpec).name, erases = r.e + RESULT_DAYS * DAY;
      if (erases <= now) {
        if (this.available(r.id) > 0) continue;
        this.sql.exec(`UPDATE jobs SET state = 'erasing' WHERE id = ?`, r.id);
        erased.push({ id: r.id, name });
      } else if (erases - WARN_DAYS * DAY <= now && !r.warned) {
        this.sql.exec('UPDATE jobs SET warned = ? WHERE id = ?', now, r.id);
        warn.push({ id: r.id, name, erases });
      }
    }
    return { warn, erased };
  }

  /** The owner erases a finished job now. */
  deleteJob(id: string): { ok: true } | { error: string; status: number } {
    const j = this.job(id);
    if (!j) return { error: 'job not found', status: 404 };
    if (!['done', 'cancelled', 'failed'].includes(j.state)) return { error: 'Only a finished or cancelled job can be deleted: cancel it first.', status: 409 };
    if (this.available(id) > 0) return { error: 'Unspent credits of this job are being returned. Try again in a few minutes.', status: 409 };
    this.sql.exec(`UPDATE jobs SET state = 'erasing' WHERE id = ?`, id);
    return { ok: true };
  }

  /** One step of erasing (at most ERASE_ROWS tasks and their results). Returns whether more remains. */
  eraseStep(): boolean {
    const job = this.sql.exec<{ id: string }>(`SELECT id FROM jobs WHERE state = 'erasing' LIMIT 1`)[0];
    if (!job) return false;
    const ids = this.sql.exec<{ id: string }>('SELECT id FROM tasks WHERE job = ? LIMIT ?', job.id, ERASE_ROWS).map(r => r.id);
    for (const t of ids) { this.sql.exec('DELETE FROM results WHERE task = ?', t); this.sql.exec('DELETE FROM tasks WHERE id = ?', t); }
    if (ids.length === ERASE_ROWS) return true;
    for (const table of ['leases', 'crawl', 'exchange']) this.sql.exec(`DELETE FROM ${table} WHERE job = ?`, job.id);
    this.sql.exec('DELETE FROM jobs WHERE id = ?', job.id);
    return this.sql.exec(`SELECT 1 FROM jobs WHERE state = 'erasing' LIMIT 1`).length > 0;
  }

  /** Jobs with exchange credits whose leftovers may need returning. */
  exchangeJobs(): string[] { return this.sql.exec<{ job: string }>('SELECT job FROM exchange').map(r => r.job); }

  /** Active jobs open to outside capacity, for the exchange directory. */
  openWork(): OpenWork[] {
    const out: OpenWork[] = [];
    if (this.stopped()) return out;
    for (const row of this.sql.exec<JobRow>(`SELECT id, spec, state FROM jobs WHERE state = 'active'`)) {
      const spec = JSON.parse(row.spec) as JobSpec;
      const base = { job: row.id, task: spec.task, preset: spec.preset, model: { id: spec.model.id, sha256: spec.model.sha256, dtype: spec.model.dtype, bytes: spec.model.bytes } };
      const queued = this.sql.exec(`SELECT 1 FROM tasks WHERE job = ? AND kind = 'work' AND state = 'queued' LIMIT 1`, row.id).length > 0;
      if (!queued) continue;
      const available = this.available(row.id);
      if (available > 0) out.push({ ...base, kind: 'exchange', available });
    }
    return out;
  }

  // ---- Verification ----

  /**
   * Crowd voting (SPEC.md §6.3): a task is done once `crowd` contributors have transcribed it. Their
   * transcripts are combined by a weighted vote; the consensus is the result, with each word's
   * confidence kept in `detail`. A contributor far from the consensus is set aside and one more vote
   * is asked for (at most CROWD_EXTRA times); repeated outliers earn strikes.
   */
  private settleCrowd(task: TaskRow, spec: JobSpec, crowd: number) {
    const all = this.sql.exec<{ contributor: string; output: string; variant: number; outlier: number }>(
      'SELECT contributor, output, variant, outlier FROM results WHERE task = ? ORDER BY at, contributor', task.id);
    const votes = all.filter(r => !r.outlier);
    if (votes.length < crowd) {
      this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE id = ?`, task.id);
      return;
    }
    const weights = variants(spec).map(v => v.weight);
    const vote = (rs: typeof votes) => consensus(rs.map(r => ({ text: String(JSON.parse(r.output)), weight: weights[r.variant] ?? 1 })));
    let c = vote(votes);
    const bad = outliers(c);
    if (bad.length) {
      for (const i of bad) {
        const who = votes[i]!.contributor;
        this.sql.exec('UPDATE results SET outlier = 1 WHERE task = ? AND contributor = ?', task.id, who);
        // Honest browsers are outvoted now and then on hard audio (about 1 vote in 100 on the bench),
        // so one outlier is not a strike: a pattern is (CROWD_STRIKE_AFTER outliers, over 20% of their votes).
        const [n] = this.sql.exec<{ votes: number; bad: number }>(
          'SELECT COUNT(*) AS votes, SUM(outlier) AS bad FROM results WHERE contributor = ?', who);
        if (n && n.bad >= CROWD_STRIKE_AFTER && n.bad > 0.2 * n.votes) this.strike(who, 1);
      }
      // Ask for more votes in their place, up to CROWD_EXTRA extra results per task.
      if (all.length < crowd + CROWD_EXTRA) {
        this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE id = ?`, task.id);
        return;
      }
      c = vote(votes.filter((_, i) => !bad.includes(i)));
    }
    this.sql.exec(`UPDATE tasks SET state = 'done', lease = NULL, result = ?, detail = ?, verified = 1 WHERE id = ?`,
      JSON.stringify(c.text), JSON.stringify(c.words.map(w => [w.word, w.confidence])), task.id);
  }


  /** Decides a work task's state after a new result. */
  private settle(task: TaskRow, kind: OutputKind, same: (a: unknown, b: unknown) => boolean, backend: Backend, text: string, variant: number) {
    const results = this.sql.exec<{ contributor: string; output: string; backend: Backend; variant: number }>(
      'SELECT contributor, output, backend, variant FROM results WHERE task = ? ORDER BY at, contributor', task.id);
    const lock = SAME_BACKEND_ONLY.has(kind) ? backend : null;

    if (!task.dup) {
      this.sql.exec(`UPDATE tasks SET state = 'done', lease = NULL, result = ?, verified = 0 WHERE id = ?`, text, task.id);
      return;
    }
    if (results.length === 1) {
      // Needs a second, independent result (from the same backend when outputs only compare that way,
      // and from the same model of the job's ladder: two different models do not give the same answer).
      this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL, backend_lock = ?, variant_lock = ? WHERE id = ?`, lock, variant, task.id);
      return;
    }
    const out = results.map(r => JSON.parse(r.output));
    // Find a pair that agrees; anyone outside the agreeing pair gets a strike.
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
      if (!same(out[i], out[j])) continue;
      this.sql.exec(`UPDATE tasks SET state = 'done', lease = NULL, result = ?, verified = 1 WHERE id = ?`, results[i]!.output, task.id);
      // Known answers are checked against the main model only (canaries go to main-model leases).
      if (results[i]!.variant === 0 && results[j]!.variant === 0) this.growKnownAnswer(task, results[i]!, results[j]!);
      results.forEach((r, k) => { if (k !== i && k !== j && !same(out[k], out[i])) this.strike(r.contributor, 1); });
      return;
    }
    if (results.length < 3) {
      // Two results disagree: ask a third contributor to break the tie.
      this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE id = ?`, task.id);
      return;
    }
    // Three results, no two agree: start the task over.
    this.sql.exec('DELETE FROM results WHERE task = ?', task.id);
    this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL, backend_lock = NULL, variant_lock = NULL, disputes = disputes + 1 WHERE id = ?`, task.id);
  }

  /**
   * Two independent contributors agreed: the result becomes a known answer for later contributors
   * (per backend, since builds differ). Lets any job check new keys without a trusted reference run.
   */
  private growKnownAnswer(task: TaskRow, a: { output: string; backend: Backend }, b: { output: string; backend: Backend }) {
    const have = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE job = ? AND kind = 'canary'`, task.job)[0]!.n;
    if (have >= GROWN_KNOWN_ANSWERS) return;
    const expected: Partial<Record<Backend, unknown>> = { [a.backend]: JSON.parse(a.output) };
    if (b.backend !== a.backend) expected[b.backend] = JSON.parse(b.output);
    this.sql.exec(`INSERT INTO tasks (id, job, seq, input, kind, expected, dup, state) VALUES (?, ?, -1, ?, 'canary', ?, 0, 'queued')`,
      crypto.randomUUID(), task.job, task.input, JSON.stringify(expected));
  }

  /** Adds strikes; at BAN_AT_STRIKES the contributor is banned and their unchecked work is thrown out. */
  private strike(key: string, n: number) {
    this.contributor(key);
    this.sql.exec('UPDATE contributors SET strikes = strikes + ? WHERE key = ?', n, key);
    const c = this.sql.exec<{ strikes: number; banned: number }>('SELECT strikes, banned FROM contributors WHERE key = ?', key)[0]!;
    if (c.banned || c.strikes < BAN_AT_STRIKES) return;
    this.ban(key);
  }

  /** Refuses a contributor's work from now on and throws out their unchecked results. */
  private ban(key: string) {
    this.sql.exec('UPDATE contributors SET banned = 1 WHERE key = ?', key);
    // Single (unchecked) results from this contributor go back to the queue.
    const own = this.sql.exec<{ id: string }>(
      `SELECT t.id FROM tasks t JOIN results r ON r.task = t.id
        WHERE r.contributor = ? AND t.kind = 'work' AND t.state = 'done' AND t.verified = 0`, key);
    for (const t of own) this.sql.exec(`UPDATE tasks SET state = 'queued', result = NULL, lease = NULL WHERE id = ?`, t.id);
    // Their results on every unfinished task (just re-queued, or awaiting a second opinion) are dropped.
    this.sql.exec(`DELETE FROM results WHERE contributor = ? AND task IN (SELECT id FROM tasks WHERE kind = 'work' AND state != 'done')`, key);
    this.sql.exec(`UPDATE tasks SET backend_lock = NULL, variant_lock = NULL WHERE kind = 'work' AND state = 'queued' AND NOT EXISTS (SELECT 1 FROM results r WHERE r.task = tasks.id)`);
    // Jobs that looked finished may have work again.
    this.sql.exec(`UPDATE jobs SET state = 'active' WHERE state = 'done' AND id IN (SELECT job FROM tasks WHERE kind = 'work' AND state = 'queued')`);
  }

  contributorInfo(key: string) { return this.contributor(key); }

  // ---- Admin (SPEC §9.3, §9.5) ----

  /** Kill switch for the whole site: no leases for its visitors or anyone else's. Cached in memory. */
  private stoppedFlag: boolean | null = null;
  stopped(): boolean { return (this.stoppedFlag ??= this.getConfig('stopped') === '1'); }
  setStopped(stopped: boolean) { this.setConfig('stopped', stopped ? '1' : null); this.stoppedFlag = stopped; }

  /**
   * Bans or clears a contributor known to the admin only by the hash of its key (impact.ts whoOf).
   * Hashes every key this site has seen until one matches: an admin action, not a hot path.
   */
  async banByHash(who: string, hash: (key: string) => Promise<string>, banned: boolean): Promise<number> {
    let matched = 0;
    for (const { key } of this.sql.exec<{ key: string }>('SELECT key FROM contributors')) {
      if ((await hash(key)) !== who) continue;
      matched++;
      if (banned) { this.sql.exec('UPDATE contributors SET strikes = MAX(strikes, ?) WHERE key = ?', BAN_AT_STRIKES, key); this.ban(key); }
      else this.sql.exec('UPDATE contributors SET banned = 0, strikes = 0 WHERE key = ?', key);
    }
    return matched;
  }

  /** Contributors with strikes or a ban, worst first (raw keys: the caller hashes them before they leave). */
  flaggedContributors(limit = 20) {
    return this.sql.exec<{ key: string; accepted: number; strikes: number; banned: number }>(
      'SELECT key, accepted, strikes, banned FROM contributors WHERE strikes > 0 OR banned = 1 ORDER BY banned DESC, strikes DESC LIMIT ?', limit);
  }

  /**
   * Queue health for the console: jobs and tasks by state, verification counters, contributor trust.
   * Reads every task and contributor row of the site once: called on demand and cached by the caller.
   */
  adminStats() {
    const jobs = Object.fromEntries(this.sql.exec<{ state: string; n: number }>('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state').map(r => [r.state, r.n])) as Record<string, number>;
    const t = this.sql.exec<{ state: string; n: number; verified: number | null; disputes: number | null; failures: number | null; dup: number | null }>(
      `SELECT state, COUNT(*) AS n, SUM(verified) AS verified, SUM(disputes) AS disputes, SUM(failures) AS failures, SUM(dup) AS dup FROM tasks WHERE kind = 'work' GROUP BY state`);
    const n = (s: string) => t.find(r => r.state === s)?.n ?? 0;
    const tot = (k: 'verified' | 'disputes' | 'failures' | 'dup') => t.reduce((a, r) => a + (r[k] ?? 0), 0);
    const knownAnswers = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE kind = 'canary'`)[0]!.n;
    const c = this.sql.exec<{ n: number; trusted: number | null; flagged: number | null; banned: number | null }>(
      'SELECT COUNT(*) AS n, SUM(accepted >= ?) AS trusted, SUM(strikes > 0) AS flagged, SUM(banned) AS banned FROM contributors', this.trustAfter)[0]!;
    const leases = Object.fromEntries(this.sql.exec<{ mode: string; n: number }>(
      'SELECT mode, COUNT(*) AS n FROM leases WHERE closed = 0 AND expires >= ? GROUP BY mode', this.now()).map(r => [r.mode, r.n])) as Record<string, number>;
    return {
      stopped: this.stopped(), jobs,
      tasks: { queued: n('queued'), leased: n('leased'), done: n('done'), failed: n('failed'), verified: tot('verified'), doubleChecked: tot('dup'), disputes: tot('disputes'), failedAttempts: tot('failures') },
      knownAnswers,
      contributors: { total: c.n, trusted: c.trusted ?? 0, flagged: c.flagged ?? 0, banned: c.banned ?? 0 },
      openLeases: leases
    };
  }

  // ---- Helpers ----

  private contributor(key: string): { key: string; accepted: number; strikes: number; banned: number } {
    this.sql.exec('INSERT OR IGNORE INTO contributors (key) VALUES (?)', key);
    return this.sql.exec<{ key: string; accepted: number; strikes: number; banned: number }>('SELECT * FROM contributors WHERE key = ?', key)[0]!;
  }
  /** A job, unless it is being erased. */
  private job(id: string) { return this.sql.exec<JobRow>(`SELECT id, spec, state, created, meta FROM jobs WHERE id = ? AND state != 'erasing'`, id)[0]; }
  private task(id: string) { return this.sql.exec<TaskRow>('SELECT * FROM tasks WHERE id = ?', id)[0]; }
  private requeue(id: string) { this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE id = ?`, id); }
  /** A failed attempt: back in the queue, or given up after MAX_FAILURES (the job can then finish without it). */
  private failed(id: string, reason: string | null = null) {
    this.sql.exec(`UPDATE tasks SET failures = failures + 1, lease = NULL, reason = COALESCE(?, reason),
      state = CASE WHEN failures + 1 >= ? THEN 'failed' ELSE 'queued' END WHERE id = ?`, reason, MAX_FAILURES, id);
  }
  private expireLeases() {
    this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE state = 'leased' AND lease_expires < ?`, this.now());
  }
  private finishJobIfDone(job: string) {
    const left = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE job = ? AND kind = 'work' AND state NOT IN ('done', 'failed')`, job)[0]!.n;
    if (left === 0 && this.job(job)?.state === 'active') {
      this.sql.exec(`UPDATE jobs SET state = 'done', ended = ?, warned = NULL WHERE id = ?`, this.now(), job);
      this.onJobDone(this.status(job)!);
    }
  }
}

/** Cheap shape check before anything is stored. */
function wellFormed(kind: OutputKind, out: unknown): boolean {
  if (kind === 'text') return typeof out === 'string';
  if (kind === 'embedding') {
    const ok = (x: unknown): boolean => (typeof x === 'number' && Number.isFinite(x)) || (Array.isArray(x) && x.length > 0 && x.every(ok));
    return Array.isArray(out) && ok(out);
  }
  return out !== undefined;
}
