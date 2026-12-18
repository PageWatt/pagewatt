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

## LiteLLM

```python
import litellm, pagewatt.litellm            # pip install "pagewatt[litellm]"
pagewatt.litellm.register()                 # models: pagewatt/<preset>, e.g. pagewatt/embed, pagewatt/prompt-summary

r = litellm.embedding(model="pagewatt/embed", input=["text from a public page"],
                      ref="https://example.com/article",   # the public page the text comes from
                      budget_usd=1,                         # required: the most this call may spend
                      api_key="buyer-key.json")             # or PAGEWATT_KEY_FILE
```

Each call is one paid market order and returns when its results are in: minutes, not milliseconds (and a new
buyer's first orders wait for review). Good for batch and background pipelines, not interactive chat.
Options: `usd_per_hour` (default: last market price), `wait_seconds` (3600), `poll_seconds` (15), `job` (any job spec).

No required dependencies: signing falls back to a pure-Python Ed25519 (RFC 8032) when
`cryptography` is not installed. Tests: `python -m unittest discover -s sdk/python/tests -t sdk/python`.
Reference: https://pagewatt.com/docs/orders/
