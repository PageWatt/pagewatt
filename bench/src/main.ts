import { PRESETS, fitsDevice, taskInfo, validateJob, workUnit, type Backend, type InputKind, type JobSpec, type PresetName, type WorkUnit } from '@pagewatt/spec';
import { AUDIO_RATE } from '@pagewatt/recipes';
import { AUDIO_SAMPLE } from './samples.ts';
import { PLAIN_PRICE_KINDS, PRICES, formatMoney, formatVsAd, usefulVisit, visitValue } from './value.ts';
import type { FromWorker, QualityRow, RunResult, ToWorker } from './protocol.ts';

// ---- Jobs: the pinned example specs (any task; presets first) ----
const modules = import.meta.glob('../../packages/spec/examples/*.job.json', { eager: true, import: 'default' });
const JOBS: JobSpec[] = Object.values(modules) as JobSpec[];
const PRESET_ORDER = Object.keys(PRESETS) as PresetName[];
const KIND_ORDER: InputKind[] = ['text', 'image', 'audio'];
const groupOf = (j: JobSpec) => (j.preset ? `Preset: ${j.preset}` : `Plain task: ${taskInfo(j).input} in`);
const rank = (j: JobSpec) => (j.preset ? PRESET_ORDER.indexOf(j.preset) : 10 + KIND_ORDER.indexOf(taskInfo(j).input));
JOBS.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));

const NOTES: Record<string, string> = {
  'embed-minilm': 'Turns text into embeddings for semantic search. About 23 MB on CPU, 90 MB on GPU.',
  'translate-opus-en-fr': 'Small English→French model. About 113 MB on CPU, 429 MB on GPU. Draft quality only (3/10 serious errors).',
  'translate-nllb-en-fr': 'NLLB-200 (600M). Did not load on the GPU of a 16 GB Iris Xe laptop and was too slow on its CPU. Expect a 0.9–1.3 GB download.',
  'transcribe-whisper-tiny-en': 'Whisper tiny, English only. About 44 MB on CPU, 122 MB on GPU.',
  'transcribe-whisper-base': 'Whisper base, multilingual. About 80 MB on CPU, 209 MB on GPU.',
  'transcribe-whisper-small-fr': 'Whisper small, French preset (12% word errors on LibriVox French). About 300 MB on GPU, 250 MB on CPU.',
  'transcribe-moonshine-tiny': 'Moonshine tiny, English, built for short audio on small devices. About 32 MB on CPU, 79 MB on GPU.',
  'sentiment-distilbert': 'Positive/negative sentiment of English text. About 68 MB on CPU, 268 MB on GPU.',
  'classify-image-mobilevit': 'Labels a photo with ImageNet classes. 23 MB. Full precision on both backends: the 8-bit build labelled cats as "stove".',
  'detect-objects-yolos': 'Finds and boxes objects in a photo (COCO classes). About 10 MB on CPU, 26 MB on GPU.',
  'generate-qwen2-5-0-5b': 'Prompt over pages, summary (text). WebLLM, Qwen2.5 0.5B Instruct q4f16_1 (MLC): 290 MB, GPU only (needs shader-f16). Measured 18 Dec 2026 on an Iris Xe laptop: 13.7 tokens/s. The bench runs the main model of a job: the 1.5B rung of its ladder is job generate-qwen2-5-1-5b.',
  'generate-qwen2-5-1-5b': 'Prompt over pages, summary (text). WebLLM, Qwen2.5 1.5B Instruct q4f16_1 (MLC): 880 MB, GPU only. Measured 18 Dec 2026 on an Iris Xe laptop: 6.9 tokens/s, better summaries.',
  'classify-qwen2-5-0-5b': 'Prompt over pages, classify into 6 topics (label). WebLLM, Qwen2.5 0.5B. Quality samples show the expected label: count matches.',
  'extract-qwen2-5-0-5b': 'Prompt over pages, extract fields (JSON schema). WebLLM, Qwen2.5 0.5B. Answers that break the schema are refused, as on the platform.',
    'alt-text-vit-gpt2': 'Writes a one-line caption for a photo (draft alt text). About 0.3 GB on CPU, more on GPU.',
  'alt-text-florence2': 'Alt text preset, short variant: Florence-2 base (230M) writes a one-line caption. About 258 MB on GPU, 279 MB on CPU (same model as OCR, downloaded once).',
  'alt-text-florence2-detailed': 'Alt text preset, detailed variant: a paragraph describing the image (for long descriptions, not the alt attribute). Same 219 MB model.',
  'ocr-florence2': 'OCR preset: Florence-2 reads the text of a scanned page. Quality is measured as character error rate on two 1895 book pages against Wikisource\'s proofread text. Same 219 MB model.',
  'image-embed-clip': 'Image embeddings for visual search: CLIP ViT-B/32 image tower, 512 numbers per image. About 92 MB (8-bit) on both backends.'
};
const UNIT_WORDS: Record<WorkUnit['unit'], { per: string; short: string; plural: string }> = {
  token: { per: 'Tokens per minute', short: 'tok', plural: 'tokens' },
  character: { per: 'Characters per minute', short: 'chars', plural: 'characters' },
  'audio second': { per: 'Seconds of audio per minute', short: 'audio s', plural: 'audio seconds' },
  image: { per: 'Images per minute', short: 'images', plural: 'images' }
};
const defaultBatch = (j: JobSpec) => {
  const t = taskInfo(j);
  if (j.preset === 'generate') return '1';
  return t.input === 'audio' || t.input === 'image' ? '4' : t.batch ? '16' : '8';
};

// ---- Helpers ----
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const esc = (s: unknown) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
const fmt = (n: number, d = 0) => Number.isFinite(n) ? n.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d }) : '—';
const td = (label: string, html: string, cls = '') => `<td data-l="${esc(label)}"${cls ? ` class="${cls}"` : ''}>${html}</td>`;
const job = () => JOBS.find(j => j.name === $<HTMLSelectElement>('job').value)!;
const jobByName = (name: string) => JOBS.find(j => j.name === name);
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
/** The work unit of a stored run (runs saved before spec v0.2 have no unit: take it from the job). */
const runUnit = (r: RunResult): WorkUnit['unit'] | undefined => r.unit ?? (jobByName(r.job) ? workUnit(jobByName(r.job)!).unit : undefined);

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
  deviceRead = true;
  renderJob();
}
let deviceRead = false;

/** Would the platform send this job to this device? (The bench runs it either way: measuring is its purpose.) */
function fitNote(j: JobSpec): string {
  if (!deviceRead) return '';
  const profile = { memoryGB: device.memoryGB as number | null, shaderF16: !!device.shaderF16 };
  const parts = (['webgpu', 'wasm'] as Backend[]).filter(b => j.model.dtype[b]).map(b => {
    if (b === 'webgpu' && !device.webgpu) return 'GPU: no WebGPU here';
    const f = fitsDevice(j, b, profile);
    const name = b === 'webgpu' ? 'GPU' : 'CPU';
    return f.ok ? `${name}: would get work (${Math.round(f.mb!)} MB)` : `<span class="bad">${name}: wouldn't get work</span> (${esc(f.reason)})`;
  });
  return `<br>On this device: ${parts.join(' · ')}`;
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
  $<HTMLButtonElement>('qRun').disabled = running || taskInfo(j).output === 'embedding';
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
    const g = m.result.outputTokensPerSecond !== undefined
      ? ` Generation (busy): ${fmt(m.result.promptTokensPerSecond ?? NaN, 0)} prompt tokens/s read, ${fmt(m.result.outputTokensPerSecond, 1)} tokens/s written, ${fmt(m.result.secondsPerPage ?? NaN, 1)} s per page.` : '';
    finish(`Finished ${m.result.job} on ${label(m.result.backend)} in ${fmt(m.result.seconds, 1)} s${m.result.loadSeconds ? ` (model load ${fmt(m.result.loadSeconds, 1)} s)` : ''}.${g}`);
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
    const a = taskInfo(j).input === 'audio' ? await getAudio() : undefined;
    pending = { kind, job: j, backend, started: performance.now(), ticked: false };
    statusBase = `${kind === 'bench' ? 'Running' : 'Checking quality of'} ${j.name} on ${label(backend)}…`;
    setStatus(statusBase);
    clock = setInterval(() => { if (pending && statusBase) setStatus(`${statusBase} ${elapsed(performance.now() - pending.started)}`); }, 1000);
    if (kind === 'bench') {
      $('kLab').textContent = UNIT_WORDS[workUnit(j).unit].per; $('kBig').textContent = '—';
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

// ---- Prices: per preset (with references) and per input kind for plain tasks ----
function renderPriceFields() {
  const presetFields = PRESET_ORDER.map(p => {
    const pr = PRICES[p];
    return `<div class="group">Preset: ${esc(p)}</div>
      <label>Chosen price<select id="pp-${p}">${pr.presets.map(x => `<option value="${x.id}"${x.id === pr.realistic ? ' selected' : ''}>${esc(x.label)}</option>`).join('')}<option value="custom">Custom</option></select></label>
      <label>$ per ${esc(PRESETS[p].marketUnitLabel)}<input id="pv-${p}" type="number" step="any" value="${pr.presets.find(x => x.id === pr.realistic)!.price}"></label>`;
  }).join('');
  const plainFields = `<div class="group">Plain tasks (no reference price)</div>` + PLAIN_PRICE_KINDS.map(k => {
    const u = { text: '1M characters', audio: '1 hour of audio', image: '1,000 images' }[k];
    return `<label>${esc(k[0]!.toUpperCase() + k.slice(1))}, $ per ${u}<input id="pk-${k}" type="number" step="any" placeholder="not set"></label>`;
  }).join('');
  $('priceFields').innerHTML = presetFields + plainFields;
  for (const p of PRESET_ORDER) {
    const sel = $<HTMLSelectElement>(`pp-${p}`), val = $<HTMLInputElement>(`pv-${p}`);
    sel.addEventListener('change', () => { const x = PRICES[p].presets.find(q => q.id === sel.value); if (x) val.value = String(x.price); render(); });
    val.addEventListener('input', () => { sel.value = 'custom'; render(); });
  }
  for (const k of PLAIN_PRICE_KINDS) $(`pk-${k}`).addEventListener('input', renderGate);
}
/** [realistic reference price or NaN, chosen price or NaN] for a job. */
function pricesFor(j: JobSpec): [number, number] {
  if (j.preset) {
    const pr = PRICES[j.preset];
    return [pr.presets.find(p => p.id === pr.realistic)!.price, num(`pv-${j.preset}`)];
  }
  const v = $<HTMLInputElement>(`pk-${taskInfo(j).input}`).value;
  return [NaN, v === '' ? NaN : +v];
}

// ---- Rendering ----
function qualitySummary(j: JobSpec): string {
  const q = quality[j.name];
  if (taskInfo(j).output === 'embedding' && j.preset !== 'image-embed') return j.preset === 'embed' ? 'proven (first bench)' : '<span class="mute">no sample check</span>';
  if (!q) return '<span class="mute">not checked</span>';
  if (q.rows[0]?.wer !== undefined) return `WER ${fmt(q.rows[0].wer * 100, 0)}%`;
  if (q.rows[0]?.cer !== undefined) return `CER ${q.rows.map(r => fmt((r.cer ?? NaN) * 100, 1) + '%').join(' · ')}`;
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
    const u = workUnit(j), w = UNIT_WORDS[u.unit];
    const name = `${esc(j.name)}<br><span class="mute">${esc(j.task)}</span>`;
    if (!best) return `<tr>${td('Job', name)}${td('Best 30% run', '<span class="mute">no 30% run yet</span>')}${'<td></td>'.repeat(6)}${td('Quality', qualitySummary(j))}</tr>`;
    const [realPrice, chosenPrice] = pricesFor(j);
    const value = (price: number) => visitValue({ unitsPerSecond: best.unitsPerSecond, marketUnit: u.marketUnit, price, minutesPerVisit: min, cpm });
    const real = value(realPrice), chosen = value(chosenPrice);
    const money = (n: number) => (Number.isFinite(n) ? formatMoney(n) : '<span class="mute">no price</span>');
    return `<tr>${td('Job', name)}${td('Best 30% run', esc(label(best.backend)))}${td('Throughput', `${fmt(best.unitsPerSecond, best.unitsPerSecond < 100 ? 1 : 0)} ${w.short}/s`)}${td('Per visit', `${fmt(real.unitsPerVisit)} ${w.plural}`)}${td('Realistic value', money(real.valuePerVisit))}${td('vs one ad', formatVsAd(real.vsAd))}${td('At chosen price', money(chosen.valuePerVisit))}${td('vs one ad', formatVsAd(chosen.vsAd))}${td('Quality', qualitySummary(j))}</tr>`;
  }).join('');
}

function renderUseful() {
  const min = num('pMin');
  $('usefulBody').innerHTML = JOBS.map(j => {
    const mine = runs.filter(r => r.job === j.name && r.cap === 30), best = [...mine].sort((a, b) => b.unitsPerSecond - a.unitsPerSecond)[0];
    if (!best) return '';
    // 0 means the model was already in memory from the run before: not a visit's loading time.
    const loads = mine.filter(r => r.backend === best.backend && r.loadSeconds > 0).map(r => r.loadSeconds);
    const visit = (loadSeconds: number, trusted: boolean) => usefulVisit({
      minutesPerVisit: min, inputsPerSecond: best.inputsPerSecond, loadSeconds, trusted,
      duplicateRate: j.verification.duplicate_rate, knownAnswerRate: j.verification.known_answer_rate, crowd: j.verification.crowd
    });
    const cells = (load: number, trusted: boolean) => { const v = visit(load, trusted); return `${td('Load', `${fmt(load, 1)} s`)}${td('Useful inputs', fmt(v.usefulInputs))}${td('Share of raw', `${fmt(v.share * 100)}%`)}`; };
    const name = `${esc(j.name)}<br><span class="mute">${esc(label(best.backend))}</span>`;
    if (!loads.length) return `<tr>${td('Job', name)}${td('Raw inputs', fmt(visit(0, true).rawInputs))}${td('First visit', '<span class="mute">reload the page and run again to measure loading</span>')}${'<td></td>'.repeat(5)}</tr>`;
    return `<tr>${td('Job', name)}${td('Raw inputs', fmt(visit(0, true).rawInputs))}${cells(Math.max(...loads), false)}${cells(Math.min(...loads), true)}</tr>`;
  }).join('') || '<tr><td colspan="8" class="mute">No 30% run yet.</td></tr>';
}

function renderRuns() {
  if (!runs.length) { $('runsBody').innerHTML = '<tr><td colspan="9" class="mute">No runs yet.</td></tr>'; return; }
  $('runsBody').innerHTML = runs.map(r => {
    const unit = runUnit(r);
    return `<tr>${td('When', esc(new Date(r.when).toLocaleString()) + (r.stopped ? ' <span class="mute">(stopped)</span>' : ''))}${td('Job', esc(r.job))}${td('Backend', esc(label(r.backend)))}${td('Cap', r.cap + '%')}${td('Batch', String(r.batch))}${td('Load (s)', String(r.loadSeconds))}${td('Inputs/s', fmt(r.inputsPerSecond, 2))}${td('Throughput', `${fmt(r.unitsPerSecond, r.unitsPerSecond < 100 ? 1 : 0)} ${unit ? UNIT_WORDS[unit].short : ''}/s${r.outputTokensPerSecond !== undefined ? `<br><span class="mute">${fmt(r.outputTokensPerSecond, 1)} tok/s out · ${fmt(r.secondsPerPage ?? NaN, 1)} s/page</span>` : ''}`)}${td('Batch p50 (ms)', String(r.p50ms))}</tr>`;
  }).join('');
}

function renderQuality() {
  const j = job(), q = quality[j.name], t = taskInfo(j);
  $('qNote').textContent = j.preset === 'generate'
    ? 'Runs six short web pages (history, science, literature, travel, politics, a how-to). For labels, the expected label is shown: count matches. Rate each result: could it be used as is?'
    : j.preset === 'ocr'
    ? 'Reads two scanned pages of The Time Machine (1895) and measures the character error rate against Wikisource\'s proofread text (letters and digits only; the running head and page number count as small errors). Under 3% is good, over 10% needs review.'
    : j.preset === 'image-embed'
      ? 'Embeds the eight sample photos and shows, for each, the closest other photo. Rate each pairing: does it make sense? (The set has two cats and a tiger, two streets and a house, so some pairs are obvious.)'
      : t.output === 'embedding'
    ? 'Embeddings are numbers, so there is nothing to read here; the embed preset was checked in the first bench.'
    : t.input === 'text'
      ? 'Runs ten varied English sentences (interface text, finance, an idiom, dates, a literary line). Rate each result: could it be used as is?'
      : t.input === 'image'
        ? 'Runs eight public sample photos (animals, objects, places). Rate each result: is it right?'
        : j.task === 'automatic-speech-recognition'
          ? `Transcribes an 11-second clip (${AUDIO_SAMPLE.credit}) and measures the word error rate against the known text. Under 10% is usable. The speech is famous and likely in the training data, so a perfect score is optimistic.`
          : `Runs an 11-second clip (${AUDIO_SAMPLE.credit}). Rate the result.`;
  if (!q || (t.output === 'embedding' && j.preset !== 'image-embed')) { $('qOut').innerHTML = ''; return; }
  if (q.rows[0]?.cer !== undefined) {
    $('qOut').innerHTML = `<table class="stack"><thead><tr><th class="wrap">Page</th><th class="wrap">Reference</th><th class="wrap">Model output</th><th>Character error rate</th></tr></thead><tbody>${q.rows.map(r =>
      `<tr>${td('Page', `<a href="${esc(r.image)}">${esc(r.input)}</a>`, 'wrap')}${td('Reference', esc(r.reference), 'wrap')}${td('Model output', esc(r.output), 'wrap')}${td('Character error rate', fmt((r.cer ?? NaN) * 100, 1) + '%')}</tr>`).join('')}</tbody></table>`;
    return;
  }
  if (q.rows[0]?.wer !== undefined) {
    const r = q.rows[0];
    $('qOut').innerHTML = `<table class="stack"><thead><tr><th>Reference</th><th class="wrap">Model output</th><th>Word error rate</th></tr></thead><tbody><tr>${td('Reference', esc(r.reference), 'wrap')}${td('Model output', esc(r.output), 'wrap')}${td('Word error rate', fmt((r.wer ?? NaN) * 100, 0) + '%')}</tr></tbody></table>`;
    return;
  }
  const opts: Array<[Rating, string]> = [['', 'Rate…'], ['ok', 'OK'], ['minor', 'Minor issue'], ['serious', 'Serious error']];
  const input = (r: QualityRow) => (r.image ? `<img src="${esc(r.image)}" alt="${esc(r.input)}" width="120" loading="lazy" style="border-radius:6px;display:block">` : esc(r.input));
  $('qOut').innerHTML = `<table class="stack"><thead><tr><th>#</th><th class="wrap">Input</th><th class="wrap">Model output</th><th>Your verdict</th></tr></thead><tbody>${q.rows.map((r, i) =>
    `<tr>${td('#', String(i + 1))}${td('Input', input(r) + (r.reference ? `<br><span class="mute">expected: ${esc(r.reference)}</span>` : ''), 'wrap')}${td('Model output', `<span class="out">${esc(r.output)}</span>`, 'wrap')}${td('Your verdict', `<select data-i="${i}" aria-label="Verdict for sample ${i + 1}">${opts.map(([v, s]) => `<option value="${v}"${q.ratings[i] === v ? ' selected' : ''}>${s}</option>`).join('')}</select>`)}</tr>`).join('')}</tbody></table>`;
  for (const s of $('qOut').querySelectorAll('select')) s.addEventListener('change', () => {
    q.ratings[+s.dataset.i!] = s.value as Rating; save(); renderGate();
  });
}

function renderJob() {
  const j = job();
  const check = validateJob(j);
  const t = taskInfo(j);
  const dt = (b: Backend) => { const d = j.model.dtype[b]; return d === undefined ? 'not supported' : typeof d === 'string' ? d : Object.values(d).join(' + '); };
  $('jobNote').innerHTML = `${esc(NOTES[j.name] ?? '')}<br>Task <b>${esc(j.task)}</b> (${esc(t.input)} → ${esc(t.output)}) · ${esc(j.model.id)} @ ${esc(j.model.revision.slice(0, 10))} · GPU ${esc(dt('webgpu'))} · CPU ${esc(dt('wasm'))} · ${Object.keys(j.model.files).length} pinned files · ${check.ok ? 'spec valid' : '<span class="bad">invalid spec</span>'}${fitNote(j)}`;
  $('specJson').textContent = JSON.stringify(j, null, 2);
  $('kLab').textContent = UNIT_WORDS[workUnit(j).unit].per;
  $<HTMLSelectElement>('sBatch').value = defaultBatch(j);
  setIdle();
}

function render() { renderGate(); renderUseful(); renderRuns(); renderQuality(); }

// ---- Events ----
const groups = [...new Set(JOBS.map(groupOf))];
$<HTMLSelectElement>('job').innerHTML = groups.map(g => `<optgroup label="${esc(g)}">${JOBS.filter(j => groupOf(j) === g).map(j => `<option value="${j.name}">${esc(j.name)} (${esc(j.model.id.split('/')[1])})</option>`).join('')}</optgroup>`).join('');
$('job').addEventListener('change', () => { renderJob(); renderQuality(); });
$('runGpu').addEventListener('click', () => start('bench', 'webgpu'));
$('runCpu').addEventListener('click', () => start('bench', 'wasm'));
$('qRun').addEventListener('click', () => {
  // Use the backend that last ran this job successfully (some models only fit on the CPU); else prefer the GPU.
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
for (const id of ['pCpm', 'pMin']) $(id).addEventListener('input', () => { renderGate(); renderUseful(); });
$('clear').addEventListener('click', () => { if (confirm('Delete all runs and quality ratings stored on this device?')) { runs = []; quality = {}; save(); render(); } });
$('copy').addEventListener('click', async () => {
  const payload = { exported: new Date().toISOString(), device, jobs: JOBS.map(j => ({ name: j.name, task: j.task, preset: j.preset, model: j.model.id, revision: j.model.revision, sha256: j.model.sha256 })), runs, quality };
  try { await navigator.clipboard.writeText(JSON.stringify(payload, null, 2)); $('copyMsg').textContent = 'Copied.'; }
  catch { $('copyMsg').textContent = 'Copy was blocked by the browser.'; }
});

renderPriceFields(); renderJob(); render(); readDevice();
