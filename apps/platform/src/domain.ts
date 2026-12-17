// Proving a site owner controls a domain: a DNS TXT record or a file on the site.

export const verifyRecordName = (domain: string) => `_pagewatt.${domain}`;
export const verifyRecordValue = (token: string) => `pagewatt-verify=${token}`;
export const verifyFilePath = '/.well-known/pagewatt-verify.txt';

export async function checkDomain(domain: string, token: string, fetchFn: typeof fetch = fetch): Promise<{ ok: boolean; method?: 'dns' | 'file'; detail: string }> {
  const want = verifyRecordValue(token);
  try {
    const r = await fetchFn(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(verifyRecordName(domain))}&type=TXT`, { headers: { accept: 'application/dns-json' } });
    if (r.ok) {
      const data = (await r.json()) as { Answer?: Array<{ data: string }> };
      if ((data.Answer ?? []).some(a => a.data.replace(/"\s*"/g, '').replace(/"/g, '').trim() === want)) return { ok: true, method: 'dns', detail: 'DNS record found' };
    }
  } catch { /* try the file */ }
  try {
    const r = await fetchFn(`https://${domain}${verifyFilePath}`, { redirect: 'manual', headers: { 'user-agent': 'PageWatt-Verify/0.1 (+https://pagewatt.com)' } });
    if (r.ok && (await r.text()).trim().split(/\s+/).includes(want)) return { ok: true, method: 'file', detail: 'Verification file found' };
  } catch { /* not reachable */ }
  return { ok: false, detail: `Neither the TXT record ${verifyRecordName(domain)} nor https://${domain}${verifyFilePath} contains ${want} yet. DNS changes can take a few minutes.` };
}
