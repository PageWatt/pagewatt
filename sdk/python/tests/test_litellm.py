"""LiteLLM provider against a fake platform (skipped when LiteLLM is not installed)."""
import json
import unittest
from unittest import mock

try:
    import litellm
    import pagewatt.litellm as pwl
except ImportError:
    litellm = None

import pagewatt
from pagewatt import client as c

PRESETS = {"presets": [{"id": "embed", "job": {"name": "embed"}}, {"id": "prompt-summary", "job": {"name": "sum"}}]}


@unittest.skipIf(litellm is None, "LiteLLM not installed")
class LiteLLMProvider(unittest.TestCase):
    def setUp(self):
        self.key = pagewatt.Key.new()
        self.orders = []
        self.outputs = {}

        def fake(method, url, body=None, **kw):
            if url.endswith("/v1/buy/presets"):
                return PRESETS
            if url.endswith("/v1/buy/quote"):
                return {"lastUsdPerHour": 0.1}
            if url.endswith("/v1/buy/orders"):
                self.orders.append(json.loads(body["order"]))
                return {"id": "o1", "state": "live"}
            if "/results" in url:
                return {"results": [{"seq": i, "ref": "r", "output": o, "verified": True} for i, o in enumerate(self.outputs)], "next": 0, "finished": True}
            return {"state": "live"}
        p = mock.patch.object(c, "_request", side_effect=fake)
        p.start()
        self.addCleanup(p.stop)
        p2 = mock.patch.object(pwl, "_request", side_effect=fake)
        p2.start()
        self.addCleanup(p2.stop)
        p3 = mock.patch.object(pwl, "_key", return_value=self.key)
        p3.start()
        self.addCleanup(p3.stop)
        pwl.register()

    def test_embedding(self):
        self.outputs = [[[0.1, 0.2]], [[0.3, 0.4]]]
        r = litellm.embedding(model="pagewatt/embed", input=["a", "b"], ref="https://news.example.com/a", budget_usd=1, api_key="k")
        self.assertEqual([d["embedding"] for d in r.data], [[0.1, 0.2], [0.3, 0.4]])
        o = self.orders[0]
        self.assertEqual(o["bid"], {"budgetUsd": 1, "usdPerHour": 0.1})
        self.assertEqual([i["input"] for i in o["inputs"]], ["a", "b"])
        self.assertTrue(all(i["url"] == "https://news.example.com/a" for i in o["inputs"]))

    def test_completion(self):
        self.outputs = ["A short summary."]
        r = litellm.completion(model="pagewatt/prompt-summary", messages=[{"role": "user", "content": "Long text."}],
                               ref="https://news.example.com/a", budget_usd=0.5, usd_per_hour=0.2, api_key="k")
        self.assertEqual(r.choices[0].message.content, "A short summary.")
        self.assertEqual(self.orders[0]["bid"]["usdPerHour"], 0.2)

    def test_refuses_without_budget_or_page(self):
        with self.assertRaises(Exception) as e:
            litellm.embedding(model="pagewatt/embed", input=["a"], ref="https://news.example.com/a", api_key="k")
        self.assertIn("budget_usd", str(e.exception))
        with self.assertRaises(Exception) as e:
            litellm.embedding(model="pagewatt/embed", input=["a"], budget_usd=1, api_key="k")
        self.assertIn("ref", str(e.exception))
        self.assertEqual(self.orders, [])


if __name__ == "__main__":
    unittest.main()
