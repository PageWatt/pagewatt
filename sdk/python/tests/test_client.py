"""Offline tests: keys, kid, signatures (RFC 8032 and the platform's own verifier), order building and slicing."""
import json
import os
import shutil
import subprocess
import tempfile
import unittest
from unittest import mock

import pagewatt
from pagewatt import _ed25519 as ed
from pagewatt import client as c

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
JOB = {"name": "t"}


class Keys(unittest.TestCase):
    def test_rfc8032_vector(self):
        sk = bytes.fromhex("4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb")
        self.assertEqual(ed._public(sk).hex(), "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c")
        self.assertEqual(ed._sign(sk, bytes([0x72])).hex(),
                         "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da"
                         "085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00")

    def test_jwk_round_trip_and_kid(self):
        k = pagewatt.Key.new()
        k2 = pagewatt.Key.from_jwk(k.private_jwk)
        # The key file the dashboard downloads wraps the JWK.
        self.assertEqual(pagewatt.Key.from_jwk({"kid": k.kid, "label": "key", "note": "", "privateJwk": {**k.private_jwk, "alg": "Ed25519", "ext": True, "key_ops": ["sign"]}}).kid, k.kid)
        self.assertEqual(k2.x, k.x)
        self.assertEqual(len(k.kid), 16)
        with self.assertRaises(ValueError):
            pagewatt.Key.from_jwk({**k.private_jwk, "x": pagewatt.Key.new().x})
        d = tempfile.mkdtemp()
        try:
            path = os.path.join(d, "key.json")
            k.save(path)
            self.assertEqual(pagewatt.Key.load(path).kid, k.kid)
            with self.assertRaises(FileExistsError):
                k.save(path)  # never overwrites a key
        finally:
            shutil.rmtree(d)

    @unittest.skipUnless(shutil.which("node") and os.path.isdir(os.path.join(ROOT, "node_modules")), "node or the repo packages not installed")
    def test_platform_verifies_python_signatures(self):
        k = pagewatt.Key.new()
        text = json.dumps({"v": 1, "note": "é ✓"}, ensure_ascii=False)
        sig = k.sign(text)
        script = ("import('./packages/spec/src/order.ts').then(async m => {"
                  "const [x, kid, text, sig] = process.argv.slice(1);"
                  "console.log(JSON.stringify([await m.verifyOrder({order: text, signature: sig}, x), await m.keyId(x)]));})")
        out = subprocess.run(["node", "--experimental-strip-types", "--no-warnings", "-e", script, k.x, k.kid, text, sig],
                             cwd=ROOT, capture_output=True, text=True, encoding="utf-8")
        self.assertEqual(json.loads(out.stdout.strip()), [True, k.kid], out.stderr)


class Orders(unittest.TestCase):
    def setUp(self):
        self.key = pagewatt.Key.new()
        self.client = pagewatt.Client(self.key, api="https://api.test")
        self.sent = []

        def fake(method, url, body=None, **kw):
            self.sent.append((method, url, body))
            return {"id": f"o{len(self.sent)}", "state": "review"}
        patcher = mock.patch.object(c, "_request", side_effect=fake)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_signed_order_with_a_source(self):
        o = self.client.order(JOB, sitemap="https://news.example.com/sitemap.xml", usd_per_hour=0.1, budget_usd=5)
        self.assertEqual(o.id, "o1")
        method, url, body = self.sent[0]
        self.assertEqual((method, url), ("POST", "https://api.test/v1/buy/orders"))
        order = json.loads(body["order"])
        self.assertEqual(order["kid"], self.key.kid)
        self.assertEqual(order["inputs"], [])
        self.assertEqual(order["from"], {"type": "sitemap", "url": "https://news.example.com/sitemap.xml"})
        self.assertEqual(order["bid"], {"budgetUsd": 5, "usdPerHour": 0.1})
        self.assertEqual(ed.sign(self.key._secret, body["order"].encode()), ed.from_b64url(body["signature"]))

    def test_needs_one_kind_of_input_and_a_price(self):
        with self.assertRaises(ValueError):
            self.client.order(JOB, usd_per_hour=0.1, budget_usd=1)
        with self.assertRaises(ValueError):
            self.client.order(JOB, sitemap="https://a.example/s.xml", urls=["https://a.example/x"], usd_per_hour=0.1, budget_usd=1)
        with self.assertRaises(ValueError):
            self.client.order(JOB, urls=["https://a.example/x"], budget_usd=1)

    def test_batch_slices_and_splits_the_budget(self):
        inputs = [{"ref": f"https://a.example/{i}", "input": f"text {i}"} for i in range(250)]
        orders = self.client.batch(JOB, inputs, chunk=100, usd_per_hour=0.1, budget_usd=10)
        self.assertEqual(len(orders), 3)
        sizes = [len(json.loads(b["order"])["inputs"]) for _, _, b in self.sent]
        budgets = [json.loads(b["order"])["bid"]["budgetUsd"] for _, _, b in self.sent]
        self.assertEqual(sizes, [100, 100, 50])
        self.assertEqual(budgets, [4.0, 4.0, 2.0])

    def test_results_pages_until_finished(self):
        pages = iter([
            {"results": [{"seq": i} for i in range(1000)], "next": 999, "finished": False},
            {"results": [{"seq": 1000}], "next": 1000, "finished": True}])
        with mock.patch.object(c, "_request", side_effect=lambda *a, **k: next(pages)):
            got = list(pagewatt.Order(self.client, "o").results(wait=True, poll=0))
        self.assertEqual(len(got), 1001)


if __name__ == "__main__":
    unittest.main()


class OpenAIBatch(unittest.TestCase):
    LINES = [
        {"custom_id": "https://news.example.com/a", "url": "/v1/embeddings", "body": {"input": ["one", "two"]}},
        {"custom_id": "q 1", "url": "/v1/chat/completions",
         "body": {"messages": [{"role": "user", "content": "Summarize."}], "metadata": {"pagewatt_ref": "https://news.example.com/b"}}}]

    def test_round_trip(self):
        jsonl = "\n".join(json.dumps(l) for l in self.LINES)
        inputs = pagewatt.from_openai_batch(jsonl)
        self.assertEqual([i["input"] for i in inputs], ["one", "two", "Summarize."])
        results = [{"seq": n, "ref": x["ref"], "verified": True, "output": [[n, 0.5]] if n < 2 else "A summary."} for n, x in enumerate(inputs)]
        out = [json.loads(l) for l in pagewatt.to_openai_batch(jsonl, results).splitlines()]
        self.assertEqual([d["embedding"] for d in out[0]["response"]["body"]["data"]], [[0, 0.5], [1, 0.5]])
        self.assertEqual(out[1]["response"]["body"]["choices"][0]["message"]["content"], "A summary.")
        self.assertEqual(json.loads(pagewatt.to_openai_batch(jsonl, results[:1]).splitlines()[0])["error"]["code"], "not_finished")

    def test_needs_a_public_page(self):
        with self.assertRaises(ValueError):
            pagewatt.from_openai_batch([{"custom_id": "x", "url": "/v1/embeddings", "body": {"input": "a"}}])
