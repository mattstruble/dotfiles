import asyncio
import inspect
import json
import logging
import re
import time
from contextlib import suppress
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path

from .arms import load_arm
from .arms.base import Arm, IngestItem, Memory, SourceRecord
from .config import Config
from .entities import MAX_ENTITIES, EntityExtractor, clean_entities
from .queue import DurableQueue

log = logging.getLogger("memory_gateway")

SCOPED_INGEST_SKIP = "arm cannot keep writes inside one project"
REVOKE_TEXT_MAX = 2000  # chars of an item's text offered to an arm's forget()
UNLOADED_ARM_SKIP = "arm not loaded; cannot tell whether it keeps writes inside one project"


def _memory_json(m: Memory) -> dict:
    d = asdict(m)
    d["ts"] = m.ts.isoformat() if m.ts else None
    return d


def _source_json(s: SourceRecord | None) -> dict | None:
    if s is None:
        return None
    d = asdict(s)
    d["ts"] = s.ts.isoformat() if s.ts else None
    return d


class Gateway:
    """Owns the arms, the durable ingest queue, its delivery workers and the recall log."""

    def __init__(
        self,
        config: Config,
        state_dir: Path,
        arms: dict[str, Arm] | None = None,
        poll_interval_s: float = 0.2,
        backoff_base_s: float = 1.0,
        entity_extractor: EntityExtractor | None = None,
    ):
        self.config = config
        self.state_dir = state_dir
        self.queue = DurableQueue(state_dir / "queue.sqlite", backoff_base_s)
        self.recall_log = state_dir / "recall-log.jsonl"
        self.poll_interval_s = poll_interval_s
        self.entity_extractor = entity_extractor or EntityExtractor(config, state_dir)
        self.arms: dict[str, Arm] = {}
        self.load_errors: dict[str, str] = {}
        self._started: set[str] = set()
        self._start_errors: dict[str, str] = {}
        self._tasks: list[asyncio.Task] = []
        # item id -> monotonic time of its last failed late supersede (see revoke_items).
        # Only recorded while a revocation runs and cleared when the last one ends, so it
        # cannot grow without bound.
        self._late_failed_at: dict[int, float] = {}
        self._active_revokes = 0
        self._exclude = [re.compile(p, re.IGNORECASE) for p in config.exclude_patterns]
        self.excluded_total = 0
        if arms is not None:
            self.arms = dict(arms)
            self.enabled = list(arms)
        else:
            self.enabled = list(config.arms)
            for name in self.enabled:
                # a broken or not-yet-written arm must not crash the server
                try:
                    self.arms[name] = load_arm(name, config, state_dir)
                except Exception as e:  # noqa: BLE001
                    self.load_errors[name] = f"{type(e).__name__}: {e}"

    async def _ensure_started(self, name: str) -> None:
        if name in self._started:
            return
        try:
            await self.arms[name].start()
        except Exception as e:  # noqa: BLE001 - arm start may raise anything; retried lazily
            self._start_errors[name] = f"{type(e).__name__}: {e}"
            raise
        self._started.add(name)
        self._start_errors.pop(name, None)

    async def startup(self) -> None:
        for name in self.arms:
            with suppress(Exception):
                await self._ensure_started(name)
            self._tasks.append(asyncio.create_task(self._worker(name)))

    async def shutdown(self) -> None:
        for t in self._tasks:
            t.cancel()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks.clear()
        self.queue.close()

    async def _worker(self, name: str) -> None:
        arm = self.arms[name]
        while True:
            # The loop must survive anything (e.g. transient sqlite errors); a dead worker
            # would silently stop this arm's delivery until restart.
            try:
                job = self.queue.next_for(name)
                if job is None:
                    await asyncio.sleep(self.poll_interval_s)
                    continue
                item_id, item = job
                try:
                    await asyncio.wait_for(self._deliver(name, arm, item), self.config.ingest_timeout_s)
                except asyncio.CancelledError:
                    raise
                except asyncio.TimeoutError:
                    log.warning("ingest to %s timed out", name)
                    self.queue.mark_failed_attempt(
                        item_id, name, f"timeout after {self.config.ingest_timeout_s}s"
                    )
                except Exception as e:  # noqa: BLE001 - any arm failure means retry later
                    log.warning("ingest to %s failed: %s", name, e)
                    self.queue.mark_failed_attempt(item_id, name, f"{type(e).__name__}: {e}")
                else:
                    self.queue.mark_done(item_id, name)
                    await self._supersede_if_revoked(name, item_id, item)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - keep the worker alive, retry next poll
                log.exception("delivery worker for %s hit an error", name)
                await asyncio.sleep(max(self.poll_interval_s, 0.5))

    async def _supersede_if_revoked(self, name: str, item_id: int, item: IngestItem) -> None:
        """A revocation that landed while this delivery was in flight found nothing to
        supersede (the arm did not hold the item yet); do it now that it does."""
        reason = self.queue.revocation_reason(item_id)
        if reason is None:
            return
        try:
            await self._forget_item(name, item.project, item.text, reason, strict_project=True)
            self.queue.confirm_arm(item_id, name)
        except Exception as e:  # noqa: BLE001 - leave it listed for a retry from review
            log.warning("late revoke of item %s on %s failed: %s", item_id, name, e)
            self.queue.unconfirm_arm(item_id, name)
            # a revoke_items running right now would settle over the unsettle below
            if self._active_revokes:
                self._late_failed_at[item_id] = time.monotonic()
            self.queue.unsettle(item_id)

    async def _forget_item(
        self, name: str, project: str | None, text: str, reason: str, strict_project: bool = False
    ) -> list[str]:
        """`strict_project` limits the arm's search to the project's own items, so text a
        sandbox wrote cannot supersede facts of the global scope; arms whose `forget` does
        not take it are called without it."""
        if name not in self.arms:
            raise RuntimeError(self.load_errors.get(name, "arm not loaded"))
        await self._ensure_started(name)
        kwargs: dict = {}
        if strict_project and self._takes(self.arms[name], "forget", "strict_project"):
            kwargs["strict_project"] = True
        # Arms serialise forget with ingest on one lock, so the call can wait behind a whole
        # ingest: revocation has its own, longer budget than the query-time arm_timeout_s.
        return await asyncio.wait_for(
            self.arms[name].forget(project, text[:REVOKE_TEXT_MAX], reason, **kwargs),
            self.config.revoke_timeout_s,
        )

    async def _deliver(self, name: str, arm: Arm, item: IngestItem) -> None:
        await self._ensure_started(name)
        await arm.ingest(item)

    def ingest(
        self, item: IngestItem, arms: list[str] | None = None, project_scoped: bool = False
    ) -> int:
        return self.ingest_checked(item, arms, project_scoped)[0]

    def ingest_checked(
        self, item: IngestItem, arms: list[str] | None = None, project_scoped: bool = False
    ) -> tuple[int, dict[str, str]]:
        """Queue `item`; returns (item id, skipped arm -> reason).

        `project_scoped` (sandbox principals) delivers only to arms that declare
        `project_scoped_ingest = True`, i.e. whose writes stay inside `item.project`.
        Arms without the flag (or not loaded) are skipped and journaled as such.
        """
        targets = self.enabled if arms is None else arms
        skipped: dict[str, str] = {}
        hit = next((rx for rx in self._exclude if rx.search(item.text)), None)
        if hit is not None:
            targets = []
        else:
            sources = self.config.arm_sources
            targets = [a for a in targets if a not in sources or item.source in sources[a]]
            if project_scoped:
                kept = []
                for a in targets:
                    if a not in self.arms:
                        skipped[a] = UNLOADED_ARM_SKIP
                    elif getattr(self.arms[a], "project_scoped_ingest", False) is True:
                        kept.append(a)
                    else:
                        skipped[a] = SCOPED_INGEST_SKIP
                targets = kept
        item_id = self.queue.enqueue(item, targets, skipped)
        if hit is not None:
            self.excluded_total += 1
            log.info("gateway: excluded item %s (pattern %s)", item_id, hit.pattern)
        return item_id, skipped

    async def health(self) -> dict:
        async def one(name: str) -> str:
            if name in self.load_errors:
                return f"error: {self.load_errors[name]}"
            try:
                await self._ensure_started(name)
                return await asyncio.wait_for(self.arms[name].health(), 5)
            except Exception as e:  # noqa: BLE001
                return f"error: {type(e).__name__}: {e}"

        statuses = await asyncio.gather(*(one(n) for n in self.enabled))
        return {
            "ok": True,
            "arms": dict(zip(self.enabled, statuses)),
            "queue_depth": self.queue.depth(),
            "excluded_total": self.excluded_total,
        }

    def _select(self, names: list[str] | None) -> tuple[list[str], dict[str, str]]:
        errors: dict[str, str] = {}
        chosen: list[str] = []
        for n in names if names is not None else self.enabled:
            if n in self.arms:
                chosen.append(n)
            elif n in self.load_errors:
                errors[n] = f"arm unavailable: {self.load_errors[n]}"
            else:
                errors[n] = "unknown arm"
        return chosen, errors

    async def recall(
        self, project: str | None, query: str, budget_tokens: int, names: list[str] | None,
        entities: list[str] | None = None, entity_aware: bool = False,
        strict_project: bool = False, user: str | None = None,
    ) -> dict:
        entities = clean_entities(entities) or None
        if entities is None and entity_aware:
            chosen, _ = self._select(names)
            # only pay for extraction when some arm can use the result
            if any(self._takes_entities(self.arms[n], "recall") for n in chosen):
                try:
                    entities = (await self.entity_extractor.extract(query))[:MAX_ENTITIES] or None
                except Exception as e:  # noqa: BLE001 - extraction failure means plain recall
                    log.warning("entity extraction failed: %s", e)
        return await self._query(
            "recall", project, query, budget_tokens, names, entities, strict_project, user
        )

    @staticmethod
    def _takes(arm: Arm, kind: str, param: str) -> bool:
        method = getattr(arm, kind, None)
        if method is None:
            return False
        try:
            return param in inspect.signature(method).parameters
        except (TypeError, ValueError):
            return False

    @classmethod
    def _takes_entities(cls, arm: Arm, kind: str) -> bool:
        return cls._takes(arm, kind, "entities")

    async def history(
        self, project: str | None, query: str, budget_tokens: int, names: list[str] | None,
        strict_project: bool = False, user: str | None = None,
    ) -> dict:
        return await self._query(
            "history", project, query, budget_tokens, names,
            strict_project=strict_project, user=user,
        )

    async def _query(
        self, kind: str, project: str | None, query: str, budget_tokens: int,
        names: list[str] | None, entities: list[str] | None = None,
        strict_project: bool = False, user: str | None = None,
    ) -> dict:
        """`strict_project` limits arms to the project's own items (no global scope, no
        other projects). Arms that cannot enforce it are not queried and report an error.
        `user` selects whose scopes are read (None = the owner); an arm that does not take
        it is not queried for another user."""
        other_user = user is not None and user != self.config.owner_user
        chosen, errors = self._select(names)
        results: dict[str, list[Memory]] = {}
        latency: dict[str, float] = {}

        async def one(name: str) -> None:
            t0 = time.monotonic()
            try:
                method = getattr(self.arms[name], kind, None)
                if method is None:
                    errors[name] = "unsupported"
                    return

                if strict_project and not self._takes(self.arms[name], kind, "strict_project"):
                    errors[name] = "arm cannot enforce a strict project scope"
                    return

                if other_user and not self._takes(self.arms[name], kind, "user"):
                    errors[name] = "arm cannot scope reads to a user"
                    return

                async def call() -> list[Memory]:
                    await self._ensure_started(name)
                    kwargs: dict = {"strict_project": True} if strict_project else {}
                    if user is not None and self._takes(self.arms[name], kind, "user"):
                        kwargs["user"] = user
                    if entities and self._takes_entities(self.arms[name], kind):
                        kwargs["entities"] = entities
                    return await method(project, query, budget_tokens, **kwargs)

                mems = await asyncio.wait_for(call(), self.config.arm_timeout_s)
                kept: list[Memory] = []
                used = 0
                for m in mems:
                    if used + m.tokens > budget_tokens:
                        continue
                    used += m.tokens
                    kept.append(m)
                if not strict_project:  # sandbox callers see only their own session
                    await self._label_sandbox(name, kept)
                results[name] = kept
            except asyncio.TimeoutError:
                errors[name] = f"timeout after {self.config.arm_timeout_s}s"
            except Exception as e:  # noqa: BLE001 - one arm failing must not fail the call
                errors[name] = f"{type(e).__name__}: {e}"
            finally:
                latency[name] = round(time.monotonic() - t0, 4)

        await asyncio.gather(*(one(n) for n in chosen))
        self._log_recall(kind, project, query, budget_tokens, names, results, errors, latency, entities)
        return {"results": results, "errors": errors}

    async def _label_sandbox(self, name: str, mems: list[Memory]) -> None:
        """Set `sandbox_session` on memories the arm says a sandbox wrote. Labelling is
        best effort and bounded by `label_timeout_s`, outside the arm's recall deadline: an
        arm without the hook, a failing hook or a slow one leaves them unlabelled."""
        hook = getattr(self.arms[name], "provenance", None)
        if hook is None or not mems:
            return
        try:
            found = await asyncio.wait_for(hook(mems), self.config.label_timeout_s)
        except asyncio.TimeoutError:
            log.warning("provenance lookup on %s timed out", name)
            return
        except Exception as e:  # noqa: BLE001 - never fail a recall over a label
            log.warning("provenance lookup on %s failed: %s", name, e)
            return
        for m in mems:
            m.sandbox_session = found.get(m.id)

    def _log_recall(self, kind, project, query, budget, names, results, errors, latency,
                    entities=None) -> None:
        entry = {
            "kind": kind,
            "ts": datetime.now(timezone.utc).isoformat(),
            "request": {
                "project": project,
                "query": query,
                "budget_tokens": budget,
                "arms": names,
                "entities": entities,
            },
            "arms": {
                n: {
                    "memories": [
                        {"id": m.id, "text": m.text, "tokens": m.tokens}
                        for m in results.get(n, [])
                    ],
                    "latency_s": latency.get(n),
                    "error": errors.get(n),
                }
                for n in {*results, *errors}
            },
        }
        with self.recall_log.open("a") as f:
            f.write(json.dumps(entry) + "\n")

    async def source(self, arm: str, memory_id: str) -> dict:
        source: SourceRecord | None = None
        error: str | None = None
        t0 = time.monotonic()
        if arm in self.load_errors:
            error = f"arm unavailable: {self.load_errors[arm]}"
        elif arm not in self.arms:
            error = "unknown arm"
        else:
            method = getattr(self.arms[arm], "source", None)
            if method is None:
                error = "unsupported"
            else:
                try:
                    async def call() -> SourceRecord | None:
                        await self._ensure_started(arm)
                        return await method(memory_id)

                    source = await asyncio.wait_for(call(), self.config.arm_timeout_s)
                except asyncio.TimeoutError:
                    error = f"timeout after {self.config.arm_timeout_s}s"
                except Exception as e:  # noqa: BLE001
                    error = f"{type(e).__name__}: {e}"
        out = {"arm": arm, "source": _source_json(source), "error": error}
        entry = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "kind": "source",
            "request": {"arm": arm, "memory_id": memory_id},
            "source": out["source"],
            "error": error,
            "latency_s": round(time.monotonic() - t0, 4),
        }
        with self.recall_log.open("a") as f:
            f.write(json.dumps(entry) + "\n")
        return out

    async def forget(self, project: str | None, text: str, reason: str) -> dict:
        out: dict[str, list[str]] = {}
        errors: dict[str, str] = {}

        async def one(name: str) -> None:
            try:
                await self._ensure_started(name)
                out[name] = await asyncio.wait_for(
                    self.arms[name].forget(project, text, reason),
                    self.config.arm_timeout_s,
                )
            except Exception as e:  # noqa: BLE001
                log.warning("forget on %s failed: %s", name, e)
                out[name] = []
                errors[name] = f"{type(e).__name__}: {e}"

        await asyncio.gather(*(one(n) for n in self.arms))
        return {"arms": out, "errors": errors} if errors else {"arms": out}

    def sandbox_items(self, project: str | None, limit: int) -> list[dict]:
        return self.queue.sandbox_items(self.config.owner_user, project, limit)

    def sandbox_item(self, item_id: int) -> dict | None:
        return self.queue.sandbox_item(self.config.owner_user, item_id)

    def sandbox_session_items(self, session_id: str) -> list[dict]:
        return self.queue.sandbox_session_items(self.config.owner_user, session_id)

    async def revoke_items(self, items: list[dict], reason: str) -> dict:
        """Revoke sandbox items: record it in the journal first (so a rebuild excludes
        them and undelivered copies are never sent), then supersede what each arm already
        holds through the arm's forget(). Arms that never received an item are not asked, and
        neither are arms that already confirmed it or items whose revocation is settled, so a
        retry after a deadline or a failure only does the remaining work.
        The whole request is bounded by `revoke_deadline_s` (below the client's timeout):
        items an arm has not finished by then stay unsettled, so review keeps listing them.
        Returns {"revoked": [ids], "pending": [ids], "arms": {arm: [memory ids]},
        "errors": {...}}; `pending` holds the ids still unsettled because of the deadline
        and `revoked` the others."""
        ids = [i["id"] for i in items]
        began = time.monotonic()
        targets = [(i, arm) for i in items for arm in self.queue.unconfirmed_arms(i["id"])]
        self._active_revokes += 1
        try:
            return await self._revoke(items, ids, targets, reason, began)
        finally:
            self._active_revokes -= 1
            if not self._active_revokes:
                self._late_failed_at.clear()

    async def _revoke(
        self, items: list[dict], ids: list[int], targets: list[tuple[dict, str]], reason: str, began: float
    ) -> dict:
        self.queue.revoke(ids, reason)
        superseded: dict[str, list[str]] = {}
        errors: dict[str, str] = {}
        failed: set[int] = set()
        asked: set[tuple[int, str]] = set()  # (item id, arm) whose forget finished, well or not

        async def one_arm(name: str, arm_items: list[dict]) -> None:
            # One forget at a time per arm: arms serialise them (and ingest) on one lock, so
            # starting them together would make each call's budget include its queueing.
            for n, item in enumerate(arm_items):
                try:
                    got = await self._forget_item(
                        name, item["project"], item["text"], reason, strict_project=True
                    )
                    superseded.setdefault(name, []).extend(got)
                    self.queue.confirm_arm(item["id"], name)
                except Exception as e:  # noqa: BLE001
                    log.warning("revoke of item %s on %s failed: %s", item["id"], name, e)
                    errors[name] = f"{type(e).__name__}: {e}"
                    failed.add(item["id"])
                    if isinstance(e, asyncio.TimeoutError):
                        # a hung arm would cost one full budget per remaining item while the
                        # HTTP request waits; leave them unsettled for a retry instead
                        failed.update(i["id"] for i in arm_items[n + 1:])
                        asked.update((i["id"], name) for i in arm_items[n:])
                        break
                asked.add((item["id"], name))

        by_arm: dict[str, list[dict]] = {}
        for item, name in targets:
            by_arm.setdefault(name, []).append(item)
        tasks = [asyncio.ensure_future(one_arm(n, its)) for n, its in by_arm.items()]
        try:
            if tasks:
                await asyncio.wait(tasks, timeout=self.config.revoke_deadline_s)
        finally:
            for t in tasks:
                t.cancel()  # no-op for finished tasks; also covers this request being cancelled
            await asyncio.gather(*tasks, return_exceptions=True)
        pending = {i["id"] for i, name in targets if (i["id"], name) not in asked}
        if pending:
            log.warning(
                "revocation hit its %ss deadline with %d item(s) unfinished",
                self.config.revoke_deadline_s, len(pending),
            )
        # A delivery that finished meanwhile superseded its item late; if that failed it must
        # stay unsettled, which settle() below would otherwise overwrite.
        failed |= {i for i in ids if self._late_failed_at.get(i, -1.0) >= began}
        # items an arm failed on, or did not get to before the deadline, stay unsettled, so
        # review keeps listing them for a retry
        to_settle = [i for i in ids if i not in failed and i not in pending]
        self.queue.settle(to_settle)
        out: dict = {
            "revoked": [i for i in ids if i not in pending],
            "pending": [i for i in ids if i in pending],
            "arms": superseded,
        }
        if errors:
            out["errors"] = errors
        return out

    async def restore(self, arm: str, memory_ids: list[str]) -> dict:
        """Undo forget on one arm. Arms without restore() report "unsupported"."""
        restored: list[str] = []
        error: str | None = None
        t0 = time.monotonic()
        if arm in self.load_errors:
            error = f"arm unavailable: {self.load_errors[arm]}"
        elif arm not in self.arms:
            error = "unknown arm"
        else:
            method = getattr(self.arms[arm], "restore", None)
            if method is None:
                error = "unsupported"
            else:
                try:
                    async def call() -> list[str]:
                        await self._ensure_started(arm)
                        return await method(memory_ids)

                    restored = await asyncio.wait_for(call(), self.config.arm_timeout_s)
                except asyncio.TimeoutError:
                    error = f"timeout after {self.config.arm_timeout_s}s"
                except Exception as e:  # noqa: BLE001
                    error = f"{type(e).__name__}: {e}"
        entry = {
            "ts": datetime.now(timezone.utc).isoformat(),
            "kind": "restore",
            "request": {"arm": arm, "memory_ids": memory_ids},
            "restored": restored,
            "error": error,
            "latency_s": round(time.monotonic() - t0, 4),
        }
        with self.recall_log.open("a") as f:
            f.write(json.dumps(entry) + "\n")
        out: dict = {"arms": {arm: restored} if error is None else {}}
        if error is not None:
            out["errors"] = {arm: error}
        return out
