// The whole network at once (homepage): who sends work, the coordinator, who computes, and a self-hosted
// organization whose packets never leave it. Illustration, not live data. Canvas, no dependencies.
// Runs only while on screen and the tab is visible; a still frame for reduced motion.

import { reducedMotion } from './util.ts';

type Kind = 'own' | 'exchange' | 'market' | 'fleet';
interface Node { id: string; label: string; sub?: string; x: number; y: number; w: number; h: number; side: 'demand' | 'hub' | 'compute' | 'org' }
interface Dot { x: number; y: number; group: string; busy: number }
type Pt = [number, number];
/** A packet follows `path` exactly. `inside`: the last steps within a box, between the line's end and a device. */
interface Packet { path: Pt[]; t: number; speed: number; kind: Kind; back: boolean; inside: boolean; next?: () => void }

const DEMAND = [
  { id: 'sites', label: 'Websites', sub: 'search, alt text, transcripts' },
  { id: 'wiki', label: 'MediaWiki', sub: 'extension' },
  { id: 'console', label: 'Buyer console', sub: 'signed orders' },
  { id: 'code', label: 'Python · JS · API', sub: 'sitemaps, URL lists' },
  { id: 'llm', label: 'LiteLLM · OpenAI batch', sub: 'existing pipelines' }
];
const COMPUTE = [
  { id: 'readers', label: "Readers' browsers", sub: 'said yes on a banner', dots: 54 },
  { id: 'exchange', label: 'Other sites\' readers', sub: 'exchange for credits', dots: 18 },
  { id: 'desktop', label: 'Desktop workers', sub: 'Windows app, Linux script', dots: 8 },
  { id: 'overnight', label: 'Overnight devices', sub: 'charging phones, laptops', dots: 8 }
];
const BUYERS = new Set(['console', 'code', 'llm']);

function colors(el: HTMLElement) {
  const s = getComputedStyle(el);
  const v = (n: string, f: string) => s.getPropertyValue(n).trim() || f;
  const dark = document.documentElement.dataset.theme === 'dark'
    || (document.documentElement.dataset.theme !== 'light' && matchMedia('(prefers-color-scheme: dark)').matches);
  return {
    text: v('--pw-text', '#111'), muted: v('--pw-text-subtle', '#777'), border: v('--pw-border', '#ddd'),
    surface: v('--pw-surface', '#fff'), raised: v('--pw-bg-raised', '#f6f6f6'),
    own: v('--pw-accent', '#2b59ff'), exchange: v(dark ? '--pw-violet-300' : '--pw-violet-600', '#7a4dff'),
    market: v('--pw-text', '#111'), fleet: v(dark ? '--pw-green-300' : '--pw-green-700', '#1a7f4b'),
    font: s.fontFamily || 'system-ui'
  };
}

export function netmap(canvas: HTMLCanvasElement) {
  const ctx = canvas.getContext('2d')!;
  let W = 0, H = 0, nodes: Node[] = [], dots: Dot[] = [], packets: Packet[] = [], C = colors(canvas);
  let running = false, last = 0, spawn = 0;
  const rnd = (a: number, b: number) => a + Math.random() * (b - a);
  const pick = <T>(xs: T[]) => xs[Math.floor(Math.random() * xs.length)]!;
  const node = (id: string) => nodes.find(n => n.id === id)!;
  const mid = (n: Node) => n.y + n.h / 2;
  /** The grey line between a box and the coordinator, as points from the box. On phones it runs along a side rail. */
  function route(n: Node): Pt[] {
    const hub = node('hub'), left = n.side === 'demand';
    const a: Pt = [left ? n.x + n.w : n.x, mid(n)], b: Pt = [left ? hub.x : hub.x + hub.w, mid(hub)];
    if (W >= 700) return [a, b];
    const rail = left ? 12 : W - 12;
    return [[left ? n.x : n.x + n.w, mid(n)], [rail, mid(n)], [rail, mid(hub)], b];
  }
  const length = (path: Pt[]) => path.slice(1).reduce((s, q, i) => s + Math.hypot(q[0] - path[i]![0], q[1] - path[i]![1]), 0);
  /** The point at fraction t of a path. */
  function at(path: Pt[], t: number): Pt {
    let left = length(path) * t;
    for (let i = 1; i < path.length; i++) {
      const a = path[i - 1]!, b = path[i]!, d = Math.hypot(b[0] - a[0], b[1] - a[1]);
      if (left <= d && d > 0) return [a[0] + (b[0] - a[0]) * left / d, a[1] + (b[1] - a[1]) * left / d];
      left -= d;
    }
    return path[path.length - 1]!;
  }

  function layout() {
    const r = canvas.getBoundingClientRect(), dpr = Math.min(2, devicePixelRatio || 1);
    W = r.width; H = W < 700 ? 1040 : 600;
    canvas.style.height = H + 'px';
    canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    nodes = []; dots = [];
    const narrow = W < 700;
    if (!narrow) {
      const colW = Math.min(210, W * 0.2), gap = 12, top = 20, dh = 58;
      DEMAND.forEach((d, i) => nodes.push({ ...d, x: 12, y: top + i * (dh + gap), w: colW, h: dh, side: 'demand' }));
      const hubW = Math.min(200, W * 0.19);
      nodes.push({ id: 'hub', label: 'PageWatt coordinator', sub: 'queues · market · receipts', x: W * 0.5 - hubW / 2 - 30, y: 130, w: hubW, h: 110, side: 'hub' });
      const cx = W - colW - 12;
      let y = top;
      for (const c of COMPUTE) {
        const h = c.dots > 20 ? 118 : c.dots > 10 ? 80 : 64;
        nodes.push({ ...c, x: cx, y, w: colW, h, side: 'compute' }); y += h + gap;
      }
      // The organization: its own coordinator and devices, closed.
      const ow = Math.min(500, W * 0.5);
      nodes.push({ id: 'org', label: 'Organization, self-hosted', sub: 'private fleet: data stays inside', x: W * 0.5 - ow / 2 - 30, y: 410, w: ow, h: 170, side: 'org' });
    } else {
      const w = W - 48, dh = 44, gap = 8;
      DEMAND.forEach((d, i) => nodes.push({ ...d, x: 24, y: 12 + i * (dh + gap), w, h: dh, side: 'demand' }));
      nodes.push({ id: 'hub', label: 'PageWatt coordinator', sub: 'queues · market · receipts', x: W * 0.2, y: 300, w: W * 0.6, h: 70, side: 'hub' });
      let y = 410;
      for (const c of COMPUTE) {
        const h = c.dots > 20 ? 110 : c.dots > 10 ? 80 : 64;
        nodes.push({ ...c, x: 24, y, w, h, side: 'compute' }); y += h + gap;
      }
      nodes.push({ id: 'org', label: 'Organization, self-hosted', sub: 'private fleet: data stays inside', x: 24, y: y + 12, w, h: H - y - 24, side: 'org' });
    }
    // Device dots inside compute groups and the organization.
    for (const c of COMPUTE) {
      const n = node(c.id), area = { x: n.x + 10, y: n.y + 46, w: n.w - 20, h: n.h - 54 };
      const cols = Math.max(1, Math.floor(area.w / 13)), rows = Math.max(1, Math.floor(area.h / 13));
      for (let i = 0; i < Math.min(c.dots, cols * rows); i++) dots.push({ x: area.x + (i % cols) * 13 + 4, y: area.y + Math.floor(i / cols) * 13 + 4, group: c.id, busy: 0 });
    }
    const o = node('org');
    const ox = o.x + o.w * 0.5, oy = o.y + o.h * 0.6;
    nodes.push({ id: 'orghub', label: 'Coordinator', x: ox - 52, y: oy - 18, w: 104, h: 36, side: 'org' });
    for (let i = 0; i < 14; i++) {
      const a = (i / 14) * Math.PI * 2, rx = Math.min(o.w * 0.42, 210), ry = Math.min(o.h * 0.3, 52);
      dots.push({ x: ox + Math.cos(a) * rx, y: oy + Math.sin(a) * ry, group: 'org', busy: 0 });
    }
    C = colors(canvas);
  }

  function send(path: Pt[], kind: Kind, back: boolean, inside: boolean, next?: () => void) {
    packets.push({ path, t: 0, speed: rnd(160, 260) / Math.max(60, length(path)), kind, back, inside, next });
  }

  /** One unit of work: a request goes to the coordinator, a task to a device, the result back, then out. */
  function job() {
    if (Math.random() < 0.22) {
      // Private fleet: the organization's coordinator and its own devices only.
      const oh = node('orghub'), d = pick(dots.filter(x => x.group === 'org'));
      const c: Pt = [oh.x + oh.w / 2, oh.y + oh.h / 2], spoke: Pt[] = [c, [d.x, d.y]];
      send(spoke, 'fleet', false, true, () => { d.busy = 1; send([...spoke].reverse(), 'fleet', true, true); });
      return;
    }
    const src = pick(nodes.filter(n => n.side === 'demand'));
    const kind: Kind = BUYERS.has(src.id) ? 'market' : 'own';
    const group = kind === 'market' ? pick(['readers', 'readers', 'desktop', 'overnight', 'exchange']) : (Math.random() < 0.25 ? 'exchange' : pick(['readers', 'readers', 'readers', 'desktop']));
    const k: Kind = group === 'exchange' && kind === 'own' ? 'exchange' : kind;
    const d = pick(dots.filter(x => x.group === group));
    // Along the sender's line, through the coordinator, along the group's line; then to the device inside the box.
    const way = [...route(src), ...route(node(group)).reverse()], door = way[way.length - 1]!;
    send(way, k, false, false, () => send([door, [d.x, d.y]], k, false, true, () => {
      d.busy = 1;
      send([[d.x, d.y], door], k, true, true, () => send([...way].reverse(), k, true, false));
    }));
  }

  function roundRect(x: number, y: number, w: number, h: number, r: number) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  function line(path: Pt[]) {
    ctx.beginPath(); path.forEach(([x, y], i) => i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)); ctx.stroke();
  }

  /** A task is a plain circle, a result an empty one. */
  function drawPacket(p: Packet) {
    const [x, y] = at(p.path, p.t);
    ctx.beginPath(); ctx.arc(x, y, p.back ? 4 : 5, 0, 7);
    ctx.fillStyle = p.back ? C.surface : C[p.kind]; ctx.fill();
    if (p.back) { ctx.strokeStyle = C[p.kind]; ctx.lineWidth = 2; ctx.stroke(); }
  }

  function draw() {
    ctx.clearRect(0, 0, W, H);
    // Links
    ctx.strokeStyle = C.border; ctx.lineWidth = 1; ctx.setLineDash([]);
    for (const n of nodes) if (n.side === 'demand' || n.side === 'compute') line(route(n));
    // Packets on the links, under the boxes: they leave one box and enter the next.
    for (const p of packets) if (!p.inside) drawPacket(p);
    // Boxes
    for (const n of nodes) {
      if (n.id === 'orghub') continue;
      roundRect(n.x, n.y, n.w, n.h, n.side === 'hub' ? 14 : 10);
      ctx.fillStyle = n.side === 'hub' ? C.text : C.surface; ctx.fill();
      ctx.strokeStyle = n.side === 'org' ? C.fleet : C.border; ctx.lineWidth = n.side === 'org' ? 1.5 : 1;
      ctx.setLineDash(n.side === 'org' ? [6, 5] : []); ctx.stroke(); ctx.setLineDash([]);
      ctx.fillStyle = n.side === 'hub' ? C.surface : C.text;
      ctx.font = `600 ${n.side === 'hub' ? 15 : 13}px ${C.font}`; ctx.textBaseline = 'top';
      const tx = n.side === 'hub' ? n.x + n.w / 2 : n.x + 10;
      ctx.textAlign = n.side === 'hub' ? 'center' : 'left';
      ctx.fillText(n.label, tx, n.side === 'hub' ? n.y + n.h / 2 - 18 : n.y + 8, n.w - 20);
      if (n.sub && (n.h > 50 || n.side !== 'demand')) {
        ctx.font = `12px ${C.font}`; ctx.fillStyle = n.side === 'hub' ? C.surface : C.muted;
        ctx.fillText(n.sub, tx, n.side === 'hub' ? n.y + n.h / 2 + 4 : n.y + 26, n.w - 20);
      }
      ctx.textAlign = 'left';
    }
    // The organization's own links
    const own = node('orghub');
    ctx.strokeStyle = C.border; ctx.lineWidth = 1;
    for (const d of dots) if (d.group === 'org') line([[own.x + own.w / 2, mid(own)], [d.x, d.y]]);
    // Devices
    for (const d of dots) {
      const col = d.group === 'org' ? C.fleet : d.group === 'exchange' ? C.exchange : C.own;
      ctx.fillStyle = C.border; ctx.beginPath(); ctx.arc(d.x, d.y, 4, 0, 7); ctx.fill();
      if (d.busy > 0) { ctx.globalAlpha = d.busy; ctx.fillStyle = col; ctx.beginPath(); ctx.arc(d.x, d.y, 4, 0, 7); ctx.fill(); ctx.globalAlpha = 1; }
    }
    // Packets inside the boxes
    for (const p of packets) if (p.inside) drawPacket(p);
    // Organization coordinator, above its packets
    const oh = node('orghub');
    roundRect(oh.x, oh.y, oh.w, oh.h, 8); ctx.fillStyle = C.fleet; ctx.fill();
    ctx.fillStyle = C.surface; ctx.font = `600 12px ${C.font}`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText(oh.label, oh.x + oh.w / 2, oh.y + oh.h / 2); ctx.textAlign = 'left';
  }

  function frame(now: number) {
    if (!running) return;
    const dt = Math.min(0.05, (now - (last || now)) / 1000); last = now;
    spawn += dt * (W < 700 ? 9 : 16);
    while (spawn > 1) { spawn--; job(); }
    for (const p of packets) p.t += p.speed * dt;
    const done = packets.filter(p => p.t >= 1);
    packets = packets.filter(p => p.t < 1);
    for (const p of done) p.next?.();
    for (const d of dots) d.busy = Math.max(0, d.busy - dt * 0.35);
    draw();
    requestAnimationFrame(frame);
  }

  layout();
  if (reducedMotion()) {
    for (let i = 0; i < 40; i++) job();
    for (const p of packets) p.t = Math.random();
    for (const d of dots) d.busy = Math.random() < 0.4 ? 1 : 0;
    draw();
    new ResizeObserver(() => { layout(); draw(); }).observe(canvas);
    return;
  }
  let inView = false;
  const update = () => {
    const on = inView && document.visibilityState === 'visible';
    if (on && !running) { running = true; last = 0; requestAnimationFrame(frame); }
    if (!on) running = false;
  };
  new IntersectionObserver(([e]) => { inView = !!e?.isIntersecting; update(); }, { threshold: 0.1 }).observe(canvas);
  document.addEventListener('visibilitychange', update);
  let w0 = 0;
  new ResizeObserver(() => { if (Math.abs(canvas.getBoundingClientRect().width - w0) > 2) { w0 = canvas.getBoundingClientRect().width; packets = []; layout(); draw(); } }).observe(canvas);
  new MutationObserver(() => { C = colors(canvas); draw(); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
}
