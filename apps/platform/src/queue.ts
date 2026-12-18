// One site's work queue: jobs, tasks, leases and verification. SPEC.md §4.3 and §6.
// Plain logic over a tiny SQL interface: the Durable Object passes its SQLite storage,
// tests pass node:sqlite. Nothing here knows about HTTP.

import {
  PASSAGE_WORDS, chunkParagraphs, taskPrice,
  DEFAULT_MAX_OUTPUT, DEFAULT_TOLERANCE, SAME_BACKEND_ONLY, checkModelHash, isRunaway, fitsDevice, leaseRateKey, leaseSize,
  sameResult, taskInfo, validateJob, variants, consensus, outliers,
  type Backend, type CreateJobRequest, type JobSpec, type JobStatus, type LeaseRequest, type LeaseResponse,
  type LeaseMode, type OutputKind, type SubmitRequest, type SubmitResponse
} from '@pagewatt/spec';
import { extractPage, onDomain, parseSitemap } from './extract.ts';

export interface Sql {
  /** Runs one statement and returns its rows (empty for writes). */
  exec<T = Record<string, unknown>>(query: string, ...params: Array<string | number | null>): T[];
}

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

/** Fetches a public URL's text, or null when it is missing, too big or not text. */
export type FetchText = (url: string) => Promise<string | null>;

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, spec TEXT NOT NULL, state TEXT NOT NULL, priority INTEGER NOT NULL, created INTEGER NOT NULL)`,
  // kind: work | canary. state: queued (needs a result) | leased | done. dup: needs two agreeing results.
  // backend_lock: for kinds compared only within one backend, the backend of the first result.
  `CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, job TEXT NOT NULL, seq INTEGER NOT NULL, ref TEXT, input TEXT NOT NULL,
     kind TEXT NOT NULL, expected TEXT, dup INTEGER NOT NULL, state TEXT NOT NULL, lease TEXT, lease_expires INTEGER,
     backend_lock TEXT, result TEXT, verified INTEGER NOT NULL DEFAULT 0, disputes INTEGER NOT NULL DEFAULT 0)`,
  `CREATE INDEX IF NOT EXISTS tasks_pick ON tasks (job, kind, state, seq)`,
  `CREATE TABLE IF NOT EXISTS results (task TEXT NOT NULL, contributor TEXT NOT NULL, backend TEXT NOT NULL, output TEXT NOT NULL,
     at INTEGER NOT NULL, PRIMARY KEY (task, contributor))`,
  `CREATE TABLE IF NOT EXISTS leases (id TEXT PRIMARY KEY, contributor TEXT NOT NULL, job TEXT NOT NULL, backend TEXT NOT NULL,
     tasks TEXT NOT NULL, expires INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS contributors (key TEXT PRIMARY KEY, accepted INTEGER NOT NULL DEFAULT 0,
     strikes INTEGER NOT NULL DEFAULT 0, banned INTEGER NOT NULL DEFAULT 0)`,
  // Sitemap jobs: every URL to read. kind: sitemap | page. state: todo | done | skipped.
  `CREATE TABLE IF NOT EXISTS crawl (job TEXT NOT NULL, url TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL, PRIMARY KEY (job, url))`,
  `CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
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
  'ALTER TABLE leases ADD COLUMN via TEXT', "ALTER TABLE leases ADD COLUMN mode TEXT NOT NULL DEFAULT 'own'", 'ALTER TABLE leases ADD COLUMN cost INTEGER NOT NULL DEFAULT 0',
  // Model ladder: which of the job's models (0 = main, then alternates) a lease and a result used.
  'ALTER TABLE leases ADD COLUMN variant INTEGER NOT NULL DEFAULT 0', 'ALTER TABLE results ADD COLUMN variant INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE results ADD COLUMN outlier INTEGER NOT NULL DEFAULT 0',
  // Crowd-voted transcripts: the consensus words with their confidence (JSON).
  'ALTER TABLE tasks ADD COLUMN detail TEXT'];

/** A crowd task that keeps drawing outliers stops asking after this many extra results. */
export const CROWD_EXTRA = 2;
/** Outlier votes before a contributor gets a strike (when they are also over 20% of their votes). */
export const CROWD_STRIKE_AFTER = 3;

/** What a submission settles: who did the work, for whom, and what it was worth. */
export interface Settlement {
  mode: LeaseMode; via: string | null; job: string; milli: number; tasks: number;
  /** For the contributor's impact: their key, busy time on this lease (capped by its duration), first submission of a page view. */
  contributor: string; busySeconds: number; visit: boolean;
}
/** A visitor of another site (via). Market leases take one job, up to `limit` millicredits of work (a market claim). */
export type Outside = { via: string; mode: 'exchange' | 'cause' | 'platform' } | { via: string; mode: 'market'; job: string; limit: number };

/** A job open to outside capacity, for the exchange directory. */
export interface OpenWork {
  job: string; kind: 'exchange' | 'cause'; task: string; preset?: string;
  model: { id: string; sha256: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes'] };
  /** Millicredits still available (exchange), or null (cause). */
  available: number | null;
}

interface JobMeta { domain?: string; sitemap?: string; error?: string }

const PRIORITY = { high: 0, normal: 1, low: 2 } as const;

interface TaskRow {
  id: string; job: string; ref: string | null; input: string; kind: 'work' | 'canary'; expected: string | null; dup: number;
  state: string; lease: string | null; backend_lock: string | null; result: string | null; verified: number; disputes: number;
}
interface JobRow { id: string; spec: string; state: JobStatus['state']; created?: number; meta?: string | null }
interface LeaseRow { id: string; contributor: string; job: string; backend: Backend; tasks: string; expires: number; closed: number; via: string | null; mode: LeaseMode; cost: number; variant: number }

/**
 * The model a device should run for a job: among the main model and its alternates that fit the
 * device, one it already has cached first, then the best (highest vote weight), then the smallest.
 */
export function rankVariants(spec: JobSpec, backend: Backend, device: LeaseRequest['device']) {
  const cached = new Set(device.cached ?? []);
  const fits = variants(spec).filter(v => fitsDevice(v.job, backend, device).ok);
  return fits.sort((a, b) => Number(cached.has(b.job.model.sha256)) - Number(cached.has(a.job.model.sha256))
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
    const check = validateJob(req.spec);
    if (!check.ok) return { errors: check.errors };
    if (!(await checkModelHash(req.spec))) return { errors: ['model.sha256 does not match model.files'] };
    if (!Array.isArray(req.inputs) || req.inputs.length === 0) return { errors: ['inputs: give at least one task input'] };
    if (req.inputs.some(x => typeof x?.input !== 'string' || x.input.length === 0)) return { errors: ['inputs: every input must be a non-empty string'] };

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

  private addTask(job: string, spec: JobSpec, seq: number, ref: string, input: string, meta: { title?: string; url?: string } | null) {
    const dup = this.random() < spec.verification.duplicate_rate ? 1 : 0;
    this.sql.exec(`INSERT INTO tasks (id, job, seq, ref, input, kind, dup, state, meta) VALUES (?, ?, ?, ?, ?, 'work', ?, 'queued', ?)`,
      crypto.randomUUID(), job, seq, ref, input, dup, meta ? JSON.stringify(meta) : null);
  }

  /**
   * A job whose tasks come from the site's own public pages: the sitemap is read in steps
   * (crawlStep), then the job becomes active. Only URLs on the verified domain are read.
   */
  async createSitemapJob(spec: JobSpec, sitemap: string, domain: string): Promise<{ id: string } | { errors: string[] }> {
    const check = validateJob(spec);
    if (!check.ok) return { errors: check.errors };
    if (!(await checkModelHash(spec))) return { errors: ['model.sha256 does not match model.files'] };
    if (taskInfo(spec).input !== 'text') return { errors: ['sitemap jobs read page text: pick a task with text input'] };
    if (!onDomain(sitemap, domain)) return { errors: [`sitemap must be an https URL on ${domain}`] };
    const id = crypto.randomUUID();
    this.sql.exec('INSERT INTO jobs (id, spec, state, priority, created, meta) VALUES (?, ?, ?, ?, ?, ?)',
      id, JSON.stringify(spec), 'preparing', PRIORITY[spec.priority ?? 'normal'], this.now(), JSON.stringify({ domain, sitemap } satisfies JobMeta));
    this.sql.exec(`INSERT INTO crawl (job, url, kind, state) VALUES (?, ?, 'sitemap', 'todo')`, id, sitemap);
    return { id };
  }

  /** Reads up to `budget` URLs of preparing jobs. Returns true while there is more to read. */
  async crawlStep(fetchText: FetchText, budget = PAGES_PER_STEP): Promise<boolean> {
    const jobs = this.sql.exec<JobRow>(`SELECT id, spec, state, meta FROM jobs WHERE state = 'preparing' ORDER BY created`);
    for (const row of jobs) {
      if (budget <= 0) break;
      const spec = JSON.parse(row.spec) as JobSpec;
      const meta = JSON.parse(row.meta ?? '{}') as JobMeta;
      const todo = this.sql.exec<{ url: string; kind: string }>(
        `SELECT url, kind FROM crawl WHERE job = ? AND state = 'todo' ORDER BY kind DESC, rowid LIMIT ?`, row.id, budget);
      for (const item of todo) {
        budget--;
        const text = await fetchText(item.url).catch(() => null);
        if (this.job(row.id)?.state !== 'preparing') break; // cancelled meanwhile
        if (text === null) { this.sql.exec(`UPDATE crawl SET state = 'skipped' WHERE job = ? AND url = ?`, row.id, item.url); continue; }
        if (item.kind === 'sitemap') {
          const { pages, sitemaps } = parseSitemap(text);
          const pageCount = () => this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM crawl WHERE job = ? AND kind = 'page'`, row.id)[0]!.n;
          for (const u of sitemaps.slice(0, 50)) if (onDomain(u, meta.domain!))
            this.sql.exec(`INSERT OR IGNORE INTO crawl (job, url, kind, state) VALUES (?, ?, 'sitemap', 'todo')`, row.id, u);
          let room = MAX_PAGES - pageCount();
          for (const u of pages) {
            if (room <= 0) break;
            if (!onDomain(u, meta.domain!)) continue;
            this.sql.exec(`INSERT OR IGNORE INTO crawl (job, url, kind, state) VALUES (?, ?, 'page', 'todo')`, row.id, u.split('#')[0]!);
            room--;
          }
        } else {
          const page = extractPage(text);
          const passages = chunkParagraphs(page.paragraphs, PASSAGE_WORDS);
          let seq = this.sql.exec<{ n: number | null }>(`SELECT MAX(seq) AS n FROM tasks WHERE job = ?`, row.id)[0]!.n ?? -1;
          passages.forEach((p, k) => this.addTask(row.id, spec, ++seq, `${item.url}#${k}`, k === 0 && page.title ? `${page.title}. ${p}` : p, { title: page.title || item.url, url: item.url }));
        }
        this.sql.exec(`UPDATE crawl SET state = 'done' WHERE job = ? AND url = ?`, row.id, item.url);
      }
      const left = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM crawl WHERE job = ? AND state = 'todo'`, row.id)[0]!.n;
      if (left === 0 && this.job(row.id)?.state === 'preparing') {
        const tasks = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE job = ? AND kind = 'work'`, row.id)[0]!.n;
        if (tasks > 0) this.sql.exec(`UPDATE jobs SET state = 'active' WHERE id = ?`, row.id);
        else this.sql.exec(`UPDATE jobs SET state = 'failed', meta = ? WHERE id = ?`,
          JSON.stringify({ ...meta, error: 'No readable pages found from the sitemap.' }), row.id);
      }
    }
    return this.sql.exec(`SELECT 1 FROM jobs WHERE state = 'preparing' LIMIT 1`).length > 0;
  }

  /** All jobs, newest first. */
  jobs(): JobStatus[] {
    return this.sql.exec<{ id: string }>('SELECT id FROM jobs ORDER BY created DESC').map(r => this.status(r.id)!);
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
    if (job.state === 'preparing' && state !== 'cancelled') return false;
    this.sql.exec('UPDATE jobs SET state = ? WHERE id = ?', state, id);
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
    }
    if (meta.error) st.error = meta.error;
    const ex = this.sql.exec<{ budget: number; spent: number }>('SELECT budget, spent FROM exchange WHERE job = ?', id)[0];
    if (ex) st.exchange = { budget: ex.budget, spent: ex.spent };
    return st;
  }

  /** The job spec: public, since every contributor receives it. */
  spec(id: string): JobSpec | null { const j = this.job(id); return j ? JSON.parse(j.spec) as JobSpec : null; }

  /** Finished results in input order. */
  results(id: string, after = -1, limit = 500): Array<{ seq: number; ref: string; output: unknown; verified: boolean; words?: Array<[string, number]> }> {
    return this.sql.exec<{ seq: number; ref: string; result: string; verified: number; detail: string | null }>(
      `SELECT seq, ref, result, verified, detail FROM tasks WHERE job = ? AND kind = 'work' AND state = 'done' AND seq > ? ORDER BY seq LIMIT ?`,
      id, after, Math.min(limit, 1000)
    ).map(r => ({ seq: r.seq, ref: r.ref, output: JSON.parse(r.result), verified: r.verified === 1, ...(r.detail ? { words: JSON.parse(r.detail) } : {}) }));
  }

  /** What runs on this site now, for the consent banner. Public. */
  info(): Array<{ id: string; name: string; task: string; preset?: string; model: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes']; tasks: number; done: number;
    alternates?: Array<{ model: string; dtype: JobSpec['model']['dtype']; bytes: JobSpec['model']['bytes'] }> }> {
    return this.sql.exec<JobRow>(`SELECT id, spec, state FROM jobs WHERE state = 'active' ORDER BY priority, created`).map(row => {
      const spec = JSON.parse(row.spec) as JobSpec;
      const st = this.status(row.id)!;
      return { id: row.id, name: spec.name, task: spec.task, preset: spec.preset, model: spec.model.id, dtype: spec.model.dtype, bytes: spec.model.bytes, tasks: st.tasks, done: st.done,
        ...(spec.alternates?.length ? { alternates: spec.alternates.map(a => ({ model: a.model.id, dtype: a.model.dtype, bytes: a.model.bytes })) } : {}) };
    });
  }

  // ---- Leases ----

  /**
   * Leases work. Without `outside`, any active job (the site's own visitors). With it, a visitor of
   * another site: only jobs open to that mode, and for exchange only as much as the job's credits cover.
   */
  lease(req: LeaseRequest, outside?: Outside): LeaseResponse & { cost?: number } {
    if (this.stopped()) return { lease: null, retryAfter: 600, reason: 'Work for this site is stopped by the platform.' };
    const who = this.contributor(req.contributor);
    if (who.banned) return { lease: null, retryAfter: 3600, reason: 'This contributor key is not accepted on this site.' };
    this.expireLeases();

    const jobs = this.sql.exec<JobRow>(`SELECT id, spec, state FROM jobs WHERE state = 'active' ORDER BY priority, created`);
    for (const row of jobs) {
      const spec = JSON.parse(row.spec) as JobSpec;
      if (outside?.mode === 'cause' && !spec.modes?.includes('cause')) continue;
      if (outside?.mode === 'market' && row.id !== outside.job) continue;
      let available = Infinity;
      if (outside?.mode === 'exchange') {
        available = this.available(row.id);
        if (available <= 0) continue;
      }
      if (outside?.mode === 'market') available = outside.limit;
      for (const backend of req.device.backends) {
        const ranked = rankVariants(spec, backend, req.device);
        if (!ranked.length) continue;
        const queued = (variant: number, n: number, fresh: boolean) => this.sql.exec<{ id: string; input: string }>(
          `SELECT id, input FROM tasks WHERE job = ? AND kind = 'work' AND state = 'queued'
             AND (backend_lock IS NULL OR backend_lock = ?)
             AND id NOT IN (SELECT task FROM results WHERE contributor = ?)
             ${fresh ? 'AND NOT EXISTS (SELECT 1 FROM results r WHERE r.task = tasks.id AND r.variant = ?)' : 'AND ? IS NOT NULL'}
           ORDER BY seq LIMIT ?`, row.id, backend, req.contributor, variant, n);
        // Crowd jobs: votes should come from different models. The device takes the best model it
        // fits that has not voted on some queued task yet; only if every model it fits has, the best one.
        let pick = ranked[0]!, work: Array<{ id: string; input: string }> = [];
        if (crowdOf(spec) > 1) {
          for (const v of ranked.slice(0, 3)) {
            work = queued(v.index, leaseSize(req.rates?.[leaseRateKey(v.job.model.sha256, backend)]), true);
            if (work.length) { pick = v; break; }
          }
        }
        const run = pick.job;
        if (!work.length) work = queued(pick.index, leaseSize(req.rates?.[leaseRateKey(run.model.sha256, backend)]), false);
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
               AND id NOT IN (SELECT task FROM results WHERE contributor = ?) ORDER BY RANDOM() LIMIT 1`, row.id, req.contributor);
          if (canary) tasks.splice(Math.floor(this.random() * (tasks.length + 1)), 0, canary);
        }

        const lease = crypto.randomUUID();
        const expires = this.now() + LEASE_TTL_SECONDS * 1000;
        for (const t of work) this.sql.exec(`UPDATE tasks SET state = 'leased', lease = ?, lease_expires = ? WHERE id = ?`, lease, expires, t.id);
        this.sql.exec('INSERT INTO leases (id, contributor, job, backend, tasks, expires, via, mode, cost, variant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          lease, req.contributor, row.id, backend, JSON.stringify(tasks.map(t => t.id)), expires, outside?.via ?? null, outside?.mode ?? 'own', cost, pick.index);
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
    const kind = taskInfo(spec).output;
    const tolerance = spec.verification.tolerance ?? DEFAULT_TOLERANCE[kind];
    const maxBytes = spec.output.max_bytes ?? DEFAULT_MAX_OUTPUT;
    const inLease = new Set<string>(JSON.parse(lease.tasks));
    // Transcripts stuck in a loop (a known Whisper failure) are rejected, never stored.
    const runawayCheck = spec.task === 'automatic-speech-recognition';
    const trusted = this.contributor(req.contributor).accepted >= this.trustAfter;
    let accepted = 0, rejected = 0, worth = 0, workDone = 0;

    for (const r of req.results ?? []) {
      const task = inLease.has(r.id) ? this.task(r.id) : undefined;
      inLease.delete(r.id);
      if (!task || (task.kind === 'work' && task.lease !== lease.id)) { rejected++; continue; }
      if ('error' in r) { if (task.kind === 'work') this.failed(task.id); rejected++; continue; }

      const text = JSON.stringify(r.output);
      if (text === undefined || text.length > maxBytes || !wellFormed(kind, r.output)
          || (runawayCheck && typeof r.output === 'string' && isRunaway(r.output))) {
        if (task.kind === 'work') this.failed(task.id);
        rejected++; continue;
      }

      if (task.kind === 'canary') {
        const expected = (JSON.parse(task.expected!) as Partial<Record<Backend, unknown>>)[lease.backend];
        this.sql.exec('INSERT OR REPLACE INTO results (task, contributor, backend, output, at) VALUES (?, ?, ?, ?, ?)',
          task.id, req.contributor, lease.backend, text, this.now());
        if (expected !== undefined && !sameResult(kind, r.output, expected, tolerance)) { this.strike(req.contributor, 2); rejected++; }
        else accepted++;
        continue;
      }

      this.sql.exec('INSERT OR REPLACE INTO results (task, contributor, backend, output, at, variant) VALUES (?, ?, ?, ?, ?, ?)',
        task.id, req.contributor, lease.backend, text, this.now(), lease.variant ?? 0);
      if (crowd > 1) this.settleCrowd(task, spec, crowd);
      else {
        if (!trusted && !task.dup) { this.sql.exec('UPDATE tasks SET dup = 1 WHERE id = ?', task.id); task.dup = 1; }
        this.settle(task, kind, tolerance, lease.backend, text);
      }
      accepted++;
      workDone++;
      worth += taskPrice(run, task.input) ?? 0;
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
    const settlement: Settlement = { mode: lease.mode, via: lease.via, job: lease.job, milli: worth, tasks: workDone, contributor: lease.contributor, busySeconds, visit: req.visit === true };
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

  /** Jobs with exchange credits whose leftovers may need returning. */
  exchangeJobs(): string[] { return this.sql.exec<{ job: string }>('SELECT job FROM exchange').map(r => r.job); }

  /** Active jobs open to outside capacity, for the exchange directory. */
  openWork(isCauseSite: boolean): OpenWork[] {
    const out: OpenWork[] = [];
    if (this.stopped()) return out;
    for (const row of this.sql.exec<JobRow>(`SELECT id, spec, state FROM jobs WHERE state = 'active'`)) {
      const spec = JSON.parse(row.spec) as JobSpec;
      const base = { job: row.id, task: spec.task, preset: spec.preset, model: { id: spec.model.id, sha256: spec.model.sha256, dtype: spec.model.dtype, bytes: spec.model.bytes } };
      const queued = this.sql.exec(`SELECT 1 FROM tasks WHERE job = ? AND kind = 'work' AND state = 'queued' LIMIT 1`, row.id).length > 0;
      if (!queued) continue;
      if (isCauseSite && spec.modes?.includes('cause')) out.push({ ...base, kind: 'cause', available: null });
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
  private settle(task: TaskRow, kind: OutputKind, tolerance: number, backend: Backend, text: string) {
    const results = this.sql.exec<{ contributor: string; output: string; backend: Backend }>(
      'SELECT contributor, output, backend FROM results WHERE task = ? ORDER BY at, contributor', task.id);
    const lock = SAME_BACKEND_ONLY.has(kind) ? backend : null;

    if (!task.dup) {
      this.sql.exec(`UPDATE tasks SET state = 'done', lease = NULL, result = ?, verified = 0 WHERE id = ?`, text, task.id);
      return;
    }
    if (results.length === 1) {
      // Needs a second, independent result (from the same backend when outputs only compare that way).
      this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL, backend_lock = ? WHERE id = ?`, lock, task.id);
      return;
    }
    const out = results.map(r => JSON.parse(r.output));
    // Find a pair that agrees; anyone outside the agreeing pair gets a strike.
    for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) {
      if (!sameResult(kind, out[i], out[j], tolerance)) continue;
      this.sql.exec(`UPDATE tasks SET state = 'done', lease = NULL, result = ?, verified = 1 WHERE id = ?`, results[i]!.output, task.id);
      this.growKnownAnswer(task, results[i]!, results[j]!);
      results.forEach((r, k) => { if (k !== i && k !== j && !sameResult(kind, out[k], out[i], tolerance)) this.strike(r.contributor, 1); });
      return;
    }
    if (results.length < 3) {
      // Two results disagree: ask a third contributor to break the tie.
      this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE id = ?`, task.id);
      return;
    }
    // Three results, no two agree: start the task over.
    this.sql.exec('DELETE FROM results WHERE task = ?', task.id);
    this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL, backend_lock = NULL, disputes = disputes + 1 WHERE id = ?`, task.id);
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
    this.sql.exec(`UPDATE tasks SET backend_lock = NULL WHERE kind = 'work' AND state = 'queued' AND id NOT IN (SELECT task FROM results)`);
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
  private job(id: string) { return this.sql.exec<JobRow>('SELECT id, spec, state, created, meta FROM jobs WHERE id = ?', id)[0]; }
  private task(id: string) { return this.sql.exec<TaskRow>('SELECT * FROM tasks WHERE id = ?', id)[0]; }
  private requeue(id: string) { this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE id = ?`, id); }
  /** A failed attempt: back in the queue, or given up after MAX_FAILURES (the job can then finish without it). */
  private failed(id: string) {
    this.sql.exec(`UPDATE tasks SET failures = failures + 1, lease = NULL,
      state = CASE WHEN failures + 1 >= ? THEN 'failed' ELSE 'queued' END WHERE id = ?`, MAX_FAILURES, id);
  }
  private expireLeases() {
    this.sql.exec(`UPDATE tasks SET state = 'queued', lease = NULL WHERE state = 'leased' AND lease_expires < ?`, this.now());
  }
  private finishJobIfDone(job: string) {
    const left = this.sql.exec<{ n: number }>(`SELECT COUNT(*) AS n FROM tasks WHERE job = ? AND kind = 'work' AND state NOT IN ('done', 'failed')`, job)[0]!.n;
    if (left === 0 && this.job(job)?.state === 'active') {
      this.sql.exec(`UPDATE jobs SET state = 'done' WHERE id = ?`, job);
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
