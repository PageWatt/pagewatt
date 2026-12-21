// AskBot (/ask/): a chat over PageWatt's own documentation that runs on the visitor's device.
// Loaded only on that page, never with the site script.
//
// Before the visitor starts it, questions are answered by word matching over the index of passages
// (/ask/index.json, built with the site): no model, nothing downloaded but that file. "Start the local
// assistant" downloads, after a plain statement of the size:
//   - the search model (MiniLM, 8-bit, 24 MB), in the PageWatt sandbox (pinned, checked by sha256), to
//     find passages by meaning;
//   - with WebGPU and 16-bit GPU math, a small language model (Qwen2.5 1.5B, or 0.5B on smaller devices)
//     on WebLLM, in a worker with the same pinning rules, which writes a short answer from those passages.
// Questions and conversations never leave the device: conversations are kept in IndexedDB (store.ts).

import { fitsDevice } from '@pagewatt/spec';
import { Sandbox } from '@pagewatt/runner/sandbox';
import { detectDevice } from '@pagewatt/runner/device';
import { Bm25, decodeVectors, rank, unit, type AskIndex, type Hit } from './retrieve.ts';
import { EMBED_JOB, LLMS, RUNTIME_BYTES, SEARCH_RUNTIME_BYTES, storedAskModels, type Llm } from './models.ts';
import { deleteAllThreads, deleteThread, listThreads, newThread, saveThread, titleFrom, type Message, type Source, type Thread } from './store.ts';
import type { FromLlm, ToLlm } from './llm-worker.ts';
import { esc, formatAnswer } from './format.ts';
import './ask.css';

const mb = (bytes: number) => Math.round(bytes / 1e6);
const EMBED_MB = mb(EMBED_JOB.model.bytes!.wasm!);
const SEARCH_MB = EMBED_MB + mb(SEARCH_RUNTIME_BYTES);
const llmMB = (m: Llm) => mb(m.job.model.bytes!.webgpu!);

const $ = <T extends HTMLElement = HTMLElement>(root: ParentNode, s: string) => root.querySelector<T>(s)!;

const SYSTEM = 'You answer questions about PageWatt, using only the numbered sources the user gives. Cite the sources you use by number in square brackets, like [1]. If the sources do not contain the answer, reply exactly: I don\'t know. Never guess or add facts that are not in the sources. Answer in at most five short sentences of plain text, in your own words: do not copy tables or headings.';

// ---- The engine: index, search model, language model ----

type State = 'idle' | 'loading' | 'ready';

class Engine {
  index: AskIndex | null = null;
  bm25: Bm25 | null = null;
  vectors: (Float32Array | null)[] | null = null;
  ready: Promise<void>;
  state: State = 'idle';
  /** The language model offered (null: this device can't run one), and the one loaded. */
  choice: Llm | null = null;
  model: Llm | null = null;
  noLlm = '';
  private sandbox: Sandbox | null = null;
  private llm: Worker | null = null;
  private pending: { id: number; onToken: (t: string) => void; resolve: () => void; reject: (e: Error) => void } | null = null;
  private nextId = 1;
  onChange: () => void = () => {};
  onProgress: (text: string, fraction: number) => void = () => {};

  constructor() {
    this.ready = (async () => {
      const r = await fetch('/ask/index.json');
      if (!r.ok) throw new Error(`the documentation index could not be loaded (${r.status})`);
      this.index = (await r.json()) as AskIndex;
      this.bm25 = new Bm25(this.index.passages);
      this.vectors = this.index.model === EMBED_JOB.model.sha256 ? decodeVectors(this.index) : null;
    })();
    this.ready.catch(() => {});
  }

  /** Which language model this device can run, if any. */
  async pick() {
    const device = await detectDevice();
    const profile = { ...device, memoryGB: device.memoryGB ?? (device.mobile ? 4 : 8), largeModels: true, downloadBudgetMB: 1000 };
    const fits = LLMS.filter(m => fitsDevice(m.job, 'webgpu', profile).ok);
    if (!device.backends.includes('webgpu')) this.noLlm = 'this browser has no WebGPU';
    else if (!device.shaderF16) this.noLlm = "this device's GPU lacks 16-bit math (shader-f16)";
    else if (!fits.length) this.noLlm = fitsDevice(LLMS[1]!.job, 'webgpu', profile).reason ?? 'this device is too small';
    // Phones get the small model even when the large one fits: it answers about twice as fast.
    this.choice = device.mobile ? fits[fits.length - 1] ?? null : fits[0] ?? null;
    // Downloaded once, then kept: a model already in this browser is preferred and loads without asking again
    // (the visitor chose it on an earlier visit; nothing is fetched, it is read from this device).
    try {
      const stored = new Set((await storedAskModels()).map(m => m.id));
      const saved = localStorage.getItem('pagewatt:ask-model');
      const have = fits.filter(m => stored.has(m.job.model.id));
      const pick = have.find(m => m.job.model.id === saved) ?? have[0];
      if (pick && stored.has(EMBED_JOB.model.id)) { this.choice = pick; this.cached = true; }
    } catch { /* storage unavailable: offer the download as usual */ }
    this.onChange();
    if (this.cached) void this.start();
  }

  /** The chosen model is already stored in this browser: starting reads it from the device. */
  cached = false;

  get downloadMB() { return SEARCH_MB + (this.choice ? llmMB(this.choice) + mb(RUNTIME_BYTES) : 0); }

  async start() {
    if (this.state !== 'idle') return;
    this.state = 'loading';
    this.onChange();
    try { if (this.choice) localStorage.setItem('pagewatt:ask-model', this.choice.job.model.id); } catch { /* blocked */ }
    // Ask the browser to keep the files (not evicted under storage pressure), so the download stays once-only.
    void navigator.storage?.persist?.().catch(() => false);
    let embedMB = 0, gotLlmMB = 0, fraction = 0, note = this.cached
      ? 'Already on this device: nothing is downloaded, the model is being prepared on the GPU.'
      : this.choice ? 'Preparing the model (the first start can take a minute or two).' : '';
    const want = EMBED_MB + (this.choice ? llmMB(this.choice) : 0);
    const show = () => {
      const got = embedMB + (this.choice ? Math.max(gotLlmMB, fraction * llmMB(this.choice)) : 0);
      this.onProgress(this.cached ? `Loading from this device (${want} MB, already downloaded). ${note}` : `Loading on this device: ${Math.round(Math.min(got, want))} of ${want} MB.${note ? ` ${note}` : ''}`, Math.min(1, got / want));
    };
    show();
    try {
      // The search model, in the PageWatt sandbox (CPU build: every device runs it, and it matches the index).
      this.sandbox = new Sandbox();
      this.sandbox.onProgress = l => { embedMB = Math.min(EMBED_MB, l / 1e6); show(); };
      const embed = this.sandbox.load(EMBED_JOB, 'wasm').then(() => { embedMB = EMBED_MB; show(); });
      let llm: Promise<void> = Promise.resolve();
      const model = this.choice;
      if (model) {
        const worker = new Worker(new URL('./llm-worker.ts', import.meta.url), { type: 'module' });
        this.llm = worker;
        llm = new Promise<void>((resolve, reject) => {
          worker.onmessage = (e: MessageEvent<FromLlm>) => {
            const m = e.data;
            if (m.type === 'progress') { gotLlmMB = m.loadedBytes / 1e6; fraction = m.fraction; note = shortText(m.text) || note; show(); }
            else if (m.type === 'loaded') { this.model = model; resolve(); }
            else if (m.type === 'error' && m.id === undefined) reject(new Error(m.message));
            else this.onLlm(m);
          };
          worker.onerror = e => { e.preventDefault(); reject(new Error(e.message || 'the model worker stopped')); };
        });
        this.post({ type: 'load', job: model.job });
      }
      const [e, l] = await Promise.allSettled([embed, llm]);
      if (this.state !== 'loading') return; // unloaded meanwhile
      if (e.status === 'rejected') throw e.reason;
      if (l.status === 'rejected') {
        this.llm?.terminate(); this.llm = null;
        this.noLlm = `the language model did not load: ${(l.reason as Error).message}`;
      }
      this.state = 'ready';
      this.onChange();
    } catch (err) {
      if (this.state !== 'loading') return;
      this.unload();
      this.onProgress(`The local assistant could not start: ${(err as Error).message}. Word matching still works.`, 0);
    }
  }

  /** Frees the models (memory and GPU). The downloaded files stay in this browser. */
  unload() {
    this.post({ type: 'interrupt' });
    this.llm?.terminate();
    this.sandbox?.kill('unloaded');
    this.llm = null; this.sandbox = null; this.model = null;
    this.state = 'idle';
    this.pending?.reject(new Error('unloaded'));
    this.pending = null;
    this.onChange();
  }

  interrupt() { this.post({ type: 'interrupt' }); }
  private post(m: ToLlm) { this.llm?.postMessage(m); }
  private onLlm(m: FromLlm) {
    const p = this.pending;
    if (!p || !('id' in m) || m.id !== p.id) return;
    if (m.type === 'token') p.onToken(m.text);
    else if (m.type === 'done') { this.pending = null; p.resolve(); }
    else if (m.type === 'error') { this.pending = null; p.reject(new Error(m.message)); }
  }

  private async questionVector(q: string): Promise<Float32Array | null> {
    if (!this.sandbox?.alive || this.state !== 'ready' || !this.vectors) return null;
    const out = await this.sandbox.run([q]).catch(() => null);
    const first = out?.outcomes[0];
    if (!first || !('output' in first)) return null;
    return unit(Float32Array.from((first.output as number[]).flat(4) as number[]));
  }

  /** Top passages for a question; byMeaning tells whether the question vector was used. */
  async search(q: string): Promise<{ hits: Hit[]; byMeaning: boolean }> {
    await this.ready;
    const qv = await this.questionVector(q);
    return { hits: rank(this.bm25!.scores(q), this.vectors, qv, 5, 2, this.index!.passages.map(p => p.url)), byMeaning: qv !== null };
  }

  source(h: Hit, snippet: boolean): Source {
    const p = this.index!.passages[h.index]!;
    return { title: p.title, section: p.section, url: p.url, ...(snippet ? { snippet: p.text.slice(0, 280) + (p.text.length > 280 ? '…' : '') } : {}) };
  }

  /** Streams an answer written from the passages. */
  generate(q: string, hits: Hit[], onToken: (t: string) => void): Promise<void> {
    const passages = hits.map(h => this.index!.passages[h.index]!);
    const sources = passages.map((p, i) => `[${i + 1}] ${p.title}${p.section ? ` — ${p.section}` : ''}\n${p.text}`).join('\n\n');
    const id = this.nextId++;
    return new Promise<void>((resolve, reject) => {
      this.pending = { id, resolve, reject, onToken };
      this.post({ type: 'ask', id, maxTokens: 300, messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: `Question: ${q}\n\nSources:\n\n${sources}\n\nAnswer the question from the sources: ${q}` }] });
    });
  }
}

/** WebLLM's progress text, shortened ("Fetching param cache[3/20]: …"). */
function shortText(t: string): string {
  const m = /cache\[(\d+)\/(\d+)\]/.exec(t);
  if (m) return `Model part ${m[1]} of ${m[2]}.`;
  return /shader|gpu/i.test(t) ? 'Preparing the GPU.' : '';
}

const ICON = {
  plus: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>',
  edit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16Z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 7h14M10 7V4.5h4V7M7 7l1 13h8l1-13"/></svg>',
  menu: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>',
  send: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19V5M6 11l6-6 6 6"/></svg>',
  stop: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="7" y="7" width="10" height="10" rx="1.5"/></svg>'
};

// ---- The page ----

class ChatApp {
  private engine = new Engine();
  private threads: Thread[] = [];
  private current: Thread = newThread();
  private busy = false;
  private renaming: string | null = null;
  /** The conversation whose deletion is being confirmed. */
  private deleting: string | null = null;
  private confirmAll = false;
  private progress = { text: '', fraction: 0 };

  constructor(private root: HTMLElement) {
    root.innerHTML = `
      <aside class="chat__side" id="chat-side" aria-label="Conversations">
        <div class="chat__side-head">
          <button class="btn btn--sm chat__new" type="button" data-new>${ICON.plus}New chat</button>
          <button class="chat__icon chat__close-side" type="button" data-close-side aria-label="Close the conversation list"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
        </div>
        <ol class="chat__threads" data-threads></ol>
        <div class="chat__side-foot" data-side-foot></div>
      </aside>
      <div class="chat__scrim" data-scrim hidden></div>
      <section class="chat__main" aria-label="Conversation">
        <div class="chat__bar">
          <button class="chat__icon chat__open-side" type="button" data-open-side aria-controls="chat-side" aria-expanded="false" aria-label="Conversations">${ICON.menu}</button>
          <h1 class="chat__title" data-title>AskBot</h1>
          <div class="chat__model" data-model></div>
        </div>
        <div class="chat__scroll" data-scroll>
          <div class="chat__log" data-log aria-live="polite"></div>
        </div>
        <form class="chat__composer" data-form novalidate>
          <div class="chat__offer" data-offer hidden></div>
          <div class="chat__box">
            <label class="sr-only" for="chat-q">Your question</label>
            <textarea id="chat-q" rows="1" maxlength="1000" placeholder="Ask a question about PageWatt" enterkeyhint="send"></textarea>
            <button class="chat__send" type="submit" data-send aria-label="Send">${ICON.send}</button>
          </div>
          <p class="chat__hint">Answers come from PageWatt's documentation and can be wrong: follow the links to check.<br>Runs on this device; conversations stay in this browser.</p>
        </form>
      </section>`;
    const input = $<HTMLTextAreaElement>(root, 'textarea');
    const grow = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 200)}px`; };
    input.addEventListener('input', grow);
    input.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $<HTMLFormElement>(root, 'form').requestSubmit(); }
    });
    $<HTMLFormElement>(root, 'form').addEventListener('submit', e => {
      e.preventDefault();
      if (this.busy) { this.engine.interrupt(); return; }
      const q = input.value;
      if (!q.trim()) return;
      input.value = ''; grow();
      void this.ask(q);
    });
    $(root, '[data-new]').addEventListener('click', () => { this.select(newThread()); this.drawer(false); input.focus(); });
    $(root, '[data-open-side]').addEventListener('click', () => this.drawer(true));
    $(root, '[data-close-side]').addEventListener('click', () => this.drawer(false));
    $(root, '[data-scrim]').addEventListener('click', () => this.drawer(false));
    root.addEventListener('keydown', e => { if (e.key === 'Escape' && root.hasAttribute('data-drawer')) this.drawer(false); });

    this.engine.onChange = () => { this.renderModel(); this.refresh(); };
    this.engine.onProgress = (text, fraction) => { this.progress = { text, fraction }; this.refresh(); };
    void this.engine.pick();
    void this.load();
  }

  private async load() {
    try { this.threads = await listThreads(); } catch { this.threads = []; }
    this.renderThreads();
    this.renderLog();
  }

  private drawer(open: boolean) {
    this.root.toggleAttribute('data-drawer', open);
    $(this.root, '[data-scrim]').hidden = !open;
    $(this.root, '[data-open-side]').setAttribute('aria-expanded', String(open));
    if (open) $(this.root, '[data-new]').focus();
  }

  private select(t: Thread) {
    this.current = t;
    this.renaming = this.deleting = null;
    this.renderThreads();
    this.renderLog();
  }

  // ---- Sidebar ----

  private renderThreads() {
    const list = $(this.root, '[data-threads]');
    list.innerHTML = this.threads.length ? '' : '<li class="chat__empty-list">No conversations yet.</li>';
    for (const t of this.threads) {
      const li = document.createElement('li');
      li.className = 'chat__thread';
      if (t.id === this.current.id) li.setAttribute('aria-current', 'true');
      if (this.renaming === t.id) {
        li.innerHTML = `<form class="chat__rename"><label class="sr-only" for="rn-${t.id}">Conversation name</label><input id="rn-${t.id}" maxlength="80" value="${esc(t.title)}"></form>`;
        const input = $<HTMLInputElement>(li, 'input');
        const done = async (save: boolean) => {
          if (this.renaming !== t.id) return;
          this.renaming = null;
          const title = input.value.trim();
          if (save && title && title !== t.title) { t.title = title; await saveThread(t); }
          this.renderThreads();
          this.renderTitle();
        };
        $(li, 'form').addEventListener('submit', e => { e.preventDefault(); void done(true); });
        input.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); void done(false); } });
        input.addEventListener('blur', () => void done(true));
        list.append(li);
        input.focus(); input.select();
        continue;
      }
      if (this.deleting === t.id) {
        li.innerHTML = `<div class="chat__thread-ask" role="group" aria-label="Delete “${esc(t.title)}”?"><span>Delete?</span>
          <button class="btn btn--sm chat__danger" type="button" data-yes>Delete</button><button class="btn btn--sm btn--ghost" type="button" data-no>Cancel</button></div>`;
        const cancel = () => { this.deleting = null; this.renderThreads(); };
        $(li, '[data-yes]').addEventListener('click', async () => {
          this.deleting = null;
          await deleteThread(t.id);
          this.threads = this.threads.filter(x => x.id !== t.id);
          if (this.current.id === t.id) this.select(newThread()); else this.renderThreads();
        });
        $(li, '[data-no]').addEventListener('click', cancel);
        li.addEventListener('keydown', e => { if (e.key === 'Escape') { e.stopPropagation(); cancel(); } });
        list.append(li);
        $(li, '[data-no]').focus();
        continue;
      }
      li.innerHTML = `<button class="chat__thread-open" type="button" title="${esc(t.title)}">${esc(t.title)}</button>
        <span class="chat__thread-actions">
          <button class="chat__icon" type="button" data-rename title="Rename" aria-label="Rename “${esc(t.title)}”">${ICON.edit}</button>
          <button class="chat__icon" type="button" data-delete title="Delete" aria-label="Delete “${esc(t.title)}”">${ICON.trash}</button>
        </span>`;
      $(li, '.chat__thread-open').addEventListener('click', () => { this.select(t); this.drawer(false); });
      $(li, '[data-rename]').addEventListener('click', () => { this.renaming = t.id; this.deleting = null; this.renderThreads(); });
      $(li, '[data-delete]').addEventListener('click', () => { this.deleting = t.id; this.renderThreads(); });
      list.append(li);
    }
    this.renderSideFoot();
  }

  private renderSideFoot() {
    const foot = $(this.root, '[data-side-foot]');
    if (!this.threads.length) { foot.innerHTML = '<p>Conversations are kept in this browser only.</p>'; return; }
    foot.innerHTML = this.confirmAll
      ? `<p role="alert">${this.threads.length === 1 ? 'Delete the conversation' : `Delete all ${this.threads.length} conversations`} from this browser? This can't be undone.</p>
         <p class="chat__confirm"><button class="btn btn--sm chat__danger" type="button" data-all-yes>Delete all</button><button class="btn btn--sm btn--ghost" type="button" data-all-no>Cancel</button></p>`
      : `<p>Conversations are kept in this browser only.</p><button class="chat__link" type="button" data-all>Delete all conversations</button>`;
    foot.querySelector('[data-all]')?.addEventListener('click', () => { this.confirmAll = true; this.renderSideFoot(); $(foot, '[data-all-no]').focus(); });
    foot.querySelector('[data-all-no]')?.addEventListener('click', () => { this.confirmAll = false; this.renderSideFoot(); });
    foot.querySelector('[data-all-yes]')?.addEventListener('click', async () => {
      await deleteAllThreads();
      this.threads = [];
      this.confirmAll = false;
      this.select(newThread());
    });
  }

  // ---- Model status and the start offer ----

  private renderModel() {
    const e = this.engine;
    const el = $(this.root, '[data-model]');
    const manage = '<button class="chat__link chat__manage" type="button" data-manage>Manage downloads</button>';
    if (e.state === 'idle') el.innerHTML = `<span class="chat__dot"></span><span>Word matching</span>${manage}`;
    else if (e.state === 'loading') el.innerHTML = `<span class="chat__dot is-loading"></span><span>Loading…</span>${manage}`;
    else {
      el.innerHTML = `<span class="chat__dot is-on"></span><span>${e.model ? esc(e.model.name) : 'MiniLM search'} · on this device</span><button class="chat__link" type="button" data-unload>Unload</button>${manage}`;
      $(el, '[data-unload]').addEventListener('click', () => e.unload());
    }
    // The runner's downloads manager: lists and deletes what PageWatt stored on this site (models, and
    // WebLLM's stored files), with this page's conversations among PageWatt's data.
    $(el, '[data-manage]').addEventListener('click', () => void import('@pagewatt/runner/manage').then(m => m.openManager({ own: { webllm: true } })));
  }

  /** After a model state change: the welcome text in an empty conversation, else the line above the composer. */
  private refresh() {
    if (!this.current.messages.length) this.renderLog(); else this.renderOffer();
  }

  /** Above the composer, in a conversation with messages: start reminder or progress. */
  private renderOffer() {
    const e = this.engine;
    const box = $(this.root, '[data-offer]');
    if (e.state === 'ready' || !this.current.messages.length) { box.hidden = true; return; }
    box.hidden = false;
    if (e.state === 'loading') {
      box.innerHTML = `<div class="chat__bar-progress"><i style="width:${Math.round(this.progress.fraction * 100)}%"></i></div><p aria-live="polite">${esc(this.progress.text)}</p>`;
      return;
    }
    box.innerHTML = `${this.progress.text ? `<p>${esc(this.progress.text)}</p>` : ''}<p>Word matching only. <button class="chat__link" type="button" data-go>Start the local assistant</button> (${e.downloadMB} MB, runs on this device) for answers by meaning${e.choice ? ', written from the passages' : ''}.</p>`;
    $(box, '[data-go]').addEventListener('click', () => void e.start());
  }

  private welcome(): string {
    const e = this.engine;
    const m = e.choice;
    const other = m && LLMS.find(x => llmMB(x) < llmMB(m));
    const starting = e.state === 'loading';
    return `<div class="chat__welcome">
      <h2>AskBot · PageWatt</h2>
      <div class="chat__local">
        <p><b>AskBot runs in the browser.</b> Questions and answers are not sent to a server. As in a PageWatt job, the AI models run on the user's own device.</p>
        <ul>
          <li><b>Fetched once:</b> the docs index from pagewatt.com (already loaded), the model files from Hugging Face, the runtimes (transformers.js${m ? ', WebLLM' : ''}) from jsDelivr. Every file is checked against its pinned hash.</li>
          <li><b>Never uploaded:</b> questions, answers and conversation history. History is stored only in this browser; rename or delete it from the conversation list, and edit or delete each question in the conversation.</li>
        </ul>
      </div>
      <p>Answers come from PageWatt's documentation, step-by-step guides and specification, with links to the passages used. Each question is answered independently of earlier ones.</p>
      <div class="chat__start">
        <p>Until you start the local assistant, questions are matched by words against the docs index, in this page.</p>
        <p class="chat__size">${m
          ? `Download: about <b>${e.downloadMB} MB</b>, once: the search model MiniLM and its runtime (${SEARCH_MB} MB) and the language model ${esc(m.name)} with WebLLM (${llmMB(m) + mb(RUNTIME_BYTES)} MB), from Hugging Face and jsDelivr. Every file is checked against its pinned hash and kept in this browser for next time.`
          : `Download: <b>${SEARCH_MB} MB</b>, once: the search model MiniLM and its runtime, from Hugging Face and jsDelivr, checked against its pinned hash and kept in this browser for next time. ${e.noLlm ? `No written answers on this device (${esc(e.noLlm)}): you get the closest passages, with links.` : ''}`}</p>
        ${e.state === 'ready'
          ? `<p class="chat__status"><b>Ready.</b> ${e.model ? `${esc(e.model.name)} and MiniLM are loaded on this device.` : `MiniLM is loaded on this device; answers show the closest passages${e.noLlm ? ` (${esc(e.noLlm)})` : ''}.`}</p>`
          : starting
          ? `<div class="chat__bar-progress"><i style="width:${Math.round(this.progress.fraction * 100)}%"></i></div><p class="chat__status" aria-live="polite">${esc(this.progress.text)}</p>`
          : `${this.progress.text ? `<p class="chat__status">${esc(this.progress.text)}</p>` : ''}<p class="chat__actions"><button class="btn btn--primary btn--sm" type="button" data-go>Start the local assistant</button>
             ${other ? `<button class="chat__link" type="button" data-smaller>Use the smaller model instead (${llmMB(other)} MB, faster, less precise)</button>` : ''}</p>`}
      </div>
      <details class="chat__how"><summary>How it works</summary>
        <p>The documentation index (every page cut into short passages, each with a vector computed when the site was built) comes from pagewatt.com when this page opens. MiniLM turns your question into a vector in the PageWatt sandbox, and the closest passages are picked by meaning and by words. ${m ? `${esc(m.name)} reads the five closest and writes a short answer that cites them, on your GPU through WebLLM ${'0.2.89'}.` : ''}</p>
        <p>Model files are pinned to fixed revisions and checked against their sha256 before they run, as for any PageWatt job (see <a href="/security/">Security model</a>). <b>Unload</b> frees memory and GPU; to delete the files, use your browser's site data settings. Small models make mistakes: important answers should be checked against the linked passages.</p>
      </details>
    </div>`;
  }

  // ---- Conversation ----

  private renderTitle() {
    $(this.root, '[data-title]').textContent = this.current.messages.length ? this.current.title : 'AskBot';
  }

  private renderLog() {
    this.renderTitle();
    const log = $(this.root, '[data-log]');
    if (!this.current.messages.length) {
      log.innerHTML = this.welcome();
      log.querySelector('[data-go]')?.addEventListener('click', () => void this.engine.start());
      const m = this.engine.choice;
      log.querySelector('[data-smaller]')?.addEventListener('click', () => { this.engine.choice = LLMS.find(x => m && llmMB(x) < llmMB(m)) ?? m; this.renderLog(); });
      this.renderOffer();
      return;
    }
    log.innerHTML = '';
    for (const msg of this.current.messages) log.append(this.messageEl(msg));
    this.renderOffer();
    this.scrollDown();
  }

  private messageEl(msg: Message): HTMLElement {
    const el = document.createElement('div');
    if (msg.role === 'user') { el.className = 'chat-q'; this.fillQuestion(el, msg); return el; }
    el.className = 'chat-msg chat-msg--assistant';
    this.fillAnswer(el, msg);
    return el;
  }

  /** A question with its buttons. Questions are answered independently, so an edit replaces one answer and leaves the rest. */
  private fillQuestion(el: HTMLElement, msg: Message) {
    const t = this.current;
    el.innerHTML = `<div class="chat-msg chat-msg--user"><p></p></div>
      <div class="chat-q__actions"><button class="chat__icon" type="button" data-edit-q title="Edit" aria-label="Edit this question">${ICON.edit}</button>
        <button class="chat__icon" type="button" data-delete-q title="Delete" aria-label="Delete this question and its answer">${ICON.trash}</button></div>`;
    $(el, 'p').textContent = msg.text;
    $(el, '[data-edit-q]').addEventListener('click', () => { if (!this.busy) this.editQuestion(el, msg, t); });
    $(el, '[data-delete-q]').addEventListener('click', () => {
      if (this.busy) return;
      const box = $(el, '.chat-q__actions');
      box.innerHTML = '<span>Delete this question and its answer?</span><button class="btn btn--sm chat__danger" type="button" data-yes>Delete</button><button class="btn btn--sm btn--ghost" type="button" data-no>Cancel</button>';
      $(box, '[data-yes]').addEventListener('click', () => { if (!this.busy) void this.deleteQuestion(el, msg, t); });
      $(box, '[data-no]').addEventListener('click', () => this.fillQuestion(el, msg));
      $(box, '[data-no]').focus();
    });
  }

  private editQuestion(el: HTMLElement, msg: Message, t: Thread) {
    el.innerHTML = `<form class="chat-q__form"><textarea aria-label="Edit the question" rows="2"></textarea>
      <div class="chat-q__actions"><span>The answer to this question is replaced.</span><button class="btn btn--sm btn--ghost" type="button" data-no>Cancel</button><button class="btn btn--sm btn--primary" type="submit">Save and answer</button></div></form>`;
    const text = $<HTMLTextAreaElement>(el, 'textarea'), form = $<HTMLFormElement>(el, 'form');
    const grow = () => { text.style.height = 'auto'; text.style.height = `${text.scrollHeight + 2}px`; };
    const cancel = () => { this.fillQuestion(el, msg); $(el, '[data-edit-q]').focus(); };
    text.value = msg.text;
    text.addEventListener('input', grow);
    text.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.stopPropagation(); cancel(); }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
    });
    $(el, '[data-no]').addEventListener('click', cancel);
    form.addEventListener('submit', e => {
      e.preventDefault();
      if (this.busy || !text.value.trim() || this.current !== t) return;
      void this.ask(text.value, { msg, el });
    });
    grow(); text.focus();
  }

  private async deleteQuestion(el: HTMLElement, msg: Message, t: Thread) {
    const at = t.messages.indexOf(msg);
    if (at < 0) return;
    const answered = t.messages[at + 1]?.role === 'assistant';
    t.messages.splice(at, answered ? 2 : 1);
    if (answered) el.nextElementSibling?.remove();
    el.remove();
    if (t.messages.length) { await saveThread(t).catch(() => {}); return; }
    await deleteThread(t.id).catch(() => {}); // its last question: nothing is left to keep
    this.threads = this.threads.filter(x => x.id !== t.id);
    this.select(newThread());
  }

  private fillAnswer(el: HTMLElement, msg: Message) {
    const sources = msg.sources ?? [];
    const list = sources.length ? `<ol class="chat-sources">${sources.map(s => `<li><a href="${esc(s.url)}">${esc(s.title)}${s.section ? ` — ${esc(s.section)}` : ''}</a>${s.snippet ? `<p>${esc(s.snippet)}</p>` : ''}</li>`).join('')}</ol>` : '';
    if (msg.kind === 'answer') {
      el.innerHTML = `<div class="chat-msg__text">${formatAnswer(msg.text, sources)}</div>${list ? `<p class="chat-msg__label">Sources</p>${list}` : ''}${msg.model ? `<p class="chat-msg__meta">${esc(msg.model)}, on this device</p>` : ''}`;
    } else {
      el.innerHTML = `<div class="chat-msg__text"><p>${esc(msg.text)}</p></div>${list}`;
    }
  }

  private scrollDown() {
    const s = $(this.root, '[data-scroll]');
    s.scrollTop = s.scrollHeight;
  }

  private setBusy(busy: boolean) {
    this.busy = busy;
    this.root.toggleAttribute('data-busy', busy);
    const b = $(this.root, '[data-send]');
    b.innerHTML = busy ? ICON.stop : ICON.send;
    b.setAttribute('aria-label', busy ? 'Stop answering' : 'Send');
    b.classList.toggle('is-stop', busy);
  }

  /** Answers a question: a new one at the end, or an edited one in its place. */
  private async ask(raw: string, edit?: { msg: Message; el: HTMLElement }) {
    const q = raw.trim();
    const t = this.current;
    if (!t.messages.length) {
      t.title = titleFrom(q);
      t.created = Date.now();
    }
    if (edit) {
      if (edit.msg === t.messages[0] && t.title === titleFrom(edit.msg.text)) t.title = titleFrom(q); // an automatic name follows its question
      edit.msg.text = q;
    } else t.messages.push({ role: 'user', text: q });
    const question = edit?.msg ?? t.messages.at(-1)!;
    this.setBusy(true);
    const log = $(this.root, '[data-log]');
    if (!edit) {
      if (t.messages.length === 1) log.innerHTML = '';
      log.append(this.messageEl(question));
    } else {
      this.fillQuestion(edit.el, question);
      if (t.messages[t.messages.indexOf(question) + 1]?.role === 'assistant') edit.el.nextElementSibling?.remove();
    }
    this.renderTitle();
    this.renderOffer();
    const el = document.createElement('div');
    el.className = 'chat-msg chat-msg--assistant';
    el.innerHTML = '<p class="chat-msg__pending">Searching the docs…</p>';
    // An edited question stays where the reader is; a new one is followed to the end.
    const follow = () => { if (!edit) this.scrollDown(); };
    if (edit) edit.el.after(el); else log.append(el);
    follow();
    let answer: Message;
    try {
      const { hits, byMeaning } = await this.engine.search(q);
      const e = this.engine;
      if (!hits.length) {
        answer = { role: 'assistant', kind: 'unknown', text: "No answer was found in the documentation. The question may use different terms, or the documentation may not cover the subject.", sources: [{ title: 'Documentation', section: '', url: '/docs/' }] };
      } else if (!e.model) {
        answer = { role: 'assistant', kind: 'passages', text: byMeaning ? 'The closest passages by meaning:' : e.state === 'idle' ? 'Passages that match your words (start the local assistant for answers by meaning):' : 'Passages that match your words:', sources: hits.map(h => e.source(h, true)) };
      } else {
        const sources = hits.map(h => e.source(h, false));
        let text = '';
        el.innerHTML = '<div class="chat-msg__text"><p class="chat-msg__pending">Writing…</p></div>';
        const out = $(el, '.chat-msg__text');
        try {
          await e.generate(q, hits, tok => { text += tok; out.innerHTML = formatAnswer(text, sources); follow(); });
        } catch (err) {
          if ((err as Error).message === 'unloaded') text += text ? '\n\n(Stopped: the model was unloaded.)' : '';
          else throw err;
        }
        answer = /^\s*I don['’]t know\b/i.test(text) || !text.trim()
          ? { role: 'assistant', kind: 'passages', text: "The passages found do not answer this question. The closest ones are:", sources: hits.map(h => e.source(h, true)) }
          : { role: 'assistant', kind: 'answer', text, sources, model: e.model?.name ?? '' };
      }
    } catch (err) {
      answer = { role: 'assistant', kind: 'unknown', text: `Something went wrong: ${(err as Error).message}.` };
    }
    const at = t.messages.indexOf(question) + 1;
    t.messages.splice(at, t.messages[at]?.role === 'assistant' ? 1 : 0, answer);
    t.updated = Date.now();
    this.fillAnswer(el, answer);
    this.setBusy(false);
    follow();
    try {
      await saveThread(t);
      this.threads = [t, ...this.threads.filter(x => x.id !== t.id)];
      if (this.current.id === t.id) this.renderThreads();
    } catch { /* storage unavailable (private mode): the conversation lives until the page closes */ }
  }
}

export function mountPage(host: HTMLElement) {
  host.removeAttribute('data-nojs');
  new ChatApp(host);
}
