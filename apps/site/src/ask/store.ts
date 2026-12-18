// "Ask the docs": conversations, kept in this browser only (IndexedDB "pagewatt-ask"). Never sent anywhere.

export interface Source { title: string; section: string; url: string; snippet?: string }
export interface Message {
  role: 'user' | 'assistant';
  text: string;
  /** assistant only: "answer" written by the model, "passages" (closest passages, no model), "unknown" (nothing found). */
  kind?: 'answer' | 'passages' | 'unknown';
  sources?: Source[];
  /** assistant only: the model that wrote it, e.g. "Qwen2.5 1.5B". */
  model?: string;
}
export interface Thread { id: string; title: string; created: number; updated: number; messages: Message[] }

const DB = 'pagewatt-ask';
const STORE = 'threads';

let db: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  return (db ??= new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error('IndexedDB unavailable'));
  }));
}
async function tx<T>(mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const d = await open();
  return new Promise((resolve, reject) => {
    const t = d.transaction(STORE, mode);
    const req = run(t.objectStore(STORE));
    t.oncomplete = () => resolve(req ? req.result : undefined);
    t.onerror = () => reject(t.error);
  });
}

/** Every conversation, most recently updated first. */
export async function listThreads(): Promise<Thread[]> {
  const all = (await tx<Thread[]>('readonly', s => s.getAll())) ?? [];
  return all.sort((a, b) => b.updated - a.updated);
}
export const saveThread = (t: Thread) => tx('readwrite', s => s.put(t)).then(() => {});
export const deleteThread = (id: string) => tx('readwrite', s => s.delete(id)).then(() => {});
export const deleteAllThreads = () => tx('readwrite', s => s.clear()).then(() => {});

export function newThread(): Thread {
  const now = Date.now();
  return { id: crypto.randomUUID(), title: 'New conversation', created: now, updated: now, messages: [] };
}

/** A title from the first question: its first ~60 characters, cut at a word. */
export function titleFrom(question: string): string {
  const q = question.trim().replace(/\s+/g, ' ');
  if (q.length <= 60) return q;
  const cut = q.slice(0, 60);
  return cut.slice(0, cut.lastIndexOf(' ') > 30 ? cut.lastIndexOf(' ') : 60) + '…';
}
