import asyncio
import hashlib
import logging
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import quote

import httpx

from ..config import Config
from .base import IngestItem, Memory, SourceRecord, count_tokens

log = logging.getLogger(__name__)

MAX_HISTORY_OBSERVATIONS = 5
DUP_COSINE = 0.9
LATEST_FACT_PAGES = 5


def _norm(text: str) -> str:
    return " ".join(text.lower().split())


def _cosine(a, b) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na = sum(x * x for x in a) ** 0.5
    nb = sum(y * y for y in b) ** 0.5
    return dot / (na * nb) if na and nb else 0.0


class _FastEmbed:
    def __init__(self) -> None:
        self._model = None
        self._lock = threading.Lock()

    def __call__(self, texts: list[str]) -> list[list[float]]:
        with self._lock:  # one lazy load; serialises model use across threads
            if self._model is None:
                from fastembed import TextEmbedding

                self._model = TextEmbedding("BAAI/bge-small-en-v1.5")
            return [v.tolist() for v in self._model.embed(texts)]


def _parse_ts(s: str | None) -> datetime | None:
    if not s:
        return None
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00"))
    except ValueError:
        return None


def _q(x) -> str:
    return quote(str(x), safe="")


class HindsightArm:
    name = "hindsight"
    # No project_scoped_ingest and no strict_project: sandbox principals skip this arm
    # (unverified, not deployed). It also has no per-user scoping; it serves the owner only.

    def __init__(
        self,
        config: Config,
        state_dir: Path,
        client: httpx.AsyncClient | None = None,
        embedder=None,
    ):
        self._embed = embedder or _FastEmbed()
        self._latest_facts: dict[str, list[str]] = {}
        self._latest_vecs: dict[str, list[list[float]]] = {}
        self.bank = config.hindsight_bank
        self._latest_only = config.hindsight_latest_only
        self._warned_unknown = False
        self.base = config.hindsight_url.rstrip("/")
        self.client = client or httpx.AsyncClient(timeout=30.0)
        self._bank_path = f"{self.base}/v1/default/banks/{_q(self.bank)}"
        self._doc_lock = asyncio.Lock()
        self._obs_cache: dict[str, bool] = {}
        self._obs_sem = asyncio.Semaphore(8)
        self._doc_cache: tuple[float, dict[str, tuple[str, datetime | None]], dict[str, datetime]] | None = None

    async def _ensure_bank(self) -> None:
        # PUT is create-or-update (idempotent); the /profile endpoints are gone in 1.1.0
        r = await self.client.put(self._bank_path, json={})
        r.raise_for_status()

    async def start(self) -> None:
        await self._ensure_bank()

    async def health(self) -> str:
        try:
            r = await self.client.get(f"{self.base}/health")
            r.raise_for_status()
            return "ok"
        except httpx.HTTPError as e:
            return f"error: {e}"

    async def _post(self, url: str, payload: dict) -> httpx.Response:
        r = await self.client.post(url, json=payload)
        if r.status_code == 404:
            # bank missing: create and retry once
            await self._ensure_bank()
            r = await self.client.post(url, json=payload)
        r.raise_for_status()
        return r

    async def ingest(self, item: IngestItem) -> None:
        base = item.doc_id or f"{item.source}:{item.session_id}"
        ts = item.timestamp
        ts_utc = (ts.astimezone(timezone.utc) if ts.tzinfo else ts.replace(tzinfo=timezone.utc))
        digest = hashlib.sha256(item.text.encode()).hexdigest()
        entry: dict = {
            "content": item.text,
            "timestamp": ts.isoformat(),
            "context": item.source,
            # unique id per version: Hindsight never replaces or appends
            "document_id": f"{base}@{ts_utc.strftime('%Y%m%dT%H%M%SZ')}#{digest[:8]}",
            "metadata": {
                "base_doc": base,
                "source": item.source,
                "session_id": str(item.session_id),
                "version_ts": ts_utc.isoformat(),
                "content_sha256": digest,
            },
        }
        if item.project:
            entry["tags"] = [f"project:{item.project}"]
        await self._post(
            f"{self._bank_path}/memories", {"items": [entry], "async": True}
        )

    async def _recall(
        self,
        project: str | None,
        query: str,
        max_tokens: int,
        prefer_observations: bool = True,
    ) -> list[dict]:
        payload: dict = {
            "query": query,
            "max_tokens": max_tokens,
            "prefer_observations": prefer_observations,
            "tags_match": "any",  # also matches untagged (global) memories
        }
        if project:
            payload["tags"] = [f"project:{project}"]
        r = await self._post(f"{self._bank_path}/memories/recall", payload)
        return r.json().get("results", [])

    def _is_current(self, res: dict, docs: dict, latest: dict) -> bool:
        """False only when the result's document has a newer version of the same note."""
        doc_id = res.get("document_id")
        if not doc_id:
            return True
        info = docs.get(doc_id)
        if info is None:
            if not self._warned_unknown:
                self._warned_unknown = True
                log.debug("hindsight recall: document %s not in listing; keeping", doc_id)
            return True
        base, ts = info
        return not (ts and base in latest and latest[base] > ts)

    async def _obs_superseded(self, obs_id: str, docs: dict, latest: dict) -> bool:
        """True iff the observation has sources, all from non-latest wiki versions."""
        if obs_id in self._obs_cache:
            return self._obs_cache[obs_id]
        try:
            async with self._obs_sem:
                mem = await self._get_json(f"{self._bank_path}/memories/{_q(obs_id)}") or {}
                srcs = mem.get("source_memory_ids") or mem.get("source_fact_ids") or []
                facts = await asyncio.gather(
                    *(self._get_json(f"{self._bank_path}/memories/{_q(f)}") for f in srcs)
                )
            verdict = bool(srcs)
            for fact in facts:
                info = docs.get((fact or {}).get("document_id"))
                if not info or not info[0].startswith("wiki:"):
                    verdict = False
                    break
                base, ts = info
                if not (ts and base in latest and latest[base] > ts):
                    verdict = False
                    break
        except Exception as e:
            log.debug("hindsight observation lookup failed for %s: %s", obs_id, e)
            return False
        self._obs_cache[obs_id] = verdict
        return verdict

    async def recall(
        self, project: str | None, query: str, budget_tokens: int,
    ) -> list[Memory]:
        out: list[Memory] = []
        used = 0
        if self._latest_only:
            results = await self._recall(project, query, 2 * budget_tokens)
            docs, latest = await self._documents()
            results = [r for r in results if self._is_current(r, docs, latest)]
            obs = [r for r in results if r.get("type") == "observation" and not r.get("document_id")]
            if obs:
                stale = await asyncio.gather(*(self._obs_superseded(r["id"], docs, latest) for r in obs))
                dropped = {id(r) for r, st in zip(obs, stale) if st}
                results = [r for r in results if id(r) not in dropped]
        else:
            results = await self._recall(project, query, budget_tokens)
        for res in results:
            text = res["text"]
            n = count_tokens(text)
            if used + n > budget_tokens:
                continue
            used += n
            out.append(
                Memory(
                    id=res["id"],
                    text=text,
                    tokens=n,
                    ts=_parse_ts(res.get("occurred_start") or res.get("mentioned_at")),
                    arm=self.name,
                    source_ref=res.get("document_id"),
                )
            )
        return out

    async def forget(
        self, project: str | None, text: str, reason: str, strict_project: bool = False
    ) -> list[str]:
        targets: list[str] = []
        for res in (await self._recall(project, text, 4096))[:5]:
            # observations are derived and cannot be curated; invalidate their source facts
            ids = res.get("source_fact_ids") if res.get("type") == "observation" else None
            targets.extend(ids or [res["id"]])
        targets = list(dict.fromkeys(targets))
        for memory_id in targets:
            r = await self.client.patch(
                f"{self._bank_path}/memories/{_q(memory_id)}",
                json={"state": "invalidated", "reason": reason},
            )
            r.raise_for_status()
        return targets

    async def usage(self, period: str = "30d") -> dict:
        """LLM token totals from Hindsight's server-side request traces.

        Needs HINDSIGHT_API_LLM_TRACE_ENABLED on the server; traces older than
        its retention window are gone, so call this before they expire.
        """
        r = await self.client.get(
            f"{self._bank_path}/llm-requests/stats", params={"period": period, "call_type": "llm"}
        )
        r.raise_for_status()
        tokens = [b["tokens"] for b in r.json().get("buckets", [])]
        return {
            "input_tokens": sum(t.get("input") or 0 for t in tokens),
            "output_tokens": sum(t.get("output") or 0 for t in tokens),
        }

    # --- lineage -----------------------------------------------------------

    async def _documents(self):
        """(doc_id -> (base_doc, version_ts), base_doc -> latest version_ts), cached 60s."""
        async with self._doc_lock:
            return await self._documents_locked()

    async def _documents_locked(self):
        now = time.monotonic()
        if self._doc_cache and now - self._doc_cache[0] < 60:
            return self._doc_cache[1], self._doc_cache[2]
        docs: dict[str, tuple[str, datetime | None]] = {}
        latest: dict[str, datetime] = {}
        offset, limit = 0, 200
        while True:
            r = await self.client.get(
                f"{self._bank_path}/documents", params={"limit": limit, "offset": offset}
            )
            r.raise_for_status()
            items = r.json().get("items", [])
            for d in items:
                meta = d.get("document_metadata") or {}
                base = meta.get("base_doc")
                if not base:
                    continue
                ts = _parse_ts(meta.get("version_ts"))
                docs[d["id"]] = (base, ts)
                if ts and (base not in latest or ts > latest[base]):
                    latest[base] = ts
            offset += limit
            if len(items) < limit:
                break
        self._doc_cache = (now, docs, latest)
        self._latest_facts = {}
        self._latest_vecs = {}
        self._obs_cache = {}
        return docs, latest

    async def _latest_version_facts(self, base: str, docs: dict, latest: dict) -> list[str]:
        """Fact texts of the newest version of base_doc (cached with the document cache)."""
        if base in self._latest_facts:
            return self._latest_facts[base]
        doc_ids = [d for d, (b, ts) in docs.items() if b == base and ts == latest[base]]
        texts: list[str] = []
        for doc_id in doc_ids:
            offset, limit = 0, 200
            for _ in range(LATEST_FACT_PAGES):
                r = await self.client.get(
                    f"{self._bank_path}/memories/list",
                    params={"document_id": doc_id, "limit": limit, "offset": offset},
                )
                r.raise_for_status()
                items = r.json().get("items", [])
                # server-side filter may be ignored: re-check client-side
                texts.extend(
                    m["text"] for m in items if m.get("document_id") == doc_id and m.get("text")
                )
                offset += limit
                if len(items) < limit:
                    break
        self._latest_facts[base] = texts
        return texts

    async def _embed_texts(self, texts: list[str]) -> list[list[float]]:
        return await asyncio.get_running_loop().run_in_executor(None, self._embed, texts)

    async def _restated_flags(self, base: str, latest_texts: list[str], cands: list[str]) -> list[bool]:
        """Per candidate: restated by a latest-version fact. Latest vectors are cached per
        base_doc; all candidates needing embedding go through one batch call."""
        if not latest_texts:
            return [False] * len(cands)
        latest_norm = {_norm(t) for t in latest_texts}
        flags = [_norm(c) in latest_norm for c in cands]
        todo = [i for i, f in enumerate(flags) if not f]
        if not todo:
            return flags
        if base not in self._latest_vecs:
            self._latest_vecs[base] = await self._embed_texts(latest_texts)
        vecs = await self._embed_texts([cands[i] for i in todo])
        latest_vecs = self._latest_vecs[base]
        for i, v in zip(todo, vecs):
            flags[i] = any(_cosine(v, lv) >= DUP_COSINE for lv in latest_vecs)
        return flags

    async def history(
        self, project: str | None, query: str, budget_tokens: int,
    ) -> list[Memory]:
        found: dict[str, Memory] = {}

        def add(mid: str, label: str, text: str, ts: datetime | None, ref: str | None):
            full = f"[{label} {ts.date().isoformat() if ts else 'unknown date'}] {text}"
            found.setdefault(
                mid, Memory(mid, full, count_tokens(full), ts, self.name, ref)
            )

        async def path_a() -> None:
            # facts whose source document has a newer version
            docs, latest = await self._documents()
            recalled = await self._recall(
                project, query, budget_tokens, prefer_observations=False
            )
            by_base: dict[str, list[dict]] = {}
            for res in recalled:
                if res.get("type") not in ("world", "experience"):
                    continue
                info = docs.get(res.get("document_id") or "")
                if not info or not info[1] or info[0] not in latest or latest[info[0]] <= info[1]:
                    continue
                by_base.setdefault(info[0], []).append(res)
            for base, cands in by_base.items():
                latest_texts = await self._latest_version_facts(base, docs, latest)
                flags = await self._restated_flags(base, latest_texts, [c["text"] for c in cands])
                for res, restated in zip(cands, flags):
                    if not restated:
                        add(res["id"], "superseded", res["text"], latest[base], res.get("document_id"))

        async def path_b() -> None:
            # invalidated facts matching the query
            params: dict = {"state": "invalidated", "q": query, "limit": 50}
            if project:
                params.update({"tags": f"project:{project}", "tags_match": "any"})
            r = await self.client.get(f"{self._bank_path}/memories/list", params=params)
            r.raise_for_status()
            for m in r.json().get("items", []):
                ts = _parse_ts(m.get("invalidated_at")) or _parse_ts(m.get("updated_at"))
                add(m["id"], "invalidated", m["text"], ts, m.get("document_id"))

        async def obs_history(oid: str) -> None:
            r = await self.client.get(f"{self._bank_path}/memories/{_q(oid)}/history")
            if r.status_code == 404:
                return
            r.raise_for_status()
            body = r.json()
            entries = body if isinstance(body, list) else body.get("items", [])
            for e in entries:
                if not e.get("previous_text"):
                    continue
                ts = _parse_ts(e.get("changed_at"))
                add(f"{oid}@{e.get('changed_at')}", "superseded", e["previous_text"], ts, oid)

        async def path_c() -> None:
            # prior texts of observations (capped, fetched concurrently, isolated)
            recalled = await self._recall(project, query, budget_tokens)
            ids = [x["id"] for x in recalled if x.get("type") == "observation"]
            results = await asyncio.gather(
                *(obs_history(i) for i in ids[:MAX_HISTORY_OBSERVATIONS]),
                return_exceptions=True,
            )
            for i, res in zip(ids, results):
                if isinstance(res, Exception):
                    log.warning("hindsight observation history %s failed: %s", i, res)

        for name, res in zip(
            "abc",
            await asyncio.gather(path_a(), path_b(), path_c(), return_exceptions=True),
        ):
            if isinstance(res, Exception):
                log.warning("hindsight history path %s failed: %s", name, res)

        floor = datetime.min.replace(tzinfo=timezone.utc)
        ordered = sorted(found.values(), key=lambda m: m.ts or floor, reverse=True)
        out: list[Memory] = []
        used = 0
        for m in ordered:
            if used + m.tokens > budget_tokens:
                continue
            used += m.tokens
            out.append(m)
        return out

    async def _get_json(self, url: str) -> dict | None:
        r = await self.client.get(url)
        if r.status_code == 404:
            return None
        r.raise_for_status()
        return r.json()

    async def source(self, memory_id: str, _depth: int = 0) -> SourceRecord | None:
        mem = await self._get_json(f"{self._bank_path}/memories/{_q(memory_id)}")
        if mem is None:
            return None
        doc_id = mem.get("document_id")
        if not doc_id:
            srcs = mem.get("source_memory_ids") or mem.get("source_fact_ids") or []
            if mem.get("type") == "observation" and srcs and _depth < 1:
                rec = await self.source(srcs[0], _depth + 1)
                return SourceRecord(memory_id, rec.source_ref, rec.text, rec.ts) if rec else None
            return None
        doc = await self._get_json(f"{self._bank_path}/documents/{_q(doc_id)}") or {}
        text = None
        if mem.get("chunk_id"):
            chunk = await self._get_json(f"{self.base}/v1/default/chunks/{_q(mem['chunk_id'])}")
            text = (chunk or {}).get("chunk_text")
        if not text:
            text = doc.get("original_text")
        if not text:
            chunks = await self._get_json(f"{self._bank_path}/documents/{_q(doc_id)}/chunks")
            items = sorted((chunks or {}).get("items", []), key=lambda c: c.get("chunk_index", 0))
            text = "\n".join(c.get("chunk_text", "") for c in items) or None
        if not text:
            return None
        ts = _parse_ts((doc.get("document_metadata") or {}).get("version_ts")) or _parse_ts(
            doc.get("created_at")
        )
        return SourceRecord(memory_id, doc_id, text, ts)
