"""LiteLLM provider: `pagewatt/<preset>` models run as PageWatt market orders.

    import litellm, pagewatt.litellm
    pagewatt.litellm.register()                      # adds the "pagewatt" provider to LiteLLM
    r = litellm.embedding(model="pagewatt/embed", input=["text from a public page"],
                          ref="https://example.com/article", budget_usd=1, api_key="buyer-key.json")

Models are the market's presets (`embed`, `prompt-summary`, `prompt-tags`…; see GET /v1/buy/presets) or any job
spec passed as `job=`. Every call is a paid order, so it needs:
- `budget_usd`: the most the call may spend (no default: nothing is spent without a figure you chose);
- `ref`: the public https page the text comes from (one for all inputs, or one per input);
- the buyer key: `api_key` (path to the private JWK file) or the PAGEWATT_KEY_FILE environment variable.
Optional: `usd_per_hour` (default: the last market price), `wait_seconds` (default 3600), `poll_seconds` (default 15).

PageWatt is batch compute on readers' idle browsers: a call returns in minutes, not milliseconds, and a new buyer's
first orders wait for a person's review. Use it for background and batch pipelines, not interactive chat.
For large batches, prefer OpenAI batch files with pagewatt.from_openai_batch / to_openai_batch.
"""
from __future__ import annotations

import os
import time
from typing import Any, Optional, Sequence

try:
    import litellm as _litellm
    from litellm import CustomLLM
    from litellm.types.utils import Choices, EmbeddingResponse, Message, ModelResponse, Usage
except ImportError as e:  # pragma: no cover
    raise ImportError("pagewatt.litellm needs LiteLLM: pip install 'pagewatt[litellm]'") from e

from .client import API, Client, Key, PageWattError, _request

TERMINAL = ("rejected", "cancelled", "killed")


def _key(api_key: Optional[str]) -> Key:
    path = api_key or os.environ.get("PAGEWATT_KEY_FILE")
    if not path:
        raise ValueError("pagewatt: give the buyer key file as api_key or PAGEWATT_KEY_FILE")
    return Key.load(path)


def _text(messages: Sequence[Any]) -> str:
    """The text a chat request works on: its last user message (presets carry their own instructions)."""
    for m in reversed(list(messages)):
        m = m if isinstance(m, dict) else m.model_dump()
        if m.get("role") == "user":
            c = m.get("content")
            return c if isinstance(c, str) else "".join(p.get("text", "") for p in c or [] if isinstance(p, dict))
    raise ValueError("pagewatt: no user message to work on")


class PageWattLLM(CustomLLM):
    def __init__(self, api: str = API):
        super().__init__()
        self.api = api
        self._presets: Optional[dict] = None

    def _job(self, model: str, params: dict) -> dict:
        if isinstance(params.get("job"), dict):
            return params["job"]
        if self._presets is None:
            self._presets = {p["id"]: p["job"] for p in _request("GET", self.api + "/v1/buy/presets")["presets"]}
        name = model.split("/", 1)[-1]
        if name not in self._presets:
            raise ValueError(f"pagewatt: no preset {name!r}; there are: {', '.join(self._presets)}")
        return self._presets[name]

    def _run(self, model: str, texts: list, params: dict, api_key: Optional[str]) -> list:
        """One order for these texts; waits for every result and returns their outputs in input order."""
        budget = params.get("budget_usd")
        if not isinstance(budget, (int, float)) or budget <= 0:
            raise ValueError("pagewatt: give budget_usd, the most this call may spend")
        ref = params.get("ref")
        refs = ref if isinstance(ref, list) else [ref] * len(texts)
        if len(refs) != len(texts) or not all(isinstance(r, str) and r.startswith("https://") for r in refs):
            raise ValueError("pagewatt: give ref, the public https page the text comes from (one, or one per input)")
        job = self._job(model, params)
        client = Client(_key(api_key), self.api)
        price = params.get("usd_per_hour") or client.quote(job).get("lastUsdPerHour")
        if not price:
            raise ValueError("pagewatt: no market price yet: give usd_per_hour")
        inputs = [{"ref": f"{r.split('#')[0]}#{i}", "input": t, "url": r.split("#")[0]} for i, (r, t) in enumerate(zip(refs, texts))]
        order = client.order(job, inputs=inputs, usd_per_hour=price, budget_usd=budget)
        deadline = time.monotonic() + float(params.get("wait_seconds", 3600))
        got: dict = {}
        after = -1
        while True:
            for r in order.results(after=after):
                got[r["seq"]] = r["output"]
                after = max(after, r["seq"])
            if len(got) >= len(texts):
                return [got[i] for i in sorted(got)][: len(texts)]
            state = order.status().get("state")
            if state in TERMINAL:
                raise PageWattError(409, f"order {order.id} is {state}")
            if time.monotonic() > deadline:
                raise TimeoutError(f"pagewatt: order {order.id} ({state}) has {len(got)} of {len(texts)} results; "
                                   f"it keeps running: read the rest with pagewatt.Client(key).get('{order.id}').results()")
            time.sleep(float(params.get("poll_seconds", 15)))

    def embedding(self, model, input, model_response: EmbeddingResponse, print_verbose=None, logging_obj=None,
                  optional_params=None, api_key=None, api_base=None, timeout=None, litellm_params=None) -> EmbeddingResponse:
        texts = [input] if isinstance(input, str) else list(input)
        if not all(isinstance(t, str) for t in texts):
            raise ValueError("pagewatt: embeddings take text inputs")
        outputs = self._run(model, texts, dict(optional_params or {}), api_key)
        vectors = []
        for o in outputs:
            while isinstance(o, list) and len(o) == 1 and isinstance(o[0], list):
                o = o[0]
            vectors.append(o)
        model_response.model = model
        model_response.object = "list"
        model_response.data = [{"object": "embedding", "index": i, "embedding": v} for i, v in enumerate(vectors)]
        model_response.usage = Usage(prompt_tokens=0, completion_tokens=0, total_tokens=0)
        return model_response

    async def aembedding(self, *args, **kwargs):
        import asyncio
        return await asyncio.to_thread(self.embedding, *args, **kwargs)

    def completion(self, model, messages, api_base=None, custom_prompt_dict=None, model_response: Optional[ModelResponse] = None,
                   print_verbose=None, encoding=None, api_key=None, logging_obj=None, optional_params=None, *args, **kwargs) -> ModelResponse:
        out = self._run(model, [_text(messages)], dict(optional_params or {}), api_key)[0]
        text = out if isinstance(out, str) else (out.get("text") if isinstance(out, dict) and isinstance(out.get("text"), str) else str(out))
        r = model_response or ModelResponse()
        r.model = model
        r.choices = [Choices(index=0, finish_reason="stop", message=Message(role="assistant", content=text))]
        return r

    async def acompletion(self, *args, **kwargs):
        import asyncio
        return await asyncio.to_thread(self.completion, *args, **kwargs)


def register(api: str = API) -> PageWattLLM:
    """Adds the `pagewatt` provider to LiteLLM (models `pagewatt/<preset>`). Returns the handler."""
    handler = PageWattLLM(api)
    _litellm.custom_provider_map = [p for p in (_litellm.custom_provider_map or []) if p.get("provider") != "pagewatt"] + \
        [{"provider": "pagewatt", "custom_handler": handler}]
    return handler
