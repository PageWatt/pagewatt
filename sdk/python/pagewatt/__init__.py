"""PageWatt for buyers: send batches of AI work to the PageWatt market from Python.

    import pagewatt
    key = pagewatt.Key.load("buyer-key.json")          # or pagewatt.Key.new().save(...)
    client = pagewatt.Client(key)
    order = client.batch(job, sitemap="https://example.com/sitemap.xml", usd_per_hour=0.10, budget_usd=5)
    for r in order.results(wait=True):
        print(r["ref"], r["output"])

Only public content: every input must come from a public https page (or be a public file URL).
"""
from .client import Client, Key, Order, PageWattError, preset_job
from .openai_batch import from_openai_batch, to_openai_batch

__all__ = ["Client", "Key", "Order", "PageWattError", "preset_job", "from_openai_batch", "to_openai_batch"]
__version__ = "0.1.0"
