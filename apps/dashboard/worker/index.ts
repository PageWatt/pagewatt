// dashboard.pagewatt.com: serves the dashboard pages and forwards /api/* to the platform
// (/api/x → /v1/x) over a service binding. Login cookies therefore belong to this origin only.

interface Env { PLATFORM: Fetcher; ASSETS: Fetcher }

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      const target = new URL(url.pathname.replace(/^\/api\//, '/v1/') + url.search, 'https://platform.internal');
      const res = await env.PLATFORM.fetch(new Request(target, req));
      const out = new Response(res.body, res);
      out.headers.delete('access-control-allow-origin');
      return out;
    }
    return env.ASSETS.fetch(req);
  }
} satisfies ExportedHandler<Env>;
