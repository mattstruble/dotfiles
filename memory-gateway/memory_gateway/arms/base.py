import math
from dataclasses import dataclass
from datetime import datetime
from typing import Literal, Protocol


def count_tokens(text: str) -> int:
    return math.ceil(len(text) / 4)


@dataclass
class IngestItem:
    project: str | None
    session_id: str
    source: Literal["session", "seed", "retain"]
    timestamp: datetime
    text: str
    doc_id: str | None = None
    user: str | None = None  # None = the owner user
    # Set by the gateway (never the client) for sandbox tokens: session_id is then the
    # server-assigned sandbox session. Arms record it so recalled facts can be labelled.
    origin: Literal["sandbox"] | None = None


@dataclass
class Memory:
    id: str
    text: str
    tokens: int
    ts: datetime | None
    arm: str
    source_ref: str | None = None
    # Set by the gateway from an arm's optional `provenance` hook: the sandbox session
    # that wrote this memory (None = not known to come from a sandbox).
    sandbox_session: str | None = None


@dataclass
class SourceRecord:
    """Raw input text (episode/document/note version) a fact was extracted from."""

    memory_id: str
    source_ref: str | None
    text: str
    ts: datetime | None


class Arm(Protocol):
    name: str
    # project_scoped_ingest: bool  (optional attribute)
    # True only if ingest cannot touch anything outside `item.project` of `item.user`
    # (the arm keeps each user's data apart); sandbox ingest is delivered solely to
    # arms that set it (absent means False).

    async def start(self) -> None: ...

    async def health(self) -> str:
        """'ok' or 'error: ...'"""
        ...

    async def ingest(self, item: IngestItem) -> None: ...

    async def recall(
        self, project: str | None, query: str, budget_tokens: int
    ) -> list[Memory]:
        """Current facts only, project + global (the project alone when the optional
        `strict_project` keyword is set), total tokens <= budget."""
        ...

    async def forget(
        self, project: str | None, text: str, reason: str, strict_project: bool = False
    ) -> list[str]:
        """Mark matching facts superseded (never delete); return ids. With `strict_project`
        only the project's own items are searched (sandbox revocation uses it so sandbox
        text cannot supersede global facts); an arm that never holds sandbox writes may
        ignore it."""
        ...

    # Optional lineage methods. Arms may omit them; the gateway looks them up with
    # getattr and reports "unsupported" when absent.
    #
    # async def history(
    #     self, project: str | None, query: str, budget_tokens: int
    # ) -> list[Memory]:
    #     """Facts relevant to `query` that are superseded/invalidated/no longer
    #     current (the complement of recall), most recent first."""
    #
    # async def recall(self, project, query, budget_tokens, entities: list[str] | None = None)
    #     An arm whose `recall` declares an `entities` parameter receives the entities
    #     (named in the request or extracted from the query) to recall around; the
    #     gateway inspects the signature and omits the kwarg for other arms.
    #
    # async def recall(self, project, query, budget_tokens, strict_project: bool = False)
    #     An arm whose `recall` declares a `strict_project` parameter returns only the
    #     project's own items (no global ones) when it is True; the gateway finds it by
    #     signature inspection and skips arms that lack it for strict-project requests.
    #
    # async def recall(self, project, query, budget_tokens, user: str | None = None)
    #     An arm whose `recall`/`history` declares a `user` parameter reads only that
    #     user's scopes (None = the owner). The gateway passes it when set and refuses
    #     to query an arm without it on behalf of a non-owner user.
    #
    # async def provenance(self, memories: list[Memory]) -> dict[str, str]
    #     Maps the id of each recalled memory written by a sandbox (IngestItem.origin ==
    #     "sandbox") to its sandbox session; other memories are left out. The gateway
    #     calls it after owner recalls and sets Memory.sandbox_session from the result.
    #
    # async def source(self, memory_id: str) -> SourceRecord | None:
    #     """Raw input text the fact `memory_id` was extracted from, or None."""
