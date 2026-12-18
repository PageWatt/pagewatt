// impact.pagewatt.com: serves the impact pages, forwards /api/impact* to the platform (/v1/impact*),
// and gives public pages (/p/<id>) link-preview tags with the contributor's totals.

interface Env { PLATFORM: Fetcher; ASSETS: Fetcher }
interface Totals { tasks: number; busySeconds: number; visits: number; causes: unknown[]; sites: unknown[] }

const hours = (s: number) => (s >= 3600 ? `${(s / 3600).toFixed(1)} hours` : `${Math.max(1, Math.round(s / 60))} minutes`);

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/impact')) {
      const target = new URL(url.pathname.replace(/^\/api\//, '/v1/') + url.search, 'https://platform.internal');
      const res = await env.PLATFORM.fetch(new Request(target, req));
      const out = new Response(res.body, res);
      out.headers.delete('access-control-allow-origin');
      return out;
    }
    if (url.pathname.startsWith('/api/')) return new Response('not found', { status: 404 });
    const page = await env.ASSETS.fetch(new Request(new URL('/', url), req));
    const id = url.pathname.match(/^\/p\/([A-Za-z0-9_-]{6,40})$/)?.[1];
    if (!id) return page;
    const r = await env.PLATFORM.fetch(`https://platform.internal/v1/impact/public/${id}`);
    if (!r.ok) return page;
    const t = await r.json() as Totals;
    const title = `${t.tasks.toLocaleString('en-US')} AI tasks done instead of ads`;
    const text = `Lent ${hours(t.busySeconds)} of computing power while reading ${t.visits.toLocaleString('en-US')} pages without ads` +
      `, helping ${t.sites.length} site${t.sites.length === 1 ? '' : 's'}${t.causes.length ? ` and ${t.causes.length} open-data cause${t.causes.length === 1 ? '' : 's'}` : ''}. PageWatt: readerpower for the web.`;
    const meta = (p: string, c: string) => `<meta property="${p}" content="${c.replace(/[&<>"]/g, ch => `&#${ch.charCodeAt(0)};`)}">`;
    return new HTMLRewriter()
      .on('title', { element(e) { e.setInnerContent(`${title} · PageWatt`); } })
      .on('head', { element(e) {
        e.append(meta('og:title', title) + meta('og:description', text) + meta('og:type', 'website') + meta('og:url', url.href) +
          `<meta name="description" content="${text.replace(/"/g, '&quot;')}"><meta name="twitter:card" content="summary_large_image">`, { html: true });
      } })
      .transform(page);
  }
} satisfies ExportedHandler<Env>;
