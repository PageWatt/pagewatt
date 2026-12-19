# pagewatt (JavaScript)

Client library for buying batch AI processing (embeddings, transcription, alt text, text generation) on the
[PageWatt](https://pagewatt.com) market. It has no dependencies and runs in Node 20 or later, Deno, Bun and browsers.
Only public content is accepted: each input refers to a public https page.

```js
import { Client, Key, presetJob } from 'pagewatt';

const key = await Key.create();                 // keep key.privateJwk secret (Key.fromJwk loads it, or a key file from the dashboard)
console.log(JSON.stringify(key.publicJwk));     // register it: dashboard → Buy compute → keys

const client = new Client(key);
const job = await presetJob('embed');
console.log(await client.quote(job, { sitemap: 'https://example.com/sitemap.xml', usdPerHour: 0.10 }));

const [order] = await client.batch(job, { sitemap: 'https://example.com/sitemap.xml', usdPerHour: 0.10, budgetUsd: 5 });
for await (const r of order.results({ wait: true })) console.log(r.ref, r.output);
```

Sources: `sitemap`, `urls`, or `listUrl` (one URL per line, or JSON Lines with `listFormat: 'jsonl'`), or inline
`inputs: [{ref, input}]`, sliced into orders of `chunk` inputs.

**OpenAI batch files.** `fromOpenAIBatch(jsonl)` turns `/v1/embeddings` and `/v1/chat/completions` batch lines into
inputs; `toOpenAIBatch(jsonl, results)` writes the batch output file back. Each line needs a public page: `custom_id`
when it is an https URL, else `body.metadata.pagewatt_ref`. The model comes from the PageWatt job, not `body.model`.

Reference: https://pagewatt.com/docs/orders/
