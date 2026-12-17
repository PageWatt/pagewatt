import { RECIPES, validateJob, type Backend, type JobSpec, type RecipeName } from '@pagewatt/spec';
import { AUDIO_RATE } from '@pagewatt/recipes';
import { AUDIO_SAMPLE } from './samples.ts';
import { PRICES, formatMoney, formatVsAd, visitValue } from './value.ts';
import type { FromWorker, QualityRow, RunResult, ToWorker } from './protocol.ts';

// ---- Jobs: the pinned example specs ----
const modules = import.meta.glob('../../packages/spec/examples/*.job.json', { eager: true, import: 'default' });
const JOBS: JobSpec[] = Object.values(modules) as JobSpec[];
const ORDER: RecipeName[] = ['embed', 'translate', 'transcribe'];
JOBS.sort((a, b) => ORDER.indexOf(a.recipe) - ORDER.indexOf(b.recipe) || a.name.localeCompare(b.name));

const NOTES: Record<string, string> = {
  'embed-minilm': 'Turns text into embeddings for semantic search. About 23 MB on CPU, 90 MB on GPU. Proven in the first bench.',
  'translate-opus-en-fr': 'Small English→French model. About 113 MB on CPU, 429 MB on GPU. First bench: draft quality only.',
  'translate-nllb-en-fr': 'NLLB-200 (600M), 200 languages. Heavy: about 912 MB on CPU and 1.27 GB on GPU (needs shader-f16). Expect a long first download.',
  'transcribe-whisper-tiny-en': 'Whisper tiny, English only. About 44 MB on CPU, 122 MB on GPU.',
  'transcribe-whisper-base': 'Whisper base, multilingual. About 80 MB on CPU, 209 MB on GPU.',
  'transcribe-moonshine-tiny': 'Moonshine tiny, English, built for short audio on small devices. About 32 MB on CPU, 79 MB on GPU.'
};
const UNIT_WORDS: Record<RecipeName, { per: string; short: string; verb: string }> = {
  embed: { per: 'Tokens embedded per minute', short: 'tok', verb: 'tokens' },
  translate: { per: 'Characters translated per minute', short: 'chars', verb: 'characters' },
  transcribe: { per: 'Seconds of audio transcribed per minute', short: 'audio s', verb: 'audio seconds' }
};
const DEFAULT_BATCH: Record<RecipeName, string> = { embed: '16', translate: '16', transcribe: '4' };

// ---- Helpers ----
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const fmt = (n: number, d = 0) => Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d }) : '—';
const td = (label: string, html: string, cls = '') => `<td data-l="${esc(label)}"${cls ? ` class="${cls}"` : ''}>${html}</td>`;
const job = () => JOBS.find(j => j.name === $<HTMLSelectElement>('job').value)!;
const num = (id: string) => +$<HTMLInputElement>(id).value;

// ---- Stored state ----
type Rating = '' | 'ok' | 'minor' | 'serious';
interface QualityRecord { backend: Backend; rows: QualityRow[]; ratings: Rating[]; when: string }
const load = <T>(k: string, d: T): T => { try { return JSON.parse(localStorage.getItem(k) ?? '') as T; } catch { return d; } };
let runs: RunResult[] = load('pagewatt_bench_runs', []);
let quality: Record<string, QualityRecord> = load('pagewatt_bench_quality', {});
const save = () => {
  localStorage.setItem('pagewatt_bench_runs', JSON.stringify(runs));
  localStorage.setItem('pagewatt_bench_quality', JSON.stringify(quality));
};

// ---- Device ----
const device: Record<string, unknown> = {};
async function readDevice() {
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile: boolean }; getBattery?: () => Promise<{ charging: boolean; level: number }> };
  device.mobile = nav.userAgentData ? nav.userAgentData.mobile : /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent);
  device.cores = navigator.hardwareConcurrency ?? null;
  device.memoryGB = nav.deviceMemory ?? null;
  device.webgpu = false; device.shaderF16 = false; device.gpu = null;
  const gpu = (navigator as Navigator & { gpu?: any }).gpu;
  if (gpu) {
    try {
      const a = await gpu.requestAdapter();
      if (a) {
        device.webgpu = true;
        device.shaderF16 = a.features.has('shader-f16');
        const i = a.info ?? {};
        device.gpu = [i.vendor, i.architecture, i.description].filter(Boolean).join(' · ') || 'available (details hidden)';
      }
    } catch { /* no WebGPU */ }
  }
  try { if (nav.getBattery) { const b = await nav.getBattery(); device.charging = b.charging; device.battery = Math.round(b.level * 100); } } catch { /* unsupported */ }
  device.userAgent = navigator.userAgent;
  const rows: Array<[string, string]> = [
    ['Device type', device.mobile ? 'Mobile' : 'Desktop / laptop'],
    ['WebGPU', device.webgpu ? 'Yes' : 'No'],
    ['16-bit GPU math', device.webgpu ? (device.shaderF16 ? 'Yes (shader-f16)' : 'No') : '—'],
    ['GPU', String(device.gpu ?? '—')],
    ['CPU threads', String(device.cores ?? '—')],
    ['Memory', device.memoryGB ? device.memoryGB + ' GB+' : '—'],
    ['Power', device.charging === undefined ? 'Unknown in this browser' : (device.charging ? 'Plugged in' : 'On battery') + ` (${device.battery}%)`]
  ];
  $('dev').innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
  setIdle();
}

// ---- Audio (decoded here: workers have no AudioContext) ----
let audio: Float32Array | null = null;
async function getAudio(): Promise<Float32Array> {
  if (audio) return audio;
  setStatus('Downloading the audio sample…');
  const r = await fetch(AUDIO_SAMPLE.url);
  if (!r.ok) throw new Error(`Audio sample download failed (${r.status}).`);
  const ctx = new OfflineAudioContext(1, 1, AUDIO_RATE);
  const buf = await ctx.decodeAudioData(await r.arrayBuffer());
  const out = new Float32Array(buf.length);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const ch = buf.getChannelData(c);
    for (let i = 0; i < ch.length; i++) out[i]! += ch[i]! / buf.numberOfChannels;
  }
  return (audio = out);
}

// ---- Worker ----
let worker = makeWorker();
const send = (m: ToWorker) => worker.postMessage(m);
let running = false;
let pending: { kind: 'bench' | 'quality'; job: JobSpec; backend: Backend; started: number; ticked: boolean } | null = null;
let clock: ReturnType<typeof setInterval> | undefined;
let statusBase = '';

function makeWorker(): Worker {
  const w = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  w.onmessage = onWorkerMessage;
  // A worker that dies (usually out of memory while loading a big model) sends no message: catch it here.
  w.onerror = e => { e.preventDefault(); workerDied(e.message || 'the worker stopped unexpectedly'); };
  return w;
}
function restartWorker() { worker.terminate(); worker = makeWorker(); }
function workerDied(reason: string) {
  const what = pending ? `${pending.job.name} on ${label(pending.backend)}` : 'the job';
  restartWorker();
  setPhase('Error', 0);
  finish(`Could not run ${what}: ${reason}. This usually means the device ran out of memory for this model. The download is cached, so a CPU run won't fetch it again.`);
}
/** Ends the current run: stops the clock and unlocks the page. */
function finish(message: string) {
  clearInterval(clock); clock = undefined;
  statusBase = '';
  setStatus(message);
  $('qMsg').textContent = '';
  pending = null; setBusy(false);
}
const elapsed = (ms: number) => { const s = Math.round(ms / 1000); return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`; };

function setPhase(text: string, pct: number) { $('kPhase').textContent = text; $('kBar').style.width = Math.max(0, Math.min(100, pct)) + '%'; }
function setStatus(t: string) { $('status').textContent = t; }
function setBusy(b: boolean) {
  running = b;
  $<HTMLButtonElement>('stop').disabled = !b;
  for (const id of ['runCpu', 'qRun', 'job', 'clear']) ($(id) as HTMLButtonElement).disabled = b;
  setIdle();
}
function setIdle() {
  const j = job();
  const gpuOk = !!device.webgpu && !!j.model.dtype.webgpu;
  $<HTMLButtonElement>('runGpu').disabled = running || !gpuOk;
  $<HTMLButtonElement>('runCpu').disabled = running || !j.model.dtype.wasm;
  $<HTMLButtonElement>('qRun').disabled = running || j.recipe === 'embed';
}
const label = (b: Backend) => (b === 'webgpu' ? 'GPU (WebGPU)' : 'CPU (WASM)');

function onWorkerMessage(e: MessageEvent<FromWorker>) {
  const m = e.data;
  if (m.type === 'phase') setPhase(m.text, m.pct);
  else if (m.type === 'tick' && pending) {
    pending.ticked = true;
    $('kBig').textContent = fmt(m.unitsPerSecond * 60);
    $('kSub').textContent = `${pending.job.name} · ${label(pending.backend)} · ${fmt(m.inputsPerSecond, 2)} inputs/s`;
  } else if (m.type === 'done') {
    runs.unshift(m.result); runs = runs.slice(0, 100); save();
    $('kBig').textContent = fmt(m.result.unitsPerSecond * 60);
    finish(`Finished ${m.result.job} on ${label(m.result.backend)} in ${fmt(m.result.seconds, 1)} s${m.result.loadSeconds ? ` (model load ${fmt(m.result.loadSeconds, 1)} s)` : ''}.`);
    render();
  } else if (m.type === 'quality') {
    const prev = quality[m.job];
    const keep = prev && prev.rows.length === m.rows.length && prev.rows.every((r, i) => r.output === m.rows[i]!.output);
    quality[m.job] = { backend: m.backend, rows: m.rows, ratings: keep ? prev.ratings : m.rows.map(() => ''), when: new Date().toISOString() };
    save();
    finish('');
    $('qMsg').textContent = `Done in ${fmt(m.seconds, 1)} s on ${label(m.backend)}.`;
    render();
  } else if (m.type === 'error') {
    finish('Could not run: ' + m.message);
  } else if (m.type === 'fatal') {
    workerDied(m.message);
  }
}

async function start(kind: 'bench' | 'quality', backend: Backend) {
  if (running) return;
  const j = job();
  const check = validateJob(j);
  if (!check.ok) { setStatus('This job spec is invalid: ' + check.errors.join('; ')); return; }
  setBusy(true);
  try {
    const a = j.recipe === 'transcribe' ? await getAudio() : undefined;
    pending = { kind, job: j, backend, started: performance.now(), ticked: false };
    statusBase = `${kind === 'bench' ? 'Running' : 'Checking quality of'} ${j.name} on ${label(backend)}…`;
    setStatus(statusBase);
    clock = setInterval(() => { if (pending && statusBase) setStatus(`${statusBase} ${elapsed(performance.now() - pending.started)}`); }, 1000);
    if (kind === 'bench') {
      $('kLab').textContent = UNIT_WORDS[j.recipe].per; $('kBig').textContent = '—';
      $('kSub').textContent = `${j.name} · ${label(backend)}`;
      send({ type: 'bench', job: j, backend, batch: num('sBatch'), cap: num('sCap'), seconds: Math.max(5, num('sDur') || 30), audio: a });
    } else {
      $('qMsg').textContent = 'Running…';
      send({ type: 'quality', job: j, backend, audio: a });
    }
  } catch (err) {
    finish('Could not start: ' + (err instanceof Error ? err.message : String(err)));
  }
}

// ---- Prices ----
function renderPriceFields() {
  $('priceFields').innerHTML = ORDER.map(r => {
    const p = PRICES[r];
    const unit = RECIPES[r].marketUnitLabel;
    return `<div class="group">${esc(r)}</div>
      <label>Chosen price<select id="pp-${r}">${p.presets.map(x => `<option value="${x.id}"${x.id === p.realistic ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}<option value="custom">Custom</option></select></label>
      <label>$ per ${esc(unit)}<input id="pv-${r}" type="number" step="any" value="${p.presets.find(x => x.id === p.realistic)!.price}"></label>`;
  }).join('');
  for (const r of ORDER) {
    const sel = $<HTMLSelectElement>(`pp-${r}`), val = $<HTMLInputElement>(`pv-${r}`);
    sel.addEventListener('change', () => { const x = PRICES[r].presets.find(p => p.id === sel.value); if (x) val.value = String(x.price); render(); });
    val.addEventListener('input', () => { sel.value = 'custom'; render(); });
  }
}
const realisticPrice = (r: RecipeName) => PRICES[r].presets.find(p => p.id === PRICES[r].realistic)!.price;

// ---- Rendering ----
function qualitySummary(j: JobSpec): string {
  const q = quality[j.name];
  if (j.recipe === 'embed') return 'proven (first bench)';
  if (!q) return '<span class="mute">not checked</span>';
  if (j.recipe === 'transcribe') return `WER ${fmt((q.rows[0]?.wer ?? NaN) * 100, 0)}%`;
  const c = { ok: 0, minor: 0, serious: 0 };
  for (const r of q.ratings) if (r) c[r]++;
  const rated = c.ok + c.minor + c.serious;
  if (!rated) return '<span class="mute">not rated</span>';
  return `${c.ok} OK · ${c.minor} minor · <span${c.serious ? ' class="bad"' : ''}>${c.serious} serious</span>${rated < q.ratings.length ? ` <span class="mute">(${rated}/${q.ratings.length})</span>` : ''}`;
}

function renderGate() {
  const cpm = num('pCpm'), min = num('pMin');
  $('gateBody').innerHTML = JOBS.map(j => {
    const best = runs.filter(r => r.job === j.name && r.cap === 30).sort((a, b) => b.unitsPerSecond - a.unitsPerSecond)[0];
    const w = UNIT_WORDS[j.recipe];
    if (!best) return `<tr>${td('Job', esc(j.name))}${td('Best 30% run', '<span class="mute">no 30% run yet</span>')}${'<td></td>'.repeat(6)}${td('Quality', qualitySummary(j))}</tr>`;
    const real = visitValue({ recipe: j.recipe, unitsPerSecond: best.unitsPerSecond, price: realisticPrice(j.recipe), minutesPerVisit: min, cpm });
    const chosen = visitValue({ recipe: j.recipe, unitsPerSecond: best.unitsPerSecond, price: num(`pv-${j.recipe}`), minutesPerVisit: min, cpm });
    return `<tr>${td('Job', esc(j.name))}${td('Best 30% run', esc(label(best.backend)))}${td('Throughput', `${fmt(best.unitsPerSecond, best.unitsPerSecond < 100 ? 1 : 0)} ${w.short}/s`)}${td('Per visit', `${fmt(real.unitsPerVisit)} ${w.verb}`)}${td('Realistic value', formatMoney(real.valuePerVisit))}${td('vs one ad', formatVsAd(real.vsAd))}${td('At chosen price', formatMoney(chosen.valuePerVisit))}${td('vs one ad', formatVsAd(chosen.vsAd))}${td('Quality', qualitySummary(j))}</tr>`;
  }).join('');
}

function renderRuns() {
  if (!runs.length) { $('runsBody').innerHTML = '<tr><td colspan="9" class="mute">No runs yet.</td></tr>'; return; }
  $('runsBody').innerHTML = runs.map(r => `<tr>${td('When', esc(new Date(r.when).toLocaleString()) + (r.stopped ? ' <span class="mute">(stopped)</span>' : ''))}${td('Job', esc(r.job))}${td('Backend', esc(label(r.backend)))}${td('Cap', r.cap + '%')}${td('Batch', String(r.batch))}${td('Load (s)', String(r.loadSeconds))}${td('Inputs/s', fmt(r.inputsPerSecond, 2))}${td('Throughput', `${fmt(r.unitsPerSecond, r.unitsPerSecond < 100 ? 1 : 0)} ${UNIT_WORDS[r.recipe].short}/s`)}${td('Batch p50 (ms)', String(r.p50ms))}</tr>`).join('');
}

function renderQuality() {
  const j = job(), q = quality[j.name];
  $('qNote').textContent = j.recipe === 'translate'
    ? 'Translates ten varied sentences (interface text, finance, an idiom, dates, a literary line). Rate each one: could it be published as is?'
    : j.recipe === 'transcribe'
      ? `Transcribes an 11-second clip (${AUDIO_SAMPLE.credit}) and measures the word error rate against the known text. Lower is better; under 10% is usable. This speech is famous and likely in the training data, so treat a perfect score as optimistic.`
      : 'Embedding quality was checked in the first bench. Pick a translation or transcription job.';
  if (!q || j.recipe === 'embed') { $('qOut').innerHTML = ''; return; }
  if (j.recipe === 'transcribe') {
    const r = q.rows[0]!;
    $('qOut').innerHTML = `<table class="stack"><thead><tr><th>Reference</th><th class="wrap">Model output</th><th>Word error rate</th></tr></thead><tbody><tr>${td('Reference', esc(r.reference), 'wrap')}${td('Model output', esc(r.output), 'wrap')}${td('Word error rate', fmt((r.wer ?? NaN) * 100, 0) + '%')}</tr></tbody></table>`;
    return;
  }
  const opts: Array<[Rating, string]> = [['', 'Rate…'], ['ok', 'OK'], ['minor', 'Minor issue'], ['serious', 'Serious error']];
  $('qOut').innerHTML = `<table class="stack"><thead><tr><th>#</th><th class="wrap">English</th><th class="wrap">Model output</th><th>Your verdict</th></tr></thead><tbody>${q.rows.map((r, i) =>
    `<tr>${td('#', String(i + 1))}${td('English', esc(r.input), 'wrap')}${td('Model output', esc(r.output), 'wrap')}${td('Your verdict', `<select data-i="${i}" aria-label="Verdict for sentence ${i + 1}">${opts.map(([v, t]) => `<option value="${v}"${q.ratings[i] === v ? ' selected' : ''}>${t}</option>`).join('')}</select>`)}</tr>`).join('')}</tbody></table>`;
  for (const s of $('qOut').querySelectorAll('select')) s.addEventListener('change', () => {
    q.ratings[+s.dataset.i!] = s.value as Rating; save(); renderGate();
  });
}

function renderJob() {
  const j = job();
  const check = validateJob(j);
  const dt = (b: Backend) => { const d = j.model.dtype[b]; return d === undefined ? 'not supported' : typeof d === 'string' ? d : Object.values(d).join(' + '); };
  $('jobNote').innerHTML = `${esc(NOTES[j.name] ?? '')}<br>${esc(j.model.id)} @ ${esc(j.model.revision.slice(0, 10))} · GPU ${esc(dt('webgpu'))} · CPU ${esc(dt('wasm'))} · ${check.ok ? 'spec valid, model pinned' : '<span class="bad">invalid spec</span>'}`;
  $('specJson').textContent = JSON.stringify(j, null, 2);
  $('kLab').textContent = UNIT_WORDS[j.recipe].per;
  $<HTMLSelectElement>('sBatch').value = DEFAULT_BATCH[j.recipe];
  setIdle();
}

function render() { renderGate(); renderRuns(); renderQuality(); }

// ---- Events ----
$<HTMLSelectElement>('job').innerHTML = ORDER.map(r => `<optgroup label="${r}">${JOBS.filter(j => j.recipe === r).map(j => `<option value="${j.name}">${esc(j.name)} (${esc(j.model.id.split('/')[1])})</option>`).join('')}</optgroup>`).join('');
$('job').addEventListener('change', () => { renderJob(); renderQuality(); });
$('runGpu').addEventListener('click', () => start('bench', 'webgpu'));
$('runCpu').addEventListener('click', () => start('bench', 'wasm'));
$('qRun').addEventListener('click', () => {
  // Use the backend that last ran this job successfully (NLLB may only fit on the CPU); else prefer the GPU.
  const j = job(), lastOk = runs.find(r => r.job === j.name);
  start('quality', lastOk ? lastOk.backend : device.webgpu && j.model.dtype.webgpu ? 'webgpu' : 'wasm');
});
$('stop').addEventListener('click', () => {
  if (pending && !pending.ticked) {
    // Still loading: the worker can't be interrupted mid-load, so replace it.
    restartWorker(); setPhase('Stopped', 0); finish('Stopped while loading. Downloaded files stay cached.');
    return;
  }
  send({ type: 'stop' }); statusBase = 'Stopping after the current batch…'; setStatus(statusBase);
});
for (const id of ['pCpm', 'pMin']) $(id).addEventListener('input', renderGate);
$('clear').addEventListener('click', () => { if (confirm('Delete all runs and quality ratings stored on this device?')) { runs = []; quality = {}; save(); render(); } });
$('copy').addEventListener('click', async () => {
  const payload = { exported: new Date().toISOString(), device, jobs: JOBS.map(j => ({ name: j.name, model: j.model.id, revision: j.model.revision, sha256: j.model.sha256 })), runs, quality };
  try { await navigator.clipboard.writeText(JSON.stringify(payload, null, 2)); $('copyMsg').textContent = 'Copied.'; }
  catch { $('copyMsg').textContent = 'Copy was blocked by the browser.'; }
});

renderPriceFields(); renderJob(); render(); readDevice();
