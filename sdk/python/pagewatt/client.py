"""Buyer client: keys, signed orders, quotes and results. Standard library only (plus optional `cryptography`)."""
from __future__ import annotations

import hashlib
import json
import os
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from typing import Any, Iterable, Iterator, Optional

from . import _ed25519 as ed

API = "https://api.pagewatt.com"
USER_AGENT = "pagewatt-python/0.2.2"
# Most inputs one order lists inline; bigger batches are split into several orders (or use a source).
MAX_ORDER_INPUTS = 20_000


class PageWattError(Exception):
    """An error answer from the platform: `status` is the HTTP status, `errors` the reasons given."""

    def __init__(self, status: int, message: str, errors: Optional[list] = None):
        super().__init__(f"HTTP {status}: {message}")
        self.status, self.errors = status, errors or []


class Key:
    """A buyer's Ed25519 key. Keep the private file secret; register `public_jwk` in the dashboard (Buy compute)."""

    def __init__(self, secret: bytes):
        if len(secret) != 32:
            raise ValueError("an Ed25519 secret is 32 bytes")
        self._secret = secret
        self.x = ed.b64url(ed.public_key(secret))

    @classmethod
    def new(cls) -> "Key":
        return cls(ed.new_secret())

    @classmethod
    def from_jwk(cls, jwk: dict) -> "Key":
        """Takes a private JWK, or the content of the key file that the dashboard downloads ({kid, label, privateJwk})."""
        if isinstance(jwk.get("privateJwk"), dict):
            jwk = jwk["privateJwk"]
        if jwk.get("kty") != "OKP" or jwk.get("crv") != "Ed25519" or "d" not in jwk:
            raise ValueError("expected a private Ed25519 JWK ({kty: OKP, crv: Ed25519, d, x})")
        key = cls(ed.from_b64url(jwk["d"]))
        if jwk.get("x") and jwk["x"] != key.x:
            raise ValueError("the JWK's x does not match its d")
        return key

    @classmethod
    def load(cls, path: str) -> "Key":
        with open(path, encoding="utf-8") as f:
            return cls.from_jwk(json.load(f))

    def save(self, path: str) -> "Key":
        """Writes the private JWK (readable by its owner only where the system allows it)."""
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(self.private_jwk, f)
        return self

    @property
    def private_jwk(self) -> dict:
        return {"kty": "OKP", "crv": "Ed25519", "d": ed.b64url(self._secret), "x": self.x}

    @property
    def public_jwk(self) -> dict:
        return {"kty": "OKP", "crv": "Ed25519", "x": self.x}

    @property
    def kid(self) -> str:
        """The key's id, as the platform computes it: the first 16 characters of SHA-256(x), base64url."""
        return ed.b64url(hashlib.sha256(self.x.encode("ascii")).digest())[:16]

    def sign(self, order_text: str) -> str:
        return ed.b64url(ed.sign(self._secret, order_text.encode("utf-8")))


def preset_job(preset: str, api: str = API) -> dict:
    """A tested job spec from the market's presets (embed, transcribe, …): GET /v1/buy/presets."""
    data = _request("GET", api + "/v1/buy/presets")
    for p in data["presets"]:
        if p["id"] == preset:
            return p["job"]
    raise ValueError(f"no preset {preset!r}; there are: {', '.join(p['id'] for p in data['presets'])}")


def _request(method: str, url: str, body: Any = None, raw: bool = False, timeout: float = 60):
    data = None if body is None else json.dumps(body).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method, headers={
        "user-agent": USER_AGENT, "accept": "application/json", **({"content-type": "application/json"} if data else {})})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            payload = r.read()
            return payload if raw else json.loads(payload or b"null")
    except urllib.error.HTTPError as e:
        text = e.read().decode("utf-8", "replace")
        try:
            j = json.loads(text)
        except ValueError:
            j = {}
        errors = j.get("errors") if isinstance(j, dict) else None
        message = (j.get("error") if isinstance(j, dict) else None) or ("; ".join(errors) if errors else text[:300])
        raise PageWattError(e.code, message, errors) from None


def _source(sitemap: Optional[str], urls: Optional[list], list_url: Optional[str], list_format: Optional[str]) -> Optional[dict]:
    given = [x is not None for x in (sitemap, urls, list_url)]
    if sum(given) > 1:
        raise ValueError("give one source: sitemap, urls or list_url")
    if sitemap is not None:
        return {"type": "sitemap", "url": sitemap}
    if urls is not None:
        return {"type": "urls", "urls": list(urls)}
    if list_url is not None:
        return {"type": "list", "url": list_url, **({"format": list_format} if list_format else {})}
    return None


class Client:
    """Talks to the PageWatt platform as one buyer (the organization whose key this is)."""

    def __init__(self, key: Key, api: str = API):
        self.key, self.api = key, api.rstrip("/")

    # ---- Before buying ----
    def quote(self, job: dict, inputs: Optional[Iterable] = None, *, sitemap: Optional[str] = None, urls: Optional[list] = None,
              list_url: Optional[str] = None, list_format: Optional[str] = None, usd_per_hour: Optional[float] = None) -> dict:
        """The work, the market price, the capacity on sale at that price, and the estimated cost and time."""
        body: dict = {"job": job}
        src = _source(sitemap, urls, list_url, list_format)
        if src:
            body["from"] = src
        if inputs is not None:
            body["inputs"] = [{"input": x["input"] if isinstance(x, dict) else str(x)} for x in inputs]
        if usd_per_hour is not None:
            body["usdPerHour"] = usd_per_hour
        return _request("POST", self.api + "/v1/buy/quote", body)

    # ---- Buying ----
    def order(self, job: dict, *, inputs: Optional[list] = None, sitemap: Optional[str] = None, urls: Optional[list] = None,
              list_url: Optional[str] = None, list_format: Optional[str] = None, budget_usd: float,
              usd_per_hour: Optional[float] = None, usd_per_unit: Optional[float] = None, deadline: Optional[str] = None) -> "Order":
        """Signs and sends one order. Inputs are [{ref, input}] (ref: the public https page the input comes from),
        or the platform reads them from one source: sitemap, urls or list_url (one URL per line, or JSON Lines)."""
        src = _source(sitemap, urls, list_url, list_format)
        if (src is None) == (inputs is None):
            raise ValueError("give inputs, or one source (sitemap, urls or list_url)")
        if usd_per_hour is None and usd_per_unit is None:
            raise ValueError("give a price: usd_per_hour (per reference hour) or usd_per_unit (per market unit)")
        bid: dict = {"budgetUsd": budget_usd}
        if usd_per_hour is not None:
            bid["usdPerHour"] = usd_per_hour
        if usd_per_unit is not None:
            bid["usdPerUnit"] = usd_per_unit
        if deadline:
            bid["deadline"] = deadline
        order = {"v": 1, "kid": self.key.kid, "created": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
                 "job": job, "inputs": inputs or [], **({"from": src} if src else {}), "bid": bid}
        text = json.dumps(order, separators=(",", ":"), ensure_ascii=False)
        out = _request("POST", self.api + "/v1/buy/orders", {"order": text, "signature": self.key.sign(text)})
        return Order(self, out["id"], out)

    def batch(self, job: dict, inputs: Optional[Iterable] = None, *, budget_usd: float, chunk: int = 5000, **kw) -> "Order | list[Order]":
        """Like `order`, but slices a big inline batch into orders of `chunk` inputs, splitting the budget by size.
        Returns one Order for a source or a single slice, else a list."""
        if inputs is None:
            return self.order(job, budget_usd=budget_usd, **kw)
        items = list(inputs)
        if not items:
            raise ValueError("inputs is empty")
        chunk = max(1, min(chunk, MAX_ORDER_INPUTS))
        slices = [items[i:i + chunk] for i in range(0, len(items), chunk)]
        orders = [self.order(job, inputs=s, budget_usd=round(budget_usd * len(s) / len(items), 6), **kw) for s in slices]
        return orders[0] if len(orders) == 1 else orders

    def get(self, order_id: str) -> "Order":
        return Order(self, order_id)


class Order:
    """One sent order. Its id is a capability: anyone holding it can read the order and its results."""

    def __init__(self, client: Client, order_id: str, created: Optional[dict] = None):
        self.client, self.id, self.created = client, order_id, created or {}

    def __repr__(self) -> str:
        return f"Order({self.id!r})"

    def status(self) -> dict:
        """State (review, live, rejected, cancelled, killed), spend, progress and hourly signed receipts."""
        return _request("GET", f"{self.client.api}/v1/buy/orders/{self.id}")

    def results(self, wait: bool = False, poll: float = 30.0, after: int = -1) -> Iterator[dict]:
        """Results in input order: {seq, ref, output, verified}. With wait=True, keeps polling until the work ends."""
        while True:
            page = _request("GET", f"{self.client.api}/v1/buy/orders/{self.id}/results?after={after}&limit=1000")
            for r in page["results"]:
                yield r
            after = page["next"]
            if len(page["results"]) == 1000:
                continue
            if not wait or page["finished"]:
                return
            time.sleep(poll)

    def wait(self, poll: float = 30.0, timeout: Optional[float] = None) -> dict:
        """Blocks until the order's work has ended (done, cancelled or failed), and returns its status."""
        start = time.monotonic()
        while True:
            s = self.status()
            job = (s.get("job") or {}).get("status") or {}
            if s.get("state") in ("rejected", "cancelled", "killed") or job.get("state") in ("done", "cancelled", "failed"):
                return s
            if timeout is not None and time.monotonic() - start > timeout:
                raise TimeoutError(f"order {self.id} still {s.get('state')} after {timeout} s")
            time.sleep(poll)

    def download(self, path: str) -> str:
        """Writes every finished result to `path` as JSON Lines. Returns the path."""
        data = _request("GET", f"{self.client.api}/v1/buy/orders/{self.id}/results?format=jsonl", raw=True, timeout=300)
        with open(path, "wb") as f:
            f.write(data)
        return path
