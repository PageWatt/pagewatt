// The speed test (bench.pagewatt.com): a visitor measures their GPU on the embed model and may send the result.
// Nothing identifies the sender: device class, OS and browser names, the GPU as WebGPU names it, and two speeds.
//   POST /v1/speed         {class, os, browser, gpu, f16, speed, sustained, seconds}
//   GET  /v1/admin/speed   medians per device class and per GPU, and the latest results (admin console only;
//                          each visitor sees only the results kept in their own browser)

import type { Db } from './db.ts';
import { body, fail, json } from './http.ts';

const DAY = 864e5;
export const CLASSES = ['computer', 'phone', 'tablet'] as const;
/** Results accepted per day in all; past that the test still runs but the result is not stored. */
export const DAILY_MAX = 2000;

const text = (v: unknown, max: number) => typeof v === 'string' ? v.replace(/[^\w .,()+/-]/g, '').trim().slice(0, max) : '';
const num = (v: unknown, lo: number, hi: number) => typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : null;

export async function speedRoute(req: Request, db: Db, now = Date.now()): Promise<Response> {
  if (req.method !== 'POST') return fail(405, 'POST only');
  const r = await body<Record<string, unknown>>(req);
  const cls = CLASSES.find(c => c === r?.class);
  const speed = num(r?.speed, 0.001, 100), sustained = num(r?.sustained, 0.001, 100), seconds = num(r?.seconds, 20, 3600);
  const gpu = text(r?.gpu, 80) || 'unknown';
  if (!cls || speed === null || sustained === null || seconds === null) return fail(400, 'class, speed, sustained and seconds are required');
  const n = await db.first<{ n: number }>('SELECT COUNT(*) AS n FROM speed_results WHERE created > ?', now - DAY);
  if (n && n.n >= DAILY_MAX) return fail(429, 'Many results were sent today. Please try again tomorrow.');
  await db.run('INSERT INTO speed_results (id, created, class, os, browser, gpu, f16, speed, sustained, seconds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    crypto.randomUUID(), now, cls, text(r?.os, 30) || 'unknown', text(r?.browser, 30) || 'unknown', gpu, r?.f16 === true ? 1 : 0, speed, sustained, Math.round(seconds));
  return json({ ok: true }, 201);
}

const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b), m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};

export interface SpeedSummary {
  results: number;
  classes: Array<{ class: string; results: number; speed: number | null; sustained: number | null }>;
  gpus: Array<{ gpu: string; class: string; results: number; speed: number | null; sustained: number | null }>;
  latest: Array<{ created: number; class: string; os: string; browser: string; gpu: string; f16: number; speed: number; sustained: number; seconds: number }>;
}

export async function speedSummary(db: Db): Promise<SpeedSummary> {
  const rows = await db.all<{ class: string; gpu: string; speed: number; sustained: number }>(
    'SELECT class, gpu, speed, sustained FROM speed_results ORDER BY created DESC LIMIT 20000').catch(() => []);
  const group = (key: (r: typeof rows[number]) => string) => {
    const m = new Map<string, typeof rows>();
    for (const r of rows) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
    return m;
  };
  const sum = (rs: typeof rows) => ({ results: rs.length, speed: median(rs.map(r => r.speed)), sustained: median(rs.map(r => r.sustained)) });
  return {
    results: rows.length,
    classes: CLASSES.map(c => ({ class: c, ...sum(rows.filter(r => r.class === c)) })),
    gpus: [...group(r => `${r.class}|${r.gpu}`).entries()].map(([k, rs]) => ({ gpu: k.split('|')[1]!, class: k.split('|')[0]!, ...sum(rs) }))
      .sort((a, b) => b.results - a.results).slice(0, 40),
    latest: await db.all<SpeedSummary['latest'][number]>('SELECT created, class, os, browser, gpu, f16, speed, sustained, seconds FROM speed_results ORDER BY created DESC LIMIT 200').catch(() => [])
  };
}
