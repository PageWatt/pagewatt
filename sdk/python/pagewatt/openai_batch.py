"""OpenAI-compatible batch files: batch input lines ({custom_id, method, url, body}) → PageWatt inputs, and PageWatt
results → batch output lines, so existing pipelines keep their files. Supported: /v1/embeddings and
/v1/chat/completions. The model is chosen by the PageWatt job, not by body.model. Every line needs a public https
page as its ref: custom_id when it is one, else body.metadata.pagewatt_ref; pass `ref` to decide otherwise.
Same format as the JavaScript library."""
from __future__ import annotations

import json
from typing import Callable, Iterable, Optional, Union
from urllib.parse import quote, unquote

SEP = "#pw"
Lines = Union[str, Iterable[dict]]


def _lines(lines: Lines) -> list:
    if isinstance(lines, str):
        return [json.loads(l) for l in lines.splitlines() if l.strip()]
    return list(lines)


def _default_ref(line: dict) -> str:
    cid = line["custom_id"]
    ref = cid if cid.startswith("https://") else (line["body"].get("metadata") or {}).get("pagewatt_ref")
    if not isinstance(ref, str):
        raise ValueError(f"line {cid}: no public page for it (custom_id or body.metadata.pagewatt_ref, an https URL)")
    return ref


def _chat_text(body: dict) -> str:
    msgs = body.get("messages") or []
    out = []
    for m in msgs:
        c = m.get("content")
        c = c if isinstance(c, str) else "".join(p.get("text", "") for p in c) if isinstance(c, list) else ""
        out.append(c if len(msgs) == 1 else f"{m['role']}: {c}")
    return "\n".join(out)


def from_openai_batch(lines: Lines, ref: Optional[Callable[[dict], str]] = None) -> list:
    """OpenAI batch lines (dicts or JSONL text) → PageWatt inputs [{ref, input, url}]."""
    out = []
    for l in _lines(lines):
        page = (ref or _default_ref)(l).split("#")[0]
        tag = lambda i: f"{page}{SEP}{quote(l['custom_id'], safe='')}.{i}"
        if l["url"] == "/v1/embeddings":
            texts = l["body"]["input"] if isinstance(l["body"]["input"], list) else [l["body"]["input"]]
            if not all(isinstance(t, str) for t in texts):
                raise ValueError(f"line {l['custom_id']}: embeddings input must be text")
            out += [{"ref": tag(i), "input": t, "url": page} for i, t in enumerate(texts)]
        elif l["url"] == "/v1/chat/completions":
            out.append({"ref": tag(0), "input": _chat_text(l["body"]), "url": page})
        else:
            raise ValueError(f"line {l['custom_id']}: {l['url']} is not supported (embeddings and chat completions are)")
    return out


def _vector(v):
    while isinstance(v, list) and len(v) == 1 and isinstance(v[0], list):
        v = v[0]
    return v


def _text(o) -> str:
    return o if isinstance(o, str) else o.get("text", json.dumps(o)) if isinstance(o, dict) else json.dumps(o)


def to_openai_batch(lines: Lines, results: Iterable[dict], model: str = "pagewatt") -> str:
    """PageWatt results → OpenAI batch output lines (JSONL text), in input order; unfinished lines get an error entry."""
    by_id: dict = {}
    for r in results:
        k = r["ref"].rfind(SEP)
        if k < 0:
            continue
        rest = r["ref"][k + len(SEP):]
        cid, i = rest.rsplit(".", 1)
        by_id.setdefault(unquote(cid), {})[int(i)] = r
    out = []
    for n, l in enumerate(_lines(lines)):
        got = by_id.get(l["custom_id"], {})
        emb = l["url"] == "/v1/embeddings"
        count = len(l["body"]["input"]) if emb and isinstance(l["body"]["input"], list) else 1
        line = {"id": f"batch_req_{n}", "custom_id": l["custom_id"], "response": None, "error": None}
        if len(got) < count:
            line["error"] = {"code": "not_finished", "message": "PageWatt has no result for this line yet."}
        elif emb:
            line["response"] = {"status_code": 200, "body": {"object": "list", "model": model, "data": [
                {"object": "embedding", "index": i, "embedding": _vector(got[i]["output"])} for i in range(count)]}}
        else:
            line["response"] = {"status_code": 200, "body": {"object": "chat.completion", "model": model, "choices": [
                {"index": 0, "finish_reason": "stop", "message": {"role": "assistant", "content": _text(got[0]["output"])}}]}}
        out.append(json.dumps(line, ensure_ascii=False))
    return "\n".join(out) + "\n"
