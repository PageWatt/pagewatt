// What this browser can do. Nothing here identifies the visitor: no fingerprint leaves the page
// except the coarse profile below (backends, memory class, 16-bit GPU math), sent with lease requests.

import type { Backend, DeviceProfile } from '@pagewatt/spec';

export interface Device extends DeviceProfile {
  backends: Backend[];
  mobile: boolean;
  /** Short description for the meter, e.g. "GPU" or "CPU". */
  label: string;
}

export async function detectDevice(): Promise<Device> {
  const nav = navigator as Navigator & { deviceMemory?: number; userAgentData?: { mobile?: boolean }; gpu?: any };
  const mobile = nav.userAgentData?.mobile ?? /Android|iPhone|iPad|iPod|Mobi/i.test(navigator.userAgent);
  const memoryGB = typeof nav.deviceMemory === 'number' ? nav.deviceMemory : null;
  let webgpu = false, shaderF16 = false;
  try {
    const adapter = await nav.gpu?.requestAdapter?.({ powerPreference: 'high-performance' });
    // A "fallback" adapter is a software GPU: slow, and runs on the CPU anyway.
    if (adapter && !adapter.info?.isFallbackAdapter && !adapter.isFallbackAdapter) {
      webgpu = true;
      shaderF16 = adapter.features?.has?.('shader-f16') ?? false;
    }
  } catch { /* no WebGPU */ }
  // WebAssembly exception handling (exnref, a 28-byte module with try_table): needed by the FHE runtime (encrypted jobs).
  let fhe = false;
  try { fhe = WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 10, 8, 1, 6, 0, 31, 64, 0, 11, 11])); } catch { /* old browser */ }
  const backends: Backend[] = webgpu ? ['webgpu', 'wasm'] : typeof WebAssembly === 'object' ? ['wasm'] : [];
  return { backends, mobile, memoryGB, shaderF16, fhe, label: webgpu ? 'GPU' : 'CPU' };
}
