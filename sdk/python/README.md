# pagewatt (Python)

Send batches of AI work (embeddings, transcription, alt text, AI-written fields…) to the
[PageWatt](https://pagewatt.com) market, and get the results back. The work runs on the GPUs of
website visitors who chose to lend them. Only public content: every input comes from a public https page.

```sh
pip install pagewatt                # add [fast] to sign with the `cryptography` package
```

```python
import json, pagewatt

key = pagewatt.Key.new().save("buyer-key.json")   # keep this file secret
print(json.dumps(key.public_jwk))                   # register it: dashboard → Buy compute → keys

client = pagewatt.Client(key)
job = pagewatt.preset_job("embed")                  # or any job spec (see the job-spec docs)

# Before buying: price, idle capacity at that price, estimated cost and time.
print(client.quote(job, sitemap="https://example.com/sitemap.xml", usd_per_hour=0.10))

# Inputs from a source the platform reads (sitemap, urls, or list_url: one URL per line or JSON Lines)…
order = client.batch(job, sitemap="https://example.com/sitemap.xml", usd_per_hour=0.10, budget_usd=5)
# …or inline: [{"ref": public page URL, "input": text}], sliced into orders of `chunk` inputs.

for r in order.results(wait=True):                  # {seq, ref, output, verified}, in input order
    print(r["ref"], r["output"])
order.download("results.jsonl")
```

`order.status()` gives the state (review, live, rejected, cancelled, killed), spend and the hourly
signed receipts. A new buyer's first orders wait for a person's review, and you need a saved payment
method (Stripe test mode during the build).

No required dependencies: signing falls back to a pure-Python Ed25519 (RFC 8032) when
`cryptography` is not installed. Tests: `python -m unittest discover -s sdk/python/tests -t sdk/python`.
Reference: https://pagewatt.com/docs/orders/
