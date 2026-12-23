// math.pagewatt.com: runs PageWatt's trial-factoring program on this device when the visitor presses the button.
// The program is the runtime file the runner uses, checked against its pinned sha256 before it runs. Results stay
// on this page. Text only, never HTML from outside.
(() => {
  const box = document.querySelector('.tf');
  if (!box) return;
  const $ = s => box.querySelector(s), status = $('[data-status]'), button = $('[data-run]');
  const say = t => { status.textContent = t; };
  // Published factors of small Mersenne numbers, from 2^39 to 2^83.
  const KNOWN = [[59, '3203431780337'], [67, '761838257287'], [101, '7432339208719'], [103, '3976656429941438590393'],
    [83, '57912614113275649087721'], [109, '870035986098720987332873'], [97, '13842607235828485645766393']];
  const CLASSES = 4620n;
  const visible = () => new Promise(res => { if (!document.hidden) return res(); const f = () => { if (!document.hidden) { document.removeEventListener('visibilitychange', f); res(); } }; document.addEventListener('visibilitychange', f); });
  const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');

  async function load() {
    const r = await fetch(box.dataset.runtime);
    if (!r.ok) throw new Error('the program could not be downloaded');
    const buf = await r.arrayBuffer();
    if (hex(await crypto.subtle.digest('SHA-256', buf)) !== box.dataset.sha256) throw new Error('the downloaded program does not match its published hash, so it was not run');
    return import(URL.createObjectURL(new Blob([buf], { type: 'text/javascript' })));
  }

  // The first piece of trial factoring M(p) from 2^bits, in the first class that can hold a factor.
  function firstPiece(p, bits, n) {
    const P = BigInt(p), kmin = ((1n << BigInt(bits)) - 1n + 2n * P - 1n) / (2n * P);
    for (let c = 0n; c < CLASSES; c++) {
      const q = 2n * c * P + 1n, m8 = q % 8n;
      if ((m8 !== 1n && m8 !== 7n) || [3n, 5n, 7n, 11n].some(r => q % r === 0n)) continue;
      const j = kmin <= c ? 0n : (kmin - c + CLASSES - 1n) / CLASSES;
      return { p, q0: String(2n * P * (c + CLASSES * j) + 1n), step: String(2n * P * CLASSES), n };
    }
  }

  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      if (!navigator.gpu) throw new Error('this browser does not offer WebGPU, which the program needs (recent Chrome, Edge or Safari)');
      say('Downloading the program (8 KB) and checking its hash…');
      const mod = await load();
      const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
      if (!adapter) throw new Error('no graphics processor is available to WebGPU');
      const gpu = await mod.gpuFactor(await adapter.requestDevice());
      const rows = $('[data-rows]');
      $('.tf-table').hidden = false;
      rows.textContent = '';
      let found = 0;
      for (const [p, f] of KNOWN) {
        await visible();
        const q = BigInt(f), step = 2n * BigInt(p) * CLASSES, at = (q - 400n) / step < 1000n ? (q - 400n) / step : 1000n;
        say(`Searching M${p}…`);
        const r = await gpu.run({ p, q0: String(q - at * step), step: String(step), n: Number(at) + 5000 });
        const ok = r.factors.includes(f);
        if (ok) found++;
        const tr = document.createElement('tr');
        for (const t of [`M${p} = 2^${p} − 1`, f, ok ? `Found among ${r.tested.toLocaleString('en-US')} candidates tested` : 'Not found']) { const td = document.createElement('td'); td.textContent = t; tr.append(td); }
        rows.append(tr);
      }
      await visible();
      say('Measuring the speed on 134 million candidates near 2^74…');
      const piece = firstPiece(120000007, 74, 1 << 27);
      await gpu.run({ ...piece, n: 1 << 18 }); // warm-up
      await visible();
      const t0 = performance.now(), r = await gpu.run(piece), s = (performance.now() - t0) / 1000;
      const rate = piece.n / s;
      $('[data-speed]').textContent = `Speed: ${(rate / 1e6).toFixed(1)} million candidates per second (${piece.n.toLocaleString('en-US')} candidates for M(120,000,007) in ${s.toFixed(2)} s, ${r.tested.toLocaleString('en-US')} of them left after the sieve). At a 30% limit, as on a website, one such piece would take about ${Math.round(s / 0.3)} seconds.`;
      say(`${found} of ${KNOWN.length} published factors found. Nothing was sent anywhere.`);
    } catch (e) {
      say(`The test stopped: ${e.message || e}.`);
    }
    button.disabled = false;
  });
})();
