// tales.pagewatt.com: static files, plus HTTP range requests for /audio/* (like most podcast hosts),
// so each reader's browser downloads only the 30-second piece it transcribes. Any origin may read them: through the
// market, the recordings (public domain) are also transcribed by readers of other sites and by connected computers.

interface Env { ASSETS: Fetcher }
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'range', 'access-control-expose-headers': 'content-range, accept-ranges, content-length' };

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: { ...CORS, 'access-control-max-age': '86400' } });
    const res = await env.ASSETS.fetch(req);
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.get('range') ?? '');
    if (!m || res.status !== 200) {
      const out = new Response(res.body, res);
      out.headers.set('accept-ranges', 'bytes');
      for (const [k, v] of Object.entries(CORS)) out.headers.set(k, v);
      return out;
    }
    const body = new Uint8Array(await res.arrayBuffer());
    const a = Number(m[1]), b = Math.min(m[2] ? Number(m[2]) : body.length - 1, body.length - 1);
    if (a > b) return new Response(null, { status: 416, headers: { 'content-range': `bytes */${body.length}` } });
    return new Response(body.subarray(a, b + 1), {
      status: 206,
      headers: { ...CORS, 'content-type': res.headers.get('content-type') ?? 'audio/mpeg', 'content-range': `bytes ${a}-${b}/${body.length}`, 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=3600' }
    });
  }
} satisfies ExportedHandler<Env>;
