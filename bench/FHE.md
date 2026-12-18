# Encrypted jobs (FHE): research and measurements

18 Dec 2026. Question: can a contributor's browser compute on data it cannot read, using real
homomorphic encryption (FHE), and for which models? Short answer: **yes, for linear models and
not much more.** It works today in Chrome, measured below. Compute is cheap; bandwidth and the
narrow model class are the limits.

## 1. Options looked at

| Library | Scheme | Runs in a browser? | License | Verdict |
|---|---|---|---|---|
| **node-seal 7.1.0** (Microsoft SEAL 4.7.3 compiled to WASM) | CKKS (approximate reals), BFV/BGV (integers) | Yes: keygen, encrypt, decrypt **and evaluation**. 1.4 MB wasm. Needs WASM SIMD + exception handling (exnref): Chrome/Edge 137+, Firefox 131+, Safari 18.4+; Node 24 needs `--experimental-wasm-exnref`. | MIT (SEAL: MIT) | **Chosen** |
| TFHE-rs (Zama) JS/WASM bindings | TFHE (exact, programmable bootstrapping: any function via lookup tables) | Client side only (keygen, encrypt, decrypt). Docs: WASM cannot build a normal server key, only a compressed one, and the WASM API "does not support FHE computations"; some parameter sets need keys larger than WASM's 2 GB memory. | BSD-3-Clause-Clear **plus Zama patents**: free only for "development, research, prototyping and experimentation"; commercial use needs Zama's paid patent license (hello@zama.org). | Rejected: can't evaluate in browsers, and a commercial hosted platform would need a patent license |
| Concrete ML (Zama) | TFHE | Python client/server; the server needs the Concrete runtime (native). Not a browser evaluator. | Same as TFHE-rs (BSD-3-Clause-Clear + patent license for commercial use) | Rejected for the same reasons; good reference for what is possible natively |
| OpenFHE (WASM builds exist) | CKKS, BFV, BGV, FHEW/TFHE | Possible via community Emscripten builds; no maintained npm package we would pin. | BSD-2-Clause | Fallback if SEAL is abandoned; nothing it adds for linear models |

Patent note on the chosen path: node-seal and SEAL ship under MIT with no patent clause or notice.
CKKS itself is published academic work; some later CKKS techniques are patented by third parties
(e.g. CryptoLab). We did not find any claim against SEAL's CKKS. **A freedom-to-operate check by a
lawyer before commercial launch is an open question**, the same legal gate as real-money mode.

## 2. What the prototype does

`packages/fhe` (runtime name `fhe`, task `linear-score`):

1. **Customer** (Node or browser): `generateKeys` makes a CKKS secret key (stays with the customer)
   and an evaluation key (Galois keys for log2(block) rotations). It packs items into ciphertexts
   (`slots / block` items per ciphertext, features padded to a power of two) with symmetric,
   seeded encryption (half the bytes).
2. **Contributor** (runner worker): loads node-seal lazily, **sha256-checked against the registry**,
   then for each ciphertext: multiply by the plaintext weights, rescale, rotate-and-sum inside
   each block, add the bias. A fixed sequence of SEAL calls; the job only supplies numbers.
3. **Customer** decrypts: slot `i*block` is item i's score `w·x + b`; sigmoid/argmax happen in clear,
   on the customer side.

Integrity: SEAL evaluation uses no randomness, so two honest contributors return **byte-identical**
result ciphertexts for the same input (tested). Duplicates are compared byte for byte by the
platform, no key needed. A cheater changing anything (e.g. the bias) is caught (tested). Known-answer
checks also work: the customer can slip in encrypted items whose score it knows; the contributor
cannot tell them apart.

## 3. Measurements

Laptop: Intel Core i7-1355U (13th gen), Windows 11. Node 24.13, Chrome 159. Dataset: UCI Breast
Cancer Wisconsin Diagnostic (569 rows, 30 features, CC BY 4.0), 400 train / 169 test, logistic
regression trained in clear by the customer. Reproduce: `pnpm --filter @pagewatt/fhe run bench`
(Node) and `pnpm bench` then open `/fhe.html` (browser).

| | n8192 (default) | n4096 |
|---|---|---|
| Security | 128-bit (HE standard, SEAL tc128 check); log Q = 160 ≤ 218 | 128-bit; log Q = 95 ≤ 109 |
| Items per ciphertext (30 features → block 32) | 128 | 64 |
| Evaluation key (once per contributor per job) | 1.78 MB | 0.59 MB |
| Input ciphertext / output ciphertext | 111 KB / 128 KB | 38 KB / 44 KB |
| Bytes per item (in + out) | ~1.9 KB | ~1.3 KB |
| Evaluation per ciphertext, Node | 18.7 ms (0.22 ms/item) | 5.9 ms (0.10 ms/item) |
| Evaluation per ciphertext, Chrome | 45.5 ms (0.54 ms/item) | 14.6 ms (0.26 ms/item) |
| Keygen / encrypt / decrypt per ciphertext (Node, customer) | 126 ms / 14 ms / 5 ms | 40 ms / 4 ms / 2 ms |
| Max score error vs plaintext | 2e-7 | 1e-2 |
| Accuracy, plaintext model | 97.63% | 97.63% |
| Accuracy, encrypted (169 test rows) | **97.63%** (169/169 decisions agree) | **97.63%** (169/169) |
| Runtime download (wasm + js, cached after first) | ~1.5 MB, loaded + verified in 0.9 s | same |

Embedding-sized items (384 dims, e.g. all-MiniLM-L6-v2, block 512, one linear head, n8192):
8 items per ciphertext, evaluation key 3.2 MB, 17 ms per ciphertext in Node (~2 ms/item),
**~30 KB of traffic per item**, max error 9e-7.

## 4. What this means

- **It works, honestly encrypted.** The contributor holds ciphertexts and a key that only rotates;
  it cannot read inputs or scores. 128-bit security parameters, standard library.
- **Only tiny models.** One multiplication depth: linear/logistic scoring, linear heads on
  embeddings, several heads = several jobs (or K ciphertexts). Trees, MLPs with real activations,
  and anything transformer-shaped are out: they need bootstrapping or deep polynomial circuits,
  thousands to millions of times slower, with keys of tens to hundreds of MB.
- **The customer still does the heavy part.** The embedding (or features) must be computed on the
  customer side, in clear, because that is the private step. So for embeddings the encrypted job
  only outsources the cheap head.
- **Bandwidth, not compute, is the cost.** 0.2–0.5 ms of CPU per item vs 1.3–30 KB per item and a
  0.6–3 MB key per contributor. Scoring in clear on the customer's own server would cost
  microseconds. The honest use is not saving compute: it is running a **confidential scoring
  service with no trusted server** (e.g. score many private records against a model while no
  machine except the customer's ever sees the data).
- **What is visible to the contributor:** the model (weights, bias, shape), parameter set, number
  of ciphertexts (so roughly how many items), timing. Hidden: inputs and scores. Encrypting the
  model too is possible in CKKS (ciphertext × ciphertext needs relinearization keys, more depth)
  but not built.
- **CKKS caveat:** decrypted CKKS results must not be shown to untrusted parties together with the
  ciphertexts (Li–Micciancio 2021 key-recovery attack on approximate FHE). Here only the customer
  decrypts; the docs tell customers not to publish raw decrypted slots.

## Sources

- node-seal README and LICENSE (MIT), SEAL 4.7.3: https://github.com/s0l0ist/node-seal, https://www.npmjs.com/package/node-seal
- TFHE-rs license and patent terms: https://github.com/zama-ai/tfhe-rs/blob/main/README.md, https://docs.rs/crate/tfhe/1.8.1, https://community.zama.ai/t/about-the-zama-open-source-licenses/223
- TFHE-rs JS/WASM limits: https://docs.zama.ai/tfhe-rs/0.9/guides/js_on_wasm_api, https://docs.rs/crate/tfhe/1.7.0/source/src/js_on_wasm_api/js_high_level_api/keys.rs, https://docs.zama.org/tfhe-rs/integration/js-on-wasm-api
- Concrete: https://github.com/zama-ai/concrete
- Homomorphic Encryption Standard (security tables): https://homomorphicencryption.org/standard/
- Li, Micciancio, "On the Security of Homomorphic Encryption on Approximate Numbers", EUROCRYPT 2021: https://eprint.iacr.org/2020/1533
- Dataset: Wolberg et al., Breast Cancer Wisconsin (Diagnostic), UCI ML Repository, CC BY 4.0: https://archive.ics.uci.edu/dataset/17
