// Text generation with the large-model runtimes (SPEC.md §5.1): wllama (GGUF, llama.cpp, CPU or GPU) and
// WebLLM (MLC, GPU). Both expose an OpenAI-style chat API; this file turns them into a Generator, the same
// interface the transformers.js path uses, so preset "generate" and plain text-generation jobs run the same way.
// The modules are passed in by the sandboxed worker (verified copies); nothing here fetches anything.

import { WEBLLM_LIBS, type Backend, type JobSpec } from '@pagewatt/spec';
import type { ChatMessage, Generator } from './generate.ts';

/** The subset of OpenAI-style chat completions both runtimes return. */
interface ChatResult {
  choices: Array<{ message?: { content?: string | null } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
}

interface ChatRequest {
  messages: ChatMessage[];
  max_tokens: number;
  temperature: number;
  seed?: number;
}

export interface WllamaLike {
  loadModel(files: Blob[], params?: Record<string, unknown>): Promise<void>;
  createChatCompletion(req: ChatRequest): Promise<ChatResult>;
  exit(): Promise<void>;
}
export interface WllamaModule {
  Wllama: new (paths: Record<string, string>, config?: Record<string, unknown>) => WllamaLike;
}

export interface MlcEngineLike {
  chat: { completions: { create(req: ChatRequest & { stream?: false }): Promise<ChatResult> } };
  unload(): Promise<void>;
}
export interface WebLlmModule {
  CreateMLCEngine(modelId: string, config: Record<string, unknown>): Promise<MlcEngineLike>;
}

const toGeneration = (r: ChatResult) => ({
  text: r.choices[0]?.message?.content ?? '',
  promptTokens: r.usage?.prompt_tokens ?? 0,
  outputTokens: r.usage?.completion_tokens ?? 0
});

/**
 * wllama: the GGUF parts arrive as verified Blobs, the wasm as a verified blob: URL.
 * GPU backend offloads every layer to WebGPU; CPU backend keeps them all on the CPU.
 */
export async function loadWllamaGenerator(mod: WllamaModule, wasmUrl: string, job: JobSpec, backend: Backend, parts: Blob[]): Promise<Generator> {
  const w = new mod.Wllama({ 'wllama.wasm': wasmUrl, default: wasmUrl }, { suppressNativeLog: true });
  await w.loadModel(parts, { n_gpu_layers: backend === 'webgpu' ? 999 : 0, n_ctx: 4096, seed: 0 });
  return {
    model: job.model, backend,
    dispose: () => w.exit(),
    // temperature 0 = greedy: same input, same backend, same output.
    generate: async (messages, maxNewTokens) => toGeneration(await w.createChatCompletion({ messages, max_tokens: maxNewTokens, temperature: 0, seed: 0 }))
  };
}

/** WebLLM: the model must have a reviewed library; its files are served by the worker's fetch handler. */
export async function loadWebLlmGenerator(mod: WebLlmModule, job: JobSpec, onProgress?: (fraction: number) => void): Promise<Generator> {
  const lib = WEBLLM_LIBS[job.model.id];
  if (!lib) throw new Error(`${job.model.id} has no reviewed MLC model library.`);
  const modelId = job.model.id.split('/')[1]!;
  const engine = await mod.CreateMLCEngine(modelId, {
    appConfig: {
      // IndexedDB: WebLLM then downloads through fetch(), which the sandbox answers (the Cache API's add() would not).
      cacheBackend: 'indexeddb',
      model_list: [{ model: `https://huggingface.co/${job.model.id}`, model_id: modelId, model_lib: lib.url, vram_required_MB: lib.vramMB }]
    },
    initProgressCallback: (p: { progress?: number }) => onProgress?.(p.progress ?? 0)
  });
  return {
    model: job.model, backend: 'webgpu',
    dispose: () => engine.unload(),
    generate: async (messages, maxNewTokens) => toGeneration(await engine.chat.completions.create({ messages, max_tokens: maxNewTokens, temperature: 0, seed: 0 }))
  };
}
