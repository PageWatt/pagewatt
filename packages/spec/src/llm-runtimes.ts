// Runtimes for large language models in GGUF (llama.cpp) and MLC (WebLLM) formats (SPEC.md §5.1).
//
// Both are programs, so both went through review (CLAUDE.md principle 3) before entering the registry:
// the exact files are pinned by sha256 and the review notes below say what the code does and what it
// may reach. Models stay data: any GGUF file, or any MLC repo whose compiled model library is on the
// reviewed list below, runs without review once its files are pinned.

import type { RuntimeInfo } from './index.ts';

/**
 * wllama 4.1.0: llama.cpp compiled to WebAssembly, with a WebGPU backend. Runs GGUF files.
 *
 * Review (18 Dec 2026, esm/index.js 195 KB + esm/wasm/wllama.wasm 10 MB, from npm via jsDelivr):
 * - The module is self-contained (no imports). It starts its own Worker (code embedded in the module,
 *   started from a blob: URL) that runs llama.cpp; with cross-origin isolation it also starts pthread and
 *   "RPC" workers for multi-threading and for models over 4 GB. Those workers only receive file bytes
 *   by postMessage.
 * - Network: the library can download models itself (loadModelFromUrl/HF) and keeps an OPFS cache. We do
 *   not use either: the PageWatt worker downloads each pinned GGUF file, checks its sha256, and hands the
 *   verified Blob to loadModel(). The wasm is given as a verified blob: URL, so nothing is fetched by wllama.
 *   The sandbox's fetch lock stays in place around it.
 * - No eval of model content: GGUF is tensor data plus metadata (incl. a Jinja chat template, which
 *   llama.cpp interprets with its own minimal template engine, not JavaScript).
 * - Decoding: temperature 0 → greedy, deterministic on one backend (duplicate checks compare per backend).
 */
export const WLLAMA: RuntimeInfo = {
  kind: 'wllama',
  format: 'gguf',
  backends: ['webgpu', 'wasm'],
  version: '4.1.0',
  url: 'https://cdn.jsdelivr.net/npm/@wllama/wllama@4.1.0/esm/index.js',
  files: {
    module: 'index.js',
    wasm: 'wasm/wllama.wasm',
    sha256: {
      'index.js': '39fe66c525981b00933f01f2d974cca051fd408cac27cf00720f8daf0421ac39',
      'wasm/wllama.wasm': '4479bbad00e1d88b434c846313ceac3e47b4fb96107e691546e78ea3d99f62f5'
    }
  },
  tasks: { 'text-generation': { input: 'text', output: 'text' } }
};

/**
 * WebLLM 0.2.89 (MLC): runs MLC-compiled models on WebGPU. Each model architecture + quantization needs a
 * compiled "model library" (a WebAssembly file with WebGPU kernels). Those libraries are programs, so only
 * the reviewed list in WEBLLM_LIBS can run, pinned by commit and sha256; the weights are data.
 *
 * Review (18 Dec 2026, lib/index.js 6.8 MB, from npm via jsDelivr):
 * - Self-contained ES module (bundles the TVM runtime and the tokenizer; no imports, no extra worker).
 * - Network: it fetches the model's files from `<model>/resolve/main/…` and the model library URL, through
 *   fetch() into an IndexedDB cache (we set cacheBackend "indexeddb": the Cache API's add() would bypass
 *   the sandbox's fetch lock). The PageWatt worker answers those fetches itself: a file is served only if
 *   it is pinned in the job (redirected to the pinned revision, sha256 checked) or is the reviewed library
 *   of that model. Anything else gets a 404.
 * - Decoding: temperature 0 → greedy. WebGPU only.
 */
export const WEBLLM: RuntimeInfo = {
  kind: 'webllm',
  format: 'mlc',
  backends: ['webgpu'],
  version: '0.2.89',
  url: 'https://cdn.jsdelivr.net/npm/@mlc-ai/web-llm@0.2.89/lib/index.js',
  files: {
    module: 'index.js',
    sha256: { 'index.js': '2655840c7eb90cd8b310a3e3394a91fae30d20012fd8274e9291d688e88325b5' }
  },
  tasks: { 'text-generation': { input: 'text', output: 'text' } }
};

/** Reviewed MLC model libraries, by Hugging Face repo of the weights (WebLLM 0.2.89 prebuilt list). */
export interface WebLlmLib {
  /** The compiled model library, pinned to a commit of mlc-ai/binary-mlc-llm-libs. */
  url: string;
  sha256: string;
  /** WebLLM's own estimate of GPU memory needed, in MB. */
  vramMB: number;
}

const LIBS = 'https://raw.githubusercontent.com/mlc-ai/binary-mlc-llm-libs/b8abdcc3cf23f1ad9ad72c865377d246961ffdc4/web-llm-models/v0_2_87/base/';
const lib = (file: string, sha256: string, vramMB: number): WebLlmLib => ({ url: LIBS + file, sha256, vramMB });

export const WEBLLM_LIBS: Record<string, WebLlmLib> = {
  'mlc-ai/SmolLM2-360M-Instruct-q4f16_1-MLC': lib('SmolLM2-360M-Instruct-q4f16_1_cs1k-webgpu.wasm', 'bdb36e6719d7c22b086360456651233afe35c494407ccf1b52450a6ad07b6d45', 376),
  'mlc-ai/Qwen2.5-0.5B-Instruct-q4f16_1-MLC': lib('Qwen2-0.5B-Instruct-q4f16_1_cs1k-webgpu.wasm', '2a203aa9280044fd4b6d279c2c8bf3ef11e9e450435b973ef494e5d461e4f2dd', 945),
  'mlc-ai/Llama-3.2-1B-Instruct-q4f16_1-MLC': lib('Llama-3.2-1B-Instruct-q4f16_1_cs1k-webgpu.wasm', '8dbd7e81d39291f2666176b846f36d924a603e9480bac739ee5fc0d22f74b1fd', 879),
  'mlc-ai/Qwen2.5-1.5B-Instruct-q4f16_1-MLC': lib('Qwen2-1.5B-Instruct-q4f16_1_cs1k-webgpu.wasm', '155ef7359c859f7d646f4c5adc548d779475da3e3196701c7a9d4b82827559a8', 1630),
  'mlc-ai/gemma-2-2b-it-q4f16_1-MLC': lib('gemma-2-2b-it-q4f16_1_cs1k-webgpu.wasm', '7e97bd3ae603ccf45791bd75e9d1fd40a3696ebdf87f75556eee62507279b8f1', 1895),
  'mlc-ai/Phi-3.5-mini-instruct-q4f16_1-MLC': lib('Phi-3.5-mini-instruct-q4f16_1_cs1k-webgpu.wasm', '5f0833c6d162428b671a59ce46386a5d84c724af8ee49651e9af31a3a8d464fd', 3672),
  'mlc-ai/Mistral-7B-Instruct-v0.3-q4f16_1-MLC': lib('Mistral-7B-Instruct-v0.3-q4f16_1_cs1k-webgpu.wasm', '18c5601069448dc0b81ad19ae8deb07de294a5c40d708f86b896f003e5e6c1a9', 4573),
  'mlc-ai/Qwen2.5-7B-Instruct-q4f16_1-MLC': lib('Qwen2-7B-Instruct-q4f16_1_cs1k-webgpu.wasm', 'ef1e03de04aa7bd0486ee9b5391d9021b0f230d7a6c4ef96a6cd822eebecdd28', 5107),
  'mlc-ai/Llama-3.1-8B-Instruct-q4f16_1-MLC': lib('Llama-3_1-8B-Instruct-q4f16_1_cs1k-webgpu.wasm', 'df6ffc0f7c303d49b2a426457f18f823632b9fe2d014c764ca6f7e9a46b5bf2e', 5001)
};

/** GGUF quantization names (dtype of a wllama job), e.g. Q4_K_M, Q8_0, IQ4_XS, F16. */
export const GGUF_QUANT = /^(I?Q\d(_[A-Z0-9]+)*|F16|BF16|F32)$/;
/** MLC quantization names (dtype of a webllm job), e.g. q4f16_1, q4f32_1, q0f16. */
export const MLC_QUANT = /^q\d+f\d+(_\d+)?$/;

/**
 * transformers.js decoder LLMs in q4f16 (4-bit weights, 16-bit activations) are refused. Measured 18 Dec 2026
 * on an Intel Iris Xe laptop (Chrome, shader-f16): onnx-community/Qwen2.5-0.5B-Instruct model_q4f16.onnx gave
 * repetition loops and nonsense on WebGPU for every prompt tried, with or without a repetition penalty, while
 * model_q4.onnx (same weights, 32-bit activations) gave correct text, identical on WebGPU and CPU. The fault is
 * in the numerics of that build on that GPU, not in the prompt, and nothing in the output marks it as broken,
 * so it cannot be caught by the result checks. Use the MLC build on WebLLM (correct and about 4× faster), q4,
 * or a GGUF build on wllama. Encoder-decoder models (Florence-2, Whisper) are not concerned by this rule.
 */
export const Q4F16_LLM_PROBLEM = 'q4f16 gives broken text for decoder LLMs on transformers.js on some GPUs (measured 18 Dec 2026): use the MLC build on webllm@0.2, dtype q4, or a GGUF build';
