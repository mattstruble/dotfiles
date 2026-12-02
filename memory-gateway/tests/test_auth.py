import asyncio
import hashlib
import re
import sqlite3
from pathlib import Path

import httpx
import pytest
from pydantic import ValidationError

from memory_gateway.app import create_app
from memory_gateway.config import Config, TokenConfig
from memory_gateway.gateway import SCOPED_INGEST_SKIP, UNLOADED_ARM_SKIP, Gateway

from .conftest import FakeArm, make_item
from .test_gateway import wait_for

SANDBOX = "sandbox-secret"
MAC = "mac-secret"


def sha(t):
    return hashlib.sha256(t.encode()).hexdigest()


def hdr(t):
    return {"Authorization": f"Bearer {t}"}


class ProjectArm(FakeArm):
    """Records the project filter and strictness each recall received."""

    project_scoped_ingest = True

    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.recall_projects = []
        self.recall_strict = []
        self.recall_users = []

    async def recall(self, project, query, budget_tokens, strict_project=False, user=None):
        self.recall_projects.append(project)
        self.recall_strict.append(strict_project)
        self.recall_users.append(user)
        return await super().recall(project, query, budget_tokens)


class LenientArm(FakeArm):
    """Cannot enforce a strict project scope (like the wiki arm)."""


@pytest.fixture
def arms():
    return {"a": ProjectArm("a"), "lenient": LenientArm("lenient")}


@pytest.fixture
async def env(tmp_path, arms):
    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5, label_timeout_s=0.05,
        tokens=[
            TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="p1", session="sbx-1"),
            TokenConfig(token_sha256=sha(MAC)),
        ],
    )
    arm = arms["a"]
    g = Gateway(
        cfg, tmp_path, arms=arms,
        poll_interval_s=0.02, backoff_base_s=0.05,
    )
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            yield c, arm


INGEST = {"source": "session", "timestamp": "2025-01-01T00:00:00Z", "text": "x"}
RECALL = {"query": "q", "budget_tokens": 100}


async def test_missing_or_unknown_token_is_401(env):
    c, _ = env
    assert (await c.post("/recall", json={"project": "p1", **RECALL})).status_code == 401
    assert (await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr("nope"))).status_code == 401
    assert (await c.get("/health")).status_code == 200


async def test_bound_token_recall_is_forced_to_its_project(env):
    c, arm = env
    r = await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr(SANDBOX))
    assert r.status_code == 200 and arm.recall_projects == ["p1"]
    for body in ({"project": "p2", **RECALL}, {"project": None, **RECALL}, RECALL):
        assert (await c.post("/recall", json=body, headers=hdr(SANDBOX))).status_code == 403
        assert (await c.post("/history", json=body, headers=hdr(SANDBOX))).status_code == 403
    assert arm.recall_projects == ["p1"]


async def test_sandbox_recall_is_strict_and_skips_arms_that_cannot_enforce_it(env):
    c, arm = env
    r = await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr(SANDBOX))
    assert r.status_code == 200
    assert "lenient" not in r.json()["results"]
    assert "strict project scope" in r.json()["errors"]["lenient"]
    assert arm.recall_strict == [True]


async def test_bound_token_cannot_forget_restore_or_source(env):
    c, _ = env
    for path, body in (
        ("/forget", {"project": "p1", "text": "t", "reason": "r"}),
        ("/restore", {"arm": "a", "memory_ids": ["a-0"]}),
        ("/source", {"arm": "a", "memory_id": "a-0"}),
    ):
        assert (await c.post(path, json=body, headers=hdr(SANDBOX))).status_code == 403
        assert (await c.post(path, json=body, headers=hdr(MAC))).status_code != 403


async def test_bound_token_writes_carry_server_session_and_project(env):
    c, arm = env
    r = await c.post(
        "/ingest", headers=hdr(SANDBOX),
        json={"project": "p1", "session_id": "spoofed", "doc_id": "d", **INGEST},
    )
    assert r.status_code == 202
    r = await c.post("/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST})
    assert r.status_code == 202
    for body in ({"project": "p2", **INGEST}, INGEST):
        assert (await c.post("/ingest", headers=hdr(SANDBOX), json=body)).status_code == 403
    await wait_for(lambda: len(arm.ingested) == 2)
    assert {i.session_id for i in arm.ingested} == {"sbx-1"}
    assert {i.project for i in arm.ingested} == {"p1"}
    assert arm.ingested[0].doc_id == "sbx-1:d"


async def test_duplicate_arms_rejected_and_later_ingest_succeeds(env):
    c, arm = env
    r = await c.post(
        "/ingest", headers=hdr(MAC),
        json={"project": "p2", "session_id": "m", "arms": ["a", "a"], **INGEST},
    )
    assert r.status_code == 422 and "duplicate" in r.json()["detail"]
    r = await c.post(
        "/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST}
    )
    assert r.status_code == 202
    await wait_for(lambda: len(arm.ingested) == 1)


async def test_unbound_token_behaves_as_before(env):
    c, arm = env
    r = await c.post(
        "/ingest", headers=hdr(MAC),
        json={"project": "p2", "session_id": "mine", "doc_id": "d", **INGEST},
    )
    assert r.status_code == 202
    assert (await c.post("/ingest", headers=hdr(MAC), json={"project": "p2", **INGEST})).status_code == 422
    await wait_for(lambda: len(arm.ingested) == 1)
    assert (arm.ingested[0].session_id, arm.ingested[0].doc_id) == ("mine", "d")
    for p in ("p2", None):
        assert (await c.post("/recall", json={"project": p, **RECALL}, headers=hdr(MAC))).status_code == 200
    assert arm.recall_projects == ["p2", None] and arm.recall_strict == [False, False]
    r = await c.post("/recall", json={"project": "p2", **RECALL}, headers=hdr(MAC))
    assert "lenient" in r.json()["results"] and r.json()["errors"] == {}
    r = await c.post("/forget", json={"project": "p2", "text": "t", "reason": "r"}, headers=hdr(MAC))
    assert r.status_code == 200


async def test_no_tokens_configured_leaves_api_open(config, tmp_path):
    arm = ProjectArm("a")
    g = Gateway(config, tmp_path, arms={"a": arm}, poll_interval_s=0.02)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            assert (await c.post("/recall", json={"project": None, **RECALL})).status_code == 200
            r = await c.post("/forget", json={"project": "p", "text": "t", "reason": "r"})
            assert r.status_code == 200


ALICE = "alice-secret"


@pytest.fixture
async def user_env(tmp_path, arms):
    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5, owner_user="me",
        tokens=[
            TokenConfig(token_sha256=sha(ALICE), kind="sandbox", user="alice", project="p1", session="a-1"),
            TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="p1", session="sbx-1"),
            TokenConfig(token_sha256=sha(MAC)),
        ],
    )
    g = Gateway(cfg, tmp_path, arms=arms, poll_interval_s=0.02, backoff_base_s=0.05)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            yield c, arms["a"]


async def test_tokens_carry_their_user_to_writes_and_recalls(user_env):
    c, arm = user_env
    for token in (ALICE, SANDBOX):
        r = await c.post("/ingest", headers=hdr(token), json={"project": "p1", **INGEST})
        assert r.status_code == 202
        assert (await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr(token))).status_code == 200
    r = await c.post("/ingest", headers=hdr(MAC), json={"project": "p2", "session_id": "m", **INGEST})
    assert r.status_code == 202
    assert (await c.post("/recall", json={"project": "p2", **RECALL}, headers=hdr(MAC))).status_code == 200
    await wait_for(lambda: len(arm.ingested) == 3)
    # a sandbox token without a user, and unbound tokens, are the owner
    assert sorted(i.user for i in arm.ingested) == ["alice", "me", "me"]
    assert arm.recall_users == ["alice", "me", "me"]


async def test_non_owner_reads_skip_arms_that_cannot_scope_to_a_user(config, tmp_path):
    arms = {"a": ProjectArm("a"), "lenient": LenientArm("lenient")}
    g = Gateway(config, tmp_path, arms=arms)
    other = await g.recall("p", "q", 100, None, user="alice")
    assert "lenient" not in other["results"] and "scope reads to a user" in other["errors"]["lenient"]
    assert "a" in other["results"] and arms["a"].recall_users == ["alice"]
    for user in (None, config.owner_user):
        mine = await g.recall("p", "q", 100, None, user=user)
        assert "lenient" in mine["results"] and mine["errors"] == {}


@pytest.mark.parametrize("project", ["a.b", "a b", "global", "user__x__p", "café"])
def test_binding_with_non_canonical_or_reserved_project_is_rejected_at_load(project):
    with pytest.raises(ValidationError):
        Config(tokens=[TokenConfig(token_sha256="a", kind="sandbox", project=project, session="s")])


@pytest.mark.parametrize("user", ["a__b", "a_", "a b", "x/y"])
def test_binding_with_invalid_user_is_rejected_at_load(user):
    with pytest.raises(ValidationError):
        Config(tokens=[
            TokenConfig(token_sha256="a", kind="sandbox", user=user, project="p", session="s")
        ])


def test_user_requires_a_sandbox_token():
    with pytest.raises(ValidationError):
        TokenConfig(token_sha256="a", user="alice")


async def test_unbound_token_accepts_non_canonical_projects(env):
    c, arm = env
    for project in ("ml.demo-bot", "ml.agent", "global"):
        r = await c.post("/ingest", json={"project": project, "session_id": "m", **INGEST}, headers=hdr(MAC))
        assert r.status_code == 202
        for path in ("/recall", "/history"):
            assert (await c.post(path, json={"project": project, **RECALL}, headers=hdr(MAC))).status_code == 200
    await wait_for(lambda: len(arm.ingested) == 3)
    assert sorted(i.project for i in arm.ingested) == ["global", "ml.agent", "ml.demo-bot"]
    assert arm.recall_projects == ["ml.demo-bot", "ml.agent", "global"]


async def test_sandbox_token_cannot_reach_a_non_canonical_project(env):
    c, arm = env  # a binding with such a project cannot exist; other projects are 403
    r = await c.post("/ingest", json={"project": "a.b", **INGEST}, headers=hdr(SANDBOX))
    assert r.status_code == 403
    assert (await c.post("/recall", json={"project": "a.b", **RECALL}, headers=hdr(SANDBOX))).status_code == 403
    assert arm.ingested == [] and arm.recall_projects == []


async def test_no_token_mode_accepts_non_canonical_projects(tmp_path, arms):
    g = Gateway(Config(state_dir=str(tmp_path), arm_timeout_s=0.5), tmp_path, arms=arms,
                poll_interval_s=0.02, backoff_base_s=0.05)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            r = await c.post("/ingest", json={"project": "ml.demo-bot", "session_id": "m", **INGEST})
            assert r.status_code == 202
            r = await c.post("/recall", json={"project": "ml.demo-bot", **RECALL})
            assert r.status_code == 200
            await wait_for(lambda: len(arms["a"].ingested) == 1)
    assert arms["a"].ingested[0].project == "ml.demo-bot"


async def test_owner_item_queued_before_the_change_is_delivered_with_the_owner_mapping(tmp_path):
    """Payloads from before user binding have a dotted project and no `user`; the arm maps
    them like the owner's other items instead of raising and retrying for 24 hours."""
    from memory_gateway.arms.cognee import dataset_name
    from memory_gateway.arms.graphiti import group_id_for

    class MappingArm(FakeArm):
        project_scoped_ingest = True

        async def ingest(self, item):
            self.ingested.append((group_id_for(item.project, item.user), dataset_name(item.project, item.user)))

    cfg = Config(state_dir=str(tmp_path), arm_timeout_s=0.5)
    arm = MappingArm("a")
    g = Gateway(cfg, tmp_path, arms={"a": arm}, poll_interval_s=0.02, backoff_base_s=0.05)
    g.queue.enqueue(make_item(), ["a"])
    g.queue._db.execute(
        "UPDATE items SET payload = json_remove(json_set(payload, '$.project', 'ml.demo-bot'), '$.user')"
    )
    await g.startup()
    try:
        await wait_for(lambda: len(arm.ingested) == 1)
        assert g.queue.failed() == 0
    finally:
        await g.shutdown()
    assert arm.ingested == [("ml_demo-bot", "project_ml_demo-bot")]


def test_gateway_enables_only_graphiti_without_config(tmp_path):
    assert Config().arms == ["graphiti"]
    assert Gateway(Config(state_dir=str(tmp_path)), tmp_path).enabled == ["graphiti"]


async def test_sandbox_skips_the_hindsight_arm(tmp_path):
    from memory_gateway.arms.hindsight import HindsightArm

    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5,
        tokens=[TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="p1", session="s")],
    )
    arms = {"a": ProjectArm("a"), "hindsight": HindsightArm(cfg, tmp_path)}
    g = Gateway(cfg, tmp_path, arms=arms, poll_interval_s=0.02)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            r = await c.post("/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST})
            assert r.status_code == 202 and list(r.json()["skipped_arms"]) == ["hindsight"]
            r = await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr(SANDBOX))
            assert "hindsight" not in r.json()["results"]
            assert "strict project scope" in r.json()["errors"]["hindsight"]
            assert "a" in r.json()["results"]


def test_token_file_is_hashed(tmp_path):
    f = tmp_path / "tok"
    f.write_text(SANDBOX + "\n")
    t = TokenConfig(token_file=str(f), kind="sandbox", project="p", session="s")
    assert t.digest() == sha(SANDBOX)


@pytest.mark.parametrize("kw", [
    {},  # no token source
    {"token_sha256": "a", "token_file": "b"},
    {"token_sha256": "a", "kind": "sandbox", "project": "p"},  # no session
    {"token_sha256": "a", "project": "p", "session": "s"},  # binding without kind
])
def test_invalid_token_config(kw):
    with pytest.raises(ValidationError):
        TokenConfig(**kw)


def test_journal_supports_excluding_a_session_and_rebuilding(config, tmp_path):
    """The README recipe: filter queue.sqlite `items` by session_id into a fresh journal."""
    g = Gateway(config, tmp_path, arms={"a": FakeArm("a")})
    g.ingest(make_item("keep", session="good"))
    g.ingest(make_item("drop", session="sbx-1"))
    g.queue.close()
    db = sqlite3.connect(tmp_path / "queue.sqlite")
    dropped = db.execute(
        "SELECT json_extract(payload, '$.text') FROM items "
        "WHERE json_extract(payload, '$.session_id') = 'sbx-1'"
    ).fetchall()
    assert dropped == [("drop",)]
    kept = db.execute(
        "SELECT json_extract(payload, '$.text') FROM items "
        "WHERE json_extract(payload, '$.session_id') <> 'sbx-1' ORDER BY id"
    ).fetchall()
    assert kept == [("keep",)]


def test_sandbox_ingest_uses_distinct_skip_reason_for_unloaded_arm(config, tmp_path):
    class Lenient(FakeArm):
        project_scoped_ingest = False

    class Scoped(FakeArm):
        project_scoped_ingest = True

    g = Gateway(config, tmp_path, arms={"a": Scoped("a"), "lenient": Lenient("lenient")})
    g.enabled = ["a", "lenient", "broken"]
    g.load_errors["broken"] = "ImportError: boom"
    _, skipped = g.ingest_checked(make_item("x"), project_scoped=True)
    assert skipped == {"lenient": SCOPED_INGEST_SKIP, "broken": UNLOADED_ARM_SKIP}
    assert UNLOADED_ARM_SKIP != SCOPED_INGEST_SKIP
    g.queue.close()
    db = sqlite3.connect(tmp_path / "queue.sqlite")
    rows = db.execute("SELECT arm, status, last_error FROM deliveries ORDER BY arm").fetchall()
    assert rows == [
        ("a", "pending", None),
        ("broken", "skipped", UNLOADED_ARM_SKIP),
        ("lenient", "skipped", SCOPED_INGEST_SKIP),
    ]


def test_rebuild_recipe_keeps_sandbox_skips_and_original_targets(config, tmp_path):
    """Runs the README recipe's SQL against real journals."""
    class Scoped(FakeArm):
        project_scoped_ingest = True

    class Lenient(FakeArm):
        project_scoped_ingest = False

    old, new = tmp_path / "old", tmp_path / "new"
    old.mkdir()
    new.mkdir()
    arms = {"hindsight": Scoped("hindsight"), "wiki": Lenient("wiki")}
    g = Gateway(config, old, arms=arms)
    g.ingest(make_item("drop1", session="sbx-42"))
    g.ingest(make_item("keep1", session="good"))
    g.ingest(make_item("drop2", session="sbx-42"))
    g.ingest(make_item("keep-hs-only", session="good"), arms=["hindsight"])
    g.ingest(make_item("sandbox-other", session="sbx-7"), project_scoped=True)
    g.queue.close()
    Gateway(config, new, arms={}).queue.close()

    readme = (Path(__file__).parent.parent / "README.md").read_text()
    sql = re.search(r'sqlite3 new/queue.sqlite "(.*?)"', readme, re.S).group(1)
    sql = sql.replace("old/queue.sqlite", str(old / "queue.sqlite"))
    db = sqlite3.connect(new / "queue.sqlite")
    db.executescript(sql)
    db.commit()
    got = db.execute(
        "SELECT json_extract(i.payload,'$.text'), d.arm FROM deliveries d "
        "JOIN items i ON i.id = d.item_id ORDER BY i.id, d.arm"
    ).fetchall()
    assert got == [
        ("keep1", "hindsight"), ("keep1", "wiki"),
        ("keep-hs-only", "hindsight"),
        ("sandbox-other", "hindsight"),
    ]
    assert db.execute("SELECT count(*) FROM items").fetchone() == (3,)


async def test_sandbox_ingest_skips_arms_without_project_scoped_ingest(env, arms, tmp_path):
    c, arm = env
    r = await c.post("/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST})
    assert r.status_code == 202
    assert list(r.json()["skipped_arms"]) == ["lenient"]
    await wait_for(lambda: len(arm.ingested) == 1)
    # an explicit request for the unscoped arm is skipped too
    r = await c.post(
        "/ingest", headers=hdr(SANDBOX), json={"project": "p1", "arms": ["lenient"], **INGEST}
    )
    assert r.status_code == 202 and list(r.json()["skipped_arms"]) == ["lenient"]
    await asyncio.sleep(0.2)
    assert arms["lenient"].ingested == [] and len(arm.ingested) == 1
    db = sqlite3.connect(tmp_path / "queue.sqlite")
    rows = db.execute("SELECT item_id, arm, status, last_error FROM deliveries ORDER BY item_id").fetchall()
    assert [(a, s) for _, a, s, _ in rows] == [("a", "done"), ("lenient", "skipped"), ("lenient", "skipped")]
    assert all(e for _, _, s, e in rows if s == "skipped")


async def test_unbound_ingest_reaches_every_arm(env, arms):
    c, arm = env
    r = await c.post("/ingest", headers=hdr(MAC), json={"project": "p2", "session_id": "m", **INGEST})
    assert r.status_code == 202 and "skipped_arms" not in r.json()
    await wait_for(lambda: len(arm.ingested) == 1 and len(arms["lenient"].ingested) == 1)


# --- review of sandbox-written memory -------------------------------------------------

REVIEW_PATHS = (
    ("get", "/sandbox/items?project=p1", None),
    ("post", "/sandbox/revoke-item", {"item_id": 1}),
    ("post", "/sandbox/revoke-session", {"session_id": "sbx-1"}),
)


async def _sandbox_write(c, arm, text, n):
    r = await c.post(
        "/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST, "text": text}
    )
    assert r.status_code == 202
    await wait_for(lambda: len(arm.ingested) == n)
    return r.json()["id"]


async def _wait_done(tmp_path, n):
    def done():
        with sqlite3.connect(tmp_path / "queue.sqlite") as db:
            return db.execute(
                "SELECT COUNT(*) FROM deliveries WHERE status='done'"
            ).fetchone()[0] >= n
    await wait_for(done)


async def test_review_routes_reject_sandbox_tokens_and_unauthenticated(env):
    c, _ = env
    for method, path, body in REVIEW_PATHS:
        kw = {"json": body} if body else {}
        assert (await getattr(c, method)(path, headers=hdr(SANDBOX), **kw)).status_code == 403
        assert (await getattr(c, method)(path, **kw)).status_code == 401


async def test_review_lists_sandbox_items_newest_first_with_session(env):
    c, arm = env
    first = await _sandbox_write(c, arm, "first", 1)
    await c.post("/ingest", headers=hdr(MAC), json={"project": "p1", "session_id": "mac", **INGEST})
    await c.post(  # a client-supplied origin must not make an owner write look sandboxed
        "/ingest", headers=hdr(MAC),
        json={"project": "p1", "session_id": "mac", "origin": "sandbox", **INGEST},
    )
    second = await _sandbox_write(c, arm, "second", 4)
    await c.post("/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST, "text": "other"})

    r = await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))

    assert r.status_code == 200
    items = r.json()["items"]
    assert [i["text"] for i in items] == ["other", "second", "first"]
    assert items[1]["id"] == second and items[2]["id"] == first
    assert {i["session_id"] for i in items} == {"sbx-1"} and items[0]["created"]
    assert (await c.get("/sandbox/items", params={"project": "p2"}, headers=hdr(MAC))).json() == {"items": []}
    r = await c.get("/sandbox/items", params={"project": "p1", "limit": 1}, headers=hdr(MAC))
    assert [i["text"] for i in r.json()["items"]] == ["other"]
    assert (await c.get("/sandbox/items", params={"limit": 0}, headers=hdr(MAC))).status_code == 422


async def test_review_matches_owner_dotted_project_to_canonical_sandbox_binding(tmp_path, arms):
    # a sandbox must bind a canonical name; the owner's recalls of the dotted repo name
    # read the same scope, so review of that dotted name must list the sandbox's writes
    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5,
        tokens=[
            TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="ml_demo-bot", session="sbx-1"),
            TokenConfig(token_sha256=sha(MAC)),
        ],
    )
    g = Gateway(cfg, tmp_path, arms=arms, poll_interval_s=0.02, backoff_base_s=0.05)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            r = await c.post("/ingest", headers=hdr(SANDBOX), json={"project": "ml_demo-bot", **INGEST, "text": "w"})
            assert r.status_code == 202
            await wait_for(lambda: len(arms["a"].ingested) == 1)

            for name in ("ml.demo-bot", "ml_demo-bot"):
                r = await c.get("/sandbox/items", params={"project": name}, headers=hdr(MAC))
                assert [i["text"] for i in r.json()["items"]] == ["w"], name
            r = await c.get("/sandbox/items", params={"project": "ml.other"}, headers=hdr(MAC))
            assert r.json() == {"items": []}
            assert (await c.get("/sandbox/items", headers=hdr(MAC))).json() == {"items": []}


async def test_revoke_item_supersedes_through_arms_and_journals_it(env, tmp_path):
    c, arm = env
    forgotten = []

    async def forget(project, text, reason):
        forgotten.append((project, text, reason))
        return ["a-0"]

    arm.forget = forget
    keep = await _sandbox_write(c, arm, "keep me", 1)
    gone = await _sandbox_write(c, arm, "drop me", 2)
    await _wait_done(tmp_path, 2)

    r = await c.post(
        "/sandbox/revoke-item", json={"item_id": gone, "reason": "wrong"}, headers=hdr(MAC)
    )

    assert r.status_code == 200
    assert r.json() == {"revoked": [gone], "pending": [], "arms": {"a": ["a-0"]}}
    assert forgotten == [("p1", "drop me", "wrong")]
    listed = (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json()
    assert [i["id"] for i in listed["items"]] == [keep]
    with sqlite3.connect(tmp_path / "queue.sqlite") as db:
        assert db.execute("SELECT item_id, reason FROM revocations").fetchall() == [(gone, "wrong")]
    missing = await c.post("/sandbox/revoke-item", json={"item_id": 999}, headers=hdr(MAC))
    assert missing.status_code == 404
    owner_item = (await c.post(
        "/ingest", headers=hdr(MAC), json={"project": "p1", "session_id": "m", **INGEST}
    )).json()["id"]
    assert (await c.post(
        "/sandbox/revoke-item", json={"item_id": owner_item}, headers=hdr(MAC)
    )).status_code == 404


async def test_revoke_session_revokes_all_its_items_and_skips_undelivered(env, tmp_path):
    c, arm = env
    forgotten = []

    async def forget(project, text, reason):
        forgotten.append(text)
        return []

    arm.forget = forget
    for i, text in enumerate(("one", "two"), 1):
        await _sandbox_write(c, arm, text, i)
    await _wait_done(tmp_path, 2)
    arm.fail_ingest = 10**6  # the third item stays undelivered
    third = (await c.post(
        "/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST, "text": "three"}
    )).json()["id"]
    await asyncio.sleep(0.1)

    r = await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))

    assert r.status_code == 200 and len(r.json()["revoked"]) == 3
    assert sorted(forgotten) == ["one", "two"]  # no arm holds the third
    assert (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json() == {"items": []}
    with sqlite3.connect(tmp_path / "queue.sqlite") as db:
        assert db.execute("SELECT COUNT(*) FROM revocations").fetchone()[0] == 3
        assert db.execute(
            "SELECT status, last_error FROM deliveries WHERE item_id=? AND arm='a'", (third,)
        ).fetchall() == [("skipped", "revoked")]
    assert (await c.post(
        "/sandbox/revoke-session", json={"session_id": "nope"}, headers=hdr(MAC)
    )).status_code == 404


async def test_revoke_reports_arm_errors_as_502_but_keeps_the_revocation(env, tmp_path):
    c, arm = env

    async def forget(project, text, reason):
        raise RuntimeError("judge down")

    arm.forget = forget
    item = await _sandbox_write(c, arm, "x", 1)
    await _wait_done(tmp_path, 1)

    r = await c.post("/sandbox/revoke-item", json={"item_id": item}, headers=hdr(MAC))

    assert r.status_code == 502 and "judge down" in r.json()["detail"]["errors"]["a"]
    with sqlite3.connect(tmp_path / "queue.sqlite") as db:
        assert db.execute("SELECT item_id, settled FROM revocations").fetchall() == [(item, None)]


async def test_recall_labels_memories_the_arm_says_a_sandbox_wrote(env):
    c, arm = env

    async def provenance(memories):
        return {m.id: "sbx-9" for m in memories if m.id == "a-1"}

    arm.provenance = provenance
    r = await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr(MAC))
    got = {m["id"]: m["sandbox_session"] for m in r.json()["results"]["a"]}
    assert got == {"a-0": None, "a-1": "sbx-9", "a-2": None}
    # a sandbox caller recalls strictly inside its own project: no labelling
    r = await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr(SANDBOX))
    assert {m["sandbox_session"] for m in r.json()["results"]["a"]} == {None}

    async def broken(memories):
        raise RuntimeError("no")

    arm.provenance = broken
    r = await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr(MAC))
    assert r.status_code == 200 and len(r.json()["results"]["a"]) == 3


async def test_slow_label_hook_leaves_memories_unlabelled_without_failing_the_recall(env):
    c, arm = env
    # label_timeout_s is set far below arm_timeout_s in the env: only labelling is slow

    async def provenance(memories):
        await asyncio.sleep(5)
        return {m.id: "sbx-9" for m in memories}

    arm.provenance = provenance
    r = await c.post("/recall", json={"project": "p1", **RECALL}, headers=hdr(MAC))

    assert r.status_code == 200 and r.json()["errors"].get("a") is None
    assert [m["sandbox_session"] for m in r.json()["results"]["a"]] == [None] * 3


async def test_revocation_asks_arms_for_a_project_only_forget(env, tmp_path):
    c, arm = env
    calls = []

    async def forget(project, text, reason, strict_project=False):
        calls.append((project, strict_project))
        return ["a-0"]

    arm.forget = forget
    item = await _sandbox_write(c, arm, "drop me", 1)
    await _wait_done(tmp_path, 1)

    r = await c.post("/sandbox/revoke-item", json={"item_id": item}, headers=hdr(MAC))

    assert r.status_code == 200 and calls == [("p1", True)]


async def test_revoking_during_an_in_flight_delivery_supersedes_it_afterwards(env, tmp_path):
    c, arm = env
    started, release = asyncio.Event(), asyncio.Event()
    forgotten = []

    async def slow_ingest(item):
        started.set()
        await release.wait()
        arm.ingested.append(item)

    async def forget(project, text, reason):
        forgotten.append(text)
        return []

    arm.ingest, arm.forget = slow_ingest, forget
    item = (await c.post(
        "/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST, "text": "late"}
    )).json()["id"]
    await started.wait()

    r = await c.post("/sandbox/revoke-item", json={"item_id": item}, headers=hdr(MAC))
    assert r.status_code == 200 and forgotten == []  # the arm does not hold it yet
    release.set()

    await wait_for(lambda: forgotten == ["late"])
    assert (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json() == {"items": []}


async def test_revoking_during_a_failing_delivery_is_not_redelivered(env, tmp_path):
    c, arm = env
    started, release = asyncio.Event(), asyncio.Event()
    attempts = []

    async def failing_ingest(item):
        attempts.append(item)
        started.set()
        await release.wait()
        raise RuntimeError("arm down")

    arm.ingest = failing_ingest
    item = (await c.post(
        "/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST, "text": "x"}
    )).json()["id"]
    await started.wait()
    await c.post("/sandbox/revoke-item", json={"item_id": item}, headers=hdr(MAC))
    release.set()
    await asyncio.sleep(0.3)

    assert len(attempts) == 1
    with sqlite3.connect(tmp_path / "queue.sqlite") as db:
        assert db.execute(
            "SELECT status FROM deliveries WHERE item_id=? AND arm='a'", (item,)
        ).fetchall() == [("skipped",)]


async def test_partly_failed_revocation_stays_listed_until_a_retry_succeeds(env, tmp_path):
    c, arm = env
    broken = True

    async def forget(project, text, reason):
        if broken:
            raise RuntimeError("judge down")
        return ["a-0"]

    arm.forget = forget
    item = await _sandbox_write(c, arm, "x", 1)
    await _wait_done(tmp_path, 1)

    assert (await c.post("/sandbox/revoke-item", json={"item_id": item}, headers=hdr(MAC))).status_code == 502
    listed = (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json()["items"]
    assert [(i["id"], i["revoked"]) for i in listed] == [(item, True)]

    broken = False
    assert (await c.post("/sandbox/revoke-item", json={"item_id": item}, headers=hdr(MAC))).status_code == 200
    assert (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json() == {"items": []}


async def test_session_revocation_serialises_forgets_on_a_slow_locked_arm(tmp_path):
    arm = ProjectArm("a")
    lock = asyncio.Lock()
    active = []

    async def forget(project, text, reason):
        async with lock:  # like graphiti: forget and ingest share one lock
            active.append(text)
            await asyncio.sleep(0.2)
        return [f"a-{text}"]

    arm.forget = forget
    # 4 forgets of 0.2 s fit the revoke budget one after another but not queued together
    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5, revoke_timeout_s=0.5,
        tokens=[
            TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="p1", session="sbx-1"),
            TokenConfig(token_sha256=sha(MAC)),
        ],
    )
    g = Gateway(cfg, tmp_path, arms={"a": arm}, poll_interval_s=0.02, backoff_base_s=0.05)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            for i, text in enumerate(("one", "two", "three", "four"), 1):
                await _sandbox_write(c, arm, text, i)
            await _wait_done(tmp_path, 4)

            r = await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))

            assert r.status_code == 200, r.text
            assert "errors" not in r.json()
            assert sorted(active) == ["four", "one", "three", "two"]
            assert len(r.json()["arms"]["a"]) == 4
            assert (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json() == {"items": []}


async def test_late_supersede_failure_during_a_revocation_is_not_settled_over(env, tmp_path):
    c, arm = env
    started, release = asyncio.Event(), asyncio.Event()
    late_failed = asyncio.Event()

    async def ingest(item):
        if item.text == "late":
            started.set()
            await release.wait()
        arm.ingested.append(item)

    async def forget(project, text, reason):
        if text == "late":  # the late supersede of the delivery that was in flight
            late_failed.set()
            raise RuntimeError("judge down")
        # revoking "held" is still running while the in-flight delivery finishes and fails
        release.set()
        await late_failed.wait()
        await asyncio.sleep(0.05)
        return []

    arm.ingest, arm.forget = ingest, forget
    held = await _sandbox_write(c, arm, "held", 1)
    late = (await c.post(
        "/ingest", headers=hdr(SANDBOX), json={"project": "p1", **INGEST, "text": "late"}
    )).json()["id"]
    await started.wait()

    r = await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))

    assert r.status_code == 200 and sorted(r.json()["revoked"]) == [held, late]
    with sqlite3.connect(tmp_path / "queue.sqlite") as db:
        settled = dict(db.execute("SELECT item_id, settled IS NOT NULL FROM revocations").fetchall())
    assert settled == {held: 1, late: 0}
    listed = (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json()["items"]
    assert [(i["id"], i["revoked"]) for i in listed] == [(late, True)]


async def test_revocation_gives_up_on_a_hung_arm_after_one_timeout(tmp_path):
    arm = ProjectArm("a")
    calls = []

    async def forget(project, text, reason):
        calls.append(text)
        await asyncio.sleep(30)

    arm.forget = forget
    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5, revoke_timeout_s=0.1,
        tokens=[
            TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="p1", session="sbx-1"),
            TokenConfig(token_sha256=sha(MAC)),
        ],
    )
    g = Gateway(cfg, tmp_path, arms={"a": arm}, poll_interval_s=0.02, backoff_base_s=0.05)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            for i, text in enumerate(("one", "two", "three"), 1):
                await _sandbox_write(c, arm, text, i)
            await _wait_done(tmp_path, 3)

            r = await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))

            assert r.status_code == 502
            assert calls == ["one"]  # the other two were not tried against the hung arm
            listed = (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json()["items"]
            assert len(listed) == 3 and all(i["revoked"] for i in listed)


async def test_revocation_returns_before_its_deadline_with_pending_items(tmp_path):
    arm = ProjectArm("a")
    calls = []

    async def forget(project, text, reason):
        calls.append(text)
        if text == "slow":
            await asyncio.sleep(30)
        return [f"a-{text}"]

    arm.forget = forget
    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5, revoke_timeout_s=30, revoke_deadline_s=0.3,
        tokens=[
            TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="p1", session="sbx-1"),
            TokenConfig(token_sha256=sha(MAC)),
        ],
    )
    g = Gateway(cfg, tmp_path, arms={"a": arm}, poll_interval_s=0.02, backoff_base_s=0.05)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            ids = [await _sandbox_write(c, arm, t, i) for i, t in enumerate(("fast", "slow", "after"), 1)]
            await _wait_done(tmp_path, 3)

            started = asyncio.get_running_loop().time()
            r = await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))

            assert asyncio.get_running_loop().time() - started < 5
            assert r.status_code == 200, r.text
            body = r.json()
            assert body["revoked"] == [ids[0]] and body["pending"] == ids[1:]
            assert body["arms"] == {"a": ["a-fast"]} and "errors" not in body
            assert calls == ["fast", "slow"]
            listed = (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json()["items"]
            assert sorted(i["id"] for i in listed) == ids[1:] and all(i["revoked"] for i in listed)
            assert g._active_revokes == 0 and g._late_failed_at == {}


async def test_retried_session_revocation_skips_settled_items_and_finishes_the_rest(tmp_path):
    arm = ProjectArm("a")
    calls = []
    hang = {"slow": True}

    async def forget(project, text, reason):
        calls.append(text)
        if text == "slow" and hang.pop("slow", False):
            await asyncio.sleep(30)  # the first request runs into its deadline here
        return [f"a-{text}"]

    arm.forget = forget
    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5, revoke_timeout_s=30, revoke_deadline_s=0.3,
        tokens=[
            TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="p1", session="sbx-1"),
            TokenConfig(token_sha256=sha(MAC)),
        ],
    )
    g = Gateway(cfg, tmp_path, arms={"a": arm}, poll_interval_s=0.02, backoff_base_s=0.05)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            ids = [await _sandbox_write(c, arm, t, i) for i, t in enumerate(("fast", "slow", "after"), 1)]
            await _wait_done(tmp_path, 3)

            first = await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))
            assert first.status_code == 200 and first.json()["pending"] == ids[1:]
            assert calls == ["fast", "slow"]

            second = await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))

            assert second.status_code == 200, second.text
            assert second.json()["pending"] == [] and second.json()["revoked"] == ids
            assert calls == ["fast", "slow", "slow", "after"]  # "fast" was not asked again
            assert (await c.get("/sandbox/items", params={"project": "p1"}, headers=hdr(MAC))).json() == {"items": []}


async def test_retry_does_not_re_ask_an_arm_that_confirmed_while_another_did_not(tmp_path):
    a, b = ProjectArm("a"), ProjectArm("b")
    calls = []
    fail_b = {"on": True}

    async def forget_a(project, text, reason):
        calls.append(("a", text))
        return []

    async def forget_b(project, text, reason):
        calls.append(("b", text))
        if fail_b["on"]:
            raise RuntimeError("down")
        return []

    a.forget, b.forget = forget_a, forget_b
    cfg = Config(
        state_dir=str(tmp_path), arm_timeout_s=0.5, revoke_timeout_s=5,
        tokens=[
            TokenConfig(token_sha256=sha(SANDBOX), kind="sandbox", project="p1", session="sbx-1"),
            TokenConfig(token_sha256=sha(MAC)),
        ],
    )
    g = Gateway(cfg, tmp_path, arms={"a": a, "b": b}, poll_interval_s=0.02, backoff_base_s=0.05)
    app = create_app(g)
    async with app.router.lifespan_context(app):
        async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://t") as c:
            await _sandbox_write(c, a, "one", 1)
            await _wait_done(tmp_path, 2)

            assert (await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))).status_code == 502
            fail_b["on"] = False
            assert (await c.post("/sandbox/revoke-session", json={"session_id": "sbx-1"}, headers=hdr(MAC))).status_code == 200

            assert calls == [("a", "one"), ("b", "one"), ("b", "one")]


def test_revoke_deadline_must_be_positive_and_below_the_client_timeout(tmp_path):
    for bad in (0, -1, 60, 120):
        with pytest.raises(ValidationError):
            Config(state_dir=str(tmp_path), revoke_deadline_s=bad)
    assert Config(state_dir=str(tmp_path), revoke_deadline_s=0.5).revoke_deadline_s == 0.5


def test_duplicate_token_digests_fail_startup(tmp_path):
    cfg = Config(
        state_dir=str(tmp_path),
        tokens=[
            TokenConfig(token_sha256=sha(MAC)),
            TokenConfig(token_sha256=sha(MAC).upper(), kind="sandbox", project="p1", session="s"),
        ],
    )
    g = Gateway(cfg, tmp_path, arms={"a": FakeArm("a")})
    with pytest.raises(ValueError, match="share one digest"):
        create_app(g)
