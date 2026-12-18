// Any Hugging Face model (SPEC.md §5.1): resolve, verify and price models people pick themselves.
//
//   POST /v1/models/resolve {id, revision?, variant?}   pins one variant from Hugging Face (public; cached)
//   GET  /v1/models/speeds                               estimated reference speeds (public)
//
// The platform never trusts a model block from a browser: a pick is resolved here from Hugging Face, and a
// job or order that carries a model we did not pin ourselves is checked file by file (verifyPinnedModel).
// Results are cached in the Workers cache (free, per data center) so Hugging Face is asked rarely.
// Speeds: models without a bench measurement get an estimate from their first completed tasks
// (table model_speeds, migration 0010), flagged "estimated" until the admin confirms it.

import {
  ESTIMATE_MIN_TASKS, REFERENCE_SPEEDS, estimateSpeed, licenseClass, resolveModel, setEstimatedSpeeds, verifyPinnedModel,
  type JobSpec, type ReferenceSpeed, type Resolved
} from '@pagewatt/spec';
import { d1 } from './db.ts';
import { body, fail, json, type Env } from './http.ts';

type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** Models pinned in this repo (examples, presets): known good, no need to ask Hugging Face. */
const known = new Set<string>(Object.keys(REFERENCE_SPEEDS).map(k => k.split('|')[0]!));
export function trustModel(sha256: string) { known.add(sha256); }

async function cached<T>(key: string, ttl: number, make: () => Promise<T>): Promise<T> {
  const cache = typeof caches !== 'undefined' ? (caches as unknown as { default?: Cache }).default : undefined;
  const url = `https://cache.pagewatt.internal/models/${encodeURIComponent(key)}`;
  const hit = await cache?.match(url).catch(() => undefined);
  if (hit) return (await hit.json()) as T;
  const v = await make();
  await cache?.put(url, new Response(JSON.stringify(v), { headers: { 'cache-control': `max-age=${ttl}`, 'content-type': 'application/json' } })).catch(() => {});
  return v;
}

/** Resolves a pick (cached: a day for an exact commit, 10 minutes for a branch). */
export async function resolvePick(pick: { id: string; revision?: string; variant?: string }, f: Fetch = fetch): Promise<Resolved> {
  const exact = /^[0-9a-f]{40}$/.test(pick.revision ?? '');
  const r = await cached(`resolve:${pick.id}@${pick.revision ?? 'main'}#${pick.variant ?? ''}`, exact ? 86400 : 600, () => resolveModel(pick.id, pick, f));
  trustModel(r.model.sha256);
  return r;
}

/**
 * Problems with a job's model that the job validator cannot see: a model we did not pin is checked against
 * Hugging Face (same commit, same hashes, no custom code, not gated), and non-commercial licenses are
 * refused for paid work (market, speedrun). Empty when fine.
 */
export async function modelProblems(job: JobSpec, f: Fetch = fetch): Promise<string[]> {
  if (known.has(job.model.sha256)) return [];
  const v = await cached(`verify:${job.model.sha256}`, 86400, async () => {
    const { problems, summary } = await verifyPinnedModel(job.model, f);
    return { problems, license: summary?.license ?? 'unknown' };
  });
  const out = [...v.problems];
  const paid = (job.modes ?? []).some(m => m === 'market' || m === 'speedrun');
  if (paid && licenseClass(v.license) === 'non-commercial') out.push(`job.model: license "${v.license}" is non-commercial, so the model can't run paid market work`);
  if (!out.length) trustModel(job.model.sha256);
  return out;
}

// ---- Estimated speeds ----

let loadedAt = 0;
/** Loads the estimated speeds into the spec's price table (at most once a minute per isolate). */
export async function refreshSpeeds(db: D1Database | undefined, now = Date.now()) {
  if (!db || now - loadedAt < 60_000) return;
  loadedAt = now;
  try {
    const rows = await d1(db).all<{ model: string; unit: ReferenceSpeed['unit']; units: number; seconds: number; tasks: number; confirmed: number; label: string }>(
      'SELECT model, unit, units, seconds, tasks, confirmed, label FROM model_speeds WHERE tasks >= ?', ESTIMATE_MIN_TASKS);
    const list: Record<string, ReferenceSpeed> = {};
    for (const r of rows) {
      const e = estimateSpeed(r.label, r.unit, [{ units: r.units, seconds: r.seconds, tasks: r.tasks }]);
      if (e) list[r.model] = r.confirmed ? { ...e, estimated: false, source: `confirmed after ${r.tasks} tasks` } : e;
    }
    setEstimatedSpeeds(list);
  } catch { /* table missing (migration not applied): no estimates */ }
}

/** Adds one lease's work to a model's speed sample (only for models without a bench measurement). */
export async function recordSpeedSample(db: D1Database, s: { model: string; label: string; unit: ReferenceSpeed['unit']; units: number; seconds: number; tasks: number }) {
  if (!(s.units > 0) || !(s.seconds > 0) || !(s.tasks > 0)) return;
  await d1(db).run(
    `INSERT INTO model_speeds (model, label, unit, units, seconds, tasks, confirmed, updated) VALUES (?, ?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(model) DO UPDATE SET units = units + excluded.units, seconds = seconds + excluded.seconds, tasks = tasks + excluded.tasks, updated = excluded.updated`,
    s.model, s.label, s.unit, s.units, s.seconds, s.tasks, Date.now());
}

export async function modelRoutes(req: Request, env: Env, parts: string[], f: Fetch = fetch): Promise<Response> {
  if (parts[2] === 'resolve' && req.method === 'POST') {
    const r = await body<{ id?: unknown; revision?: unknown; variant?: unknown }>(req);
    if (!r || typeof r.id !== 'string') return fail(400, 'id: a Hugging Face model id, e.g. "onnx-community/Qwen2.5-0.5B-Instruct"');
    try {
      const out = await resolvePick({ id: r.id, revision: typeof r.revision === 'string' ? r.revision : undefined, variant: typeof r.variant === 'string' ? r.variant : undefined }, f);
      return json(out, 200, { 'cache-control': 'no-store' });
    } catch (e) { return fail(422, String((e as Error).message).slice(0, 300)); }
  }
  if (parts[2] === 'speeds' && req.method === 'GET') {
    if (!env.DB) return json({ speeds: [] });
    const rows = await d1(env.DB).all('SELECT model, label, unit, units, seconds, tasks, confirmed, updated FROM model_speeds ORDER BY tasks DESC LIMIT 200');
    return json({ minTasks: ESTIMATE_MIN_TASKS, speeds: rows }, 200, { 'cache-control': 'public, max-age=60' });
  }
  return fail(404, 'not found');
}
