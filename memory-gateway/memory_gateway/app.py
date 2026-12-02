import hashlib
import hmac
from contextlib import asynccontextmanager
from dataclasses import dataclass
from datetime import datetime
from typing import Literal

from fastapi import Depends, FastAPI, HTTPException, Request
from pydantic import BaseModel

from .arms.base import IngestItem
from .gateway import Gateway, _memory_json
from .scope import scope_name


class IngestRequest(BaseModel):
    project: str | None = None
    session_id: str | None = None
    source: Literal["session", "seed", "retain"]
    timestamp: datetime
    text: str
    doc_id: str | None = None
    arms: list[str] | None = None


class RecallRequest(BaseModel):
    project: str | None = None
    query: str
    budget_tokens: int
    arms: list[str] | None = None


class EntityRecallRequest(RecallRequest):
    entities: list[str] | None = None
    entity_aware: bool = False


class SourceRequest(BaseModel):
    arm: str
    memory_id: str


class ForgetRequest(BaseModel):
    project: str | None = None
    text: str
    reason: str


class RestoreRequest(BaseModel):
    arm: str
    memory_ids: list[str]


class RevokeItemRequest(BaseModel):
    item_id: int
    reason: str = "revoked in sandbox review"


class RevokeSessionRequest(BaseModel):
    session_id: str
    reason: str = "revoked in sandbox review"


@dataclass(frozen=True)
class Principal:
    """Who is calling. ``user`` is always set; ``project``/``session`` only for sandbox
    tokens. Unbound tokens (and the no-token legacy mode) act as the owner user."""

    user: str
    project: str | None = None
    session: str | None = None
    sandbox: bool = False


def _bearer(request: Request) -> str | None:
    value = request.headers.get("authorization", "")
    scheme, _, token = value.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        return None
    return token.strip()


def create_app(gateway: Gateway) -> FastAPI:
    # digest -> principal, resolved once; token values are never stored or logged.
    owner = gateway.config.owner_user
    bindings: list[tuple[str, Principal]] = []
    for t in gateway.config.tokens:
        p = (
            Principal(t.user or owner, t.project, t.session, True)
            if t.kind == "sandbox"
            else Principal(owner)
        )
        digest = t.digest()
        if any(d == digest for d, _ in bindings):
            # first-match lookup would silently shadow one of the two principals
            raise ValueError("two configured tokens share one digest; each token must be unique")
        bindings.append((digest, p))

    def principal(request: Request) -> Principal:
        """No tokens configured: auth is off and every caller is unbound (legacy
        behaviour). Tokens configured: a matching bearer token is required."""
        if not bindings:
            return Principal(owner)
        token = _bearer(request)
        if token is not None:
            digest = hashlib.sha256(token.encode()).hexdigest()
            found = None
            for d, p in bindings:  # no early exit: constant work per request
                if hmac.compare_digest(d, digest):
                    found = p
            if found is not None:
                return found
        raise HTTPException(401, "invalid or missing bearer token",
                            headers={"WWW-Authenticate": "Bearer"})

    def operator_only(who: Principal = Depends(principal)) -> Principal:
        if who.sandbox:
            raise HTTPException(403, "not permitted for sandbox tokens")
        return who

    def scoped_project(who: Principal, requested: str | None) -> str | None:
        if who.sandbox:
            if requested is None:
                raise HTTPException(403, "sandbox tokens must name their project")
            if requested != who.project:
                raise HTTPException(403, "project not permitted for this token")
        try:  # non-owner names are never sanitised: reject here, not in the queue
            scope_name(who.user, requested, owner)
        except ValueError as e:
            raise HTTPException(422, str(e)) from e
        return requested

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        await gateway.startup()
        yield
        await gateway.shutdown()

    app = FastAPI(title="memory-gateway", lifespan=lifespan)

    @app.get("/health")
    async def health():
        return await gateway.health()

    @app.post("/ingest", status_code=202)
    async def ingest(req: IngestRequest, who: Principal = Depends(principal)):
        fields = req.model_dump(exclude={"arms"})
        fields["user"] = who.user
        fields["project"] = scoped_project(who, req.project)
        if who.sandbox:
            # the client's session_id is ignored; doc_id is namespaced so a sandbox
            # cannot overwrite another document by id
            fields["session_id"] = who.session
            fields["origin"] = "sandbox"
            if req.doc_id is not None:
                fields["doc_id"] = f"{who.session}:{req.doc_id}"
        elif req.session_id is None:
            raise HTTPException(422, "session_id is required")
        if req.arms is not None:
            bad = [a for a in req.arms if a not in gateway.enabled]
            dupes = sorted({a for a in req.arms if req.arms.count(a) > 1})
            if bad or dupes or not req.arms:
                raise HTTPException(
                    422, f"unknown, duplicate or empty arms: {bad or dupes or req.arms}"
                )
        item_id, skipped = gateway.ingest_checked(
            IngestItem(**fields), req.arms, project_scoped=who.sandbox
        )
        out = {"queued": True, "id": item_id}
        if skipped:
            out["skipped_arms"] = skipped
        return out

    @app.post("/recall")
    async def recall(req: EntityRecallRequest, who: Principal = Depends(principal)):
        out = await gateway.recall(
            scoped_project(who, req.project), req.query, req.budget_tokens, req.arms,
            entities=req.entities, entity_aware=req.entity_aware, strict_project=who.sandbox,
            user=who.user,
        )
        return {
            "results": {
                arm: [_memory_json(m) for m in mems] for arm, mems in out["results"].items()
            },
            "errors": out["errors"],
        }

    @app.post("/history")
    async def history(req: RecallRequest, who: Principal = Depends(principal)):
        out = await gateway.history(
            scoped_project(who, req.project), req.query, req.budget_tokens, req.arms,
            strict_project=who.sandbox, user=who.user,
        )
        return {
            "results": {
                arm: [_memory_json(m) for m in mems] for arm, mems in out["results"].items()
            },
            "errors": out["errors"],
        }

    @app.post("/source")
    async def source(req: SourceRequest, _: Principal = Depends(operator_only)):
        return await gateway.source(req.arm, req.memory_id)

    @app.post("/forget")
    async def forget(req: ForgetRequest, _: Principal = Depends(operator_only)):
        out = await gateway.forget(req.project, req.text, req.reason)
        if out.get("errors"):
            # Non-2xx so clients that ignore `errors` still see the failure; the
            # detail keeps what the other arms did.
            raise HTTPException(502, detail=out)
        return out

    @app.post("/restore")
    async def restore(req: RestoreRequest, _: Principal = Depends(operator_only)):
        return await gateway.restore(req.arm, req.memory_ids)

    @app.get("/sandbox/items")
    async def sandbox_items(
        project: str | None = None, limit: int = 50, _: Principal = Depends(operator_only)
    ):
        """Recent unrevoked sandbox-written items of a project, newest first."""
        if not 1 <= limit <= 200:
            raise HTTPException(422, "limit must be between 1 and 200")
        return {"items": gateway.sandbox_items(project, limit)}

    def revoked_or_error(out: dict) -> dict:
        if out.get("errors"):  # journal already records it; retry re-asks the arms
            raise HTTPException(502, detail=out)
        return out

    @app.post("/sandbox/revoke-item")
    async def revoke_item(req: RevokeItemRequest, _: Principal = Depends(operator_only)):
        item = gateway.sandbox_item(req.item_id)
        if item is None:
            raise HTTPException(404, "no such sandbox item")
        return revoked_or_error(await gateway.revoke_items([item], req.reason))

    @app.post("/sandbox/revoke-session")
    async def revoke_session(req: RevokeSessionRequest, _: Principal = Depends(operator_only)):
        items = gateway.sandbox_session_items(req.session_id)
        if not items:
            raise HTTPException(404, "no sandbox items for that session")
        return revoked_or_error(await gateway.revoke_items(items, req.reason))

    return app
