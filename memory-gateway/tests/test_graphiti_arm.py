import asyncio
import os
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from memory_gateway.arms import graphiti as graphiti_mod
from memory_gateway.arms.base import IngestItem, Memory, count_tokens
from memory_gateway.arms.graphiti import (
    GraphitiArm,
    _FactCollector,
    current_only_filters,
    group_id_for,
    is_stale_plan,
    is_trivial_fact,
    rank_facts,
    recall_group_ids,
)

live = pytest.mark.skipif(
    os.environ.get("MEMORY_GATEWAY_LIVE") != "1", reason="needs MEMORY_GATEWAY_LIVE=1"
)
VEC = [1.0] + [0.0] * 383
FACT_TEA = "alice likes tea " * 3
FACT_VIM = "alice uses vim " * 3
FACT_ALEX_TEA = "alex likes tea " * 3
FACT_ALEX_VIM = "alex uses vim " * 3
T = datetime(2025, 1, 1, tzinfo=timezone.utc)


def fake_embedder():
    from graphiti_core.embedder.client import EmbedderClient

    class FakeEmbedder(EmbedderClient):
        async def create(self, input_data):
            return VEC

        async def create_batch(self, input_data_list):
            return [VEC for _ in input_data_list]

    return FakeEmbedder()


def fake_llm():
    """Real client wrapper around a dummy SDK object; never called (edges are written directly)."""
    from graphiti_core.llm_client.anthropic_client import AnthropicClient
    from graphiti_core.llm_client.config import LLMConfig

    return AnthropicClient(config=LLMConfig(model="m", small_model="m"), client=object())


def test_group_id_mapping():
    assert group_id_for("proj") == "proj"
    assert group_id_for(None) == "global"


@pytest.mark.parametrize(
    "project,group",
    [("ml.demo-bot", "ml_demo-bot"), ("a/b c", "a_b_c"), ("ml.agent", "ml_agent"), ("café", "caf_")],
)
def test_owner_group_keeps_the_sanitised_name(project, group):
    """Owner groups predate the user binding: non-canonical names map as they always did."""
    assert group_id_for(project) == group
    assert group_id_for(project, "owner") == group
    assert recall_group_ids(project) == [group, "global"]


@pytest.mark.parametrize("project", ["ml.demo-bot", "a/b c", "café", "global", "user__x__p"])
def test_other_users_projects_are_rejected_not_sanitised(project):
    with pytest.raises(ValueError):
        group_id_for(project, "alice")
    with pytest.raises(ValueError):
        recall_group_ids(project, user="alice")


def test_recall_group_ids():
    assert recall_group_ids("proj") == ["proj", "global"]
    assert recall_group_ids("my_proj-2") == ["my_proj-2", "global"]
    assert recall_group_ids(None) == ["global"]


def test_strict_recall_group_ids_exclude_global():
    assert recall_group_ids("proj", strict=True) == ["proj"]


def test_owner_groups_keep_their_names_and_other_users_are_qualified():
    assert group_id_for("proj", "owner") == group_id_for("proj") == "proj"
    assert group_id_for("proj", "me", owner="me") == "proj"
    assert group_id_for("proj", "alice") == "user__alice__proj"
    assert group_id_for(None, "alice") == "user__alice__global"
    assert recall_group_ids("proj", user="alice") == ["user__alice__proj", "user__alice__global"]
    assert recall_group_ids("proj", strict=True, user="alice") == ["user__alice__proj"]
    assert recall_group_ids(None, user="alice") == ["user__alice__global"]


def test_user_qualified_groups_cannot_collide():
    assert group_id_for("_b", "a") == "user__a___b"  # "a_"/"b" would collide; it is rejected
    for bad in ("a__b", "a_", "a b", ""):
        with pytest.raises(ValueError):
            group_id_for("p", bad)


def test_current_only_filter():
    f = current_only_filters()
    for field in (f.expired_at, f.invalid_at):
        assert len(field) == 1 and len(field[0]) == 1
        assert field[0][0].comparison_operator.name == "is_null"
    assert f.valid_at is None


class OrderKeepingReranker:
    """Scores pairs so that the incoming order is already best-first (no model download)."""

    def rerank_pairs(self, pairs):
        return [float(len(pairs) - i) for i in range(len(pairs))]


def make_arm(config, tmp_path, reranker=None):
    return GraphitiArm(
        config, tmp_path, llm_client=fake_llm(), embedder=fake_embedder(),
        reranker=reranker or OrderKeepingReranker(),
    )


async def add_edge(arm, group, fact):
    from graphiti_core.edges import EntityEdge
    from graphiti_core.nodes import EntityNode

    driver = arm._graphiti.driver.clone(group)
    a = EntityNode(name="a", group_id=group, name_embedding=VEC)
    b = EntityNode(name="b", group_id=group, name_embedding=VEC)
    e = EntityEdge(
        group_id=group,
        source_node_uuid=a.uuid,
        target_node_uuid=b.uuid,
        created_at=T,
        name="REL",
        fact=fact,
        fact_embedding=VEC,
        valid_at=T,
    )
    await a.save(driver)
    await b.save(driver)
    await e.save(driver)
    return e


async def test_start_creates_db_and_health(config, tmp_path):
    arm = make_arm(config, tmp_path)
    assert (await arm.health()).startswith("error")

    await arm.start()

    assert await arm.health() == "ok"
    assert any((tmp_path / "graphiti").iterdir())


async def test_recall_for_a_user_reads_only_that_users_groups(config, tmp_path):
    arm = make_arm(config, tmp_path)
    await arm.start()
    await add_edge(arm, "proj", "owner proj fact alice")
    await add_edge(arm, "global", "owner global fact alice")
    await add_edge(arm, "user__alice__proj", FACT_TEA)
    await add_edge(arm, "user__alice__global", FACT_VIM)
    await add_edge(arm, "user__bob__proj", "bob fact alice")

    alice = await arm.recall("proj", "alice", 10_000, user="alice")
    alice_strict = await arm.recall("proj", "alice", 10_000, user="alice", strict_project=True)
    owner = await arm.recall("proj", "alice", 10_000)
    owner_named = await arm.recall("proj", "alice", 10_000, user="owner")

    assert {m.text for m in alice} == {FACT_TEA, FACT_VIM}
    assert {m.text for m in alice_strict} == {FACT_TEA}
    assert {m.text for m in owner} == {"owner proj fact alice", "owner global fact alice"}
    assert {m.text for m in owner_named} == {m.text for m in owner}


async def test_recall_scopes_to_project_and_global(config, tmp_path):
    arm = make_arm(config, tmp_path)
    await arm.start()
    await add_edge(arm, "proj", FACT_TEA)
    await add_edge(arm, "global", FACT_VIM)
    await add_edge(arm, "other", "alice hidden fact")

    mems = await arm.recall("proj", "alice", 10_000)

    assert {m.text for m in mems} == {FACT_TEA, FACT_VIM}
    assert all(m.ts == T and m.arm == "graphiti" for m in mems)


async def test_recall_respects_budget(config, tmp_path):
    arm = make_arm(config, tmp_path)
    await arm.start()
    await add_edge(arm, "proj", FACT_TEA)
    await add_edge(arm, "proj", FACT_VIM)
    budget = count_tokens(FACT_TEA)

    mems = await arm.recall("proj", "alice", budget)

    assert len(mems) == 1 and sum(m.tokens for m in mems) <= budget


def make_forget_arm(config, tmp_path, judge):
    return GraphitiArm(
        config, tmp_path, llm_client=fake_llm(), embedder=fake_embedder(),
        reranker=OrderKeepingReranker(), forget_judge=judge,
    )


async def edge_state(arm, group, uuid):
    rows, _, _ = await arm._graphiti.driver.clone(group).execute_query(
        "MATCH ()-[e:RELATES_TO {uuid: $u}]->() "
        "RETURN e.invalid_at AS i, e.expired_at AS x",
        u=uuid,
    )
    return rows[0]["i"], rows[0]["x"]


async def test_forget_invalidates_without_deleting(config, tmp_path):
    async def judge(text, facts):
        return list(range(len(facts)))

    arm = make_forget_arm(config, tmp_path, judge)
    await arm.start()
    edge = await add_edge(arm, "proj", FACT_ALEX_TEA)

    ids = await arm.forget("proj", "alex likes tea", "test")

    assert ids == [edge.uuid]
    assert await arm.recall("proj", "alex", 10_000) == []
    invalid_at, expired_at = await edge_state(arm, "proj", edge.uuid)
    assert invalid_at and expired_at


async def test_strict_forget_searches_only_the_project_group(config, tmp_path):
    judged = []

    async def judge(text, facts):
        judged.extend(facts)
        return list(range(len(facts)))

    arm = make_forget_arm(config, tmp_path, judge)
    await arm.start()
    owned = await add_edge(arm, "proj", FACT_ALEX_TEA)
    global_edge = await add_edge(arm, "global", FACT_ALEX_VIM)
    seen = []
    real = arm._graphiti.search

    async def search(*a, **kw):
        seen.append(kw["group_ids"])
        return await real(*a, **kw)

    arm._graphiti.search = search

    assert await arm.forget("proj", "alex likes tea", "test", strict_project=True) == [owned.uuid]
    assert seen == [["proj"]] and judged == [FACT_ALEX_TEA]
    assert await edge_state(arm, "global", global_edge.uuid) == (None, None)

    seen.clear()
    await arm.forget("proj", "alex likes vim", "test")
    assert seen == [["proj", "global"]]


async def test_forget_invalidates_only_confirmed_candidates(config, tmp_path):
    seen = {}

    async def judge(text, facts):
        seen["text"], seen["facts"] = text, list(facts)
        return [i for i, f in enumerate(facts) if f == FACT_ALEX_TEA]

    arm = make_forget_arm(config, tmp_path, judge)
    await arm.start()
    tea = await add_edge(arm, "proj", FACT_ALEX_TEA)
    vim = await add_edge(arm, "proj", FACT_ALEX_VIM)

    ids = await arm.forget("proj", "alex likes tea", "test")

    assert ids == [tea.uuid]
    assert seen["text"] == "alex likes tea"
    assert set(seen["facts"]) == {FACT_ALEX_TEA, FACT_ALEX_VIM}
    assert all(await edge_state(arm, "proj", tea.uuid))
    assert await edge_state(arm, "proj", vim.uuid) == (None, None)
    assert [m.id for m in await arm.recall("proj", "alex", 10_000)] == [vim.uuid]


async def test_forget_invalidates_nothing_when_confirmation_fails(config, tmp_path):
    async def judge(text, facts):
        raise RuntimeError("bedrock down")

    arm = make_forget_arm(config, tmp_path, judge)
    await arm.start()
    edge = await add_edge(arm, "proj", FACT_ALEX_TEA)

    with pytest.raises(RuntimeError, match="bedrock down"):
        await arm.forget("proj", "alex likes tea", "test")

    assert await edge_state(arm, "proj", edge.uuid) == (None, None)
    assert [m.id for m in await arm.recall("proj", "alex", 10_000)] == [edge.uuid]


async def test_forget_invalidates_nothing_when_nothing_confirmed(config, tmp_path):
    async def judge(text, facts):
        return []

    arm = make_forget_arm(config, tmp_path, judge)
    await arm.start()
    edge = await add_edge(arm, "proj", FACT_ALEX_TEA)

    assert await arm.forget("proj", "alex likes tea", "test") == []
    assert await edge_state(arm, "proj", edge.uuid) == (None, None)


class FakeMessages:
    def __init__(self, outcome):
        self.outcome = outcome
        self.calls = []

    async def create(self, **kwargs):
        self.calls.append(kwargs)
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return SimpleNamespace(content=self.outcome)


def tool_block(matches, name="report_matches"):
    return SimpleNamespace(type="tool_use", name=name, input={"matches": matches})


async def test_default_judge_forces_tool_and_parses_indices(config, tmp_path):
    client = SimpleNamespace(messages=FakeMessages([tool_block([1, "x", True, 0])]))
    arm = GraphitiArm(config, tmp_path, forget_client=client)

    got = await arm._judge_matches("Widget is blue", ["Widget is red", "Widget is blue"])

    assert got == [1, 0]
    call = client.messages.calls[0]
    assert call["model"] == config.bedrock_model
    assert call["tool_choice"] == {"type": "tool", "name": "report_matches"}
    assert "0: Widget is red" in call["messages"][0]["content"]
    assert "1: Widget is blue" in call["messages"][0]["content"]


async def test_default_judge_raises_without_tool_output(config, tmp_path):
    client = SimpleNamespace(messages=FakeMessages([SimpleNamespace(type="text", text="hi")]))
    arm = GraphitiArm(config, tmp_path, forget_client=client)
    with pytest.raises(RuntimeError):
        await arm._judge_matches("t", ["f"])

    client = SimpleNamespace(messages=FakeMessages(ConnectionError("down")))
    arm = GraphitiArm(config, tmp_path, forget_client=client)
    with pytest.raises(ConnectionError):
        await arm._judge_matches("t", ["f"])


async def test_restore_clears_invalidation_and_returns_ids(config, tmp_path):
    async def judge(text, facts):
        return list(range(len(facts)))

    arm = make_forget_arm(config, tmp_path, judge)
    await arm.start()
    proj = await add_edge(arm, "proj", FACT_ALEX_TEA)
    glob = await add_edge(arm, "global", FACT_ALEX_VIM)
    untouched = await add_edge(arm, "proj", "alex owns gizmo " * 3)
    for uuid, group in ((proj.uuid, "proj"), (glob.uuid, "global")):
        await arm._graphiti.driver.clone(group).execute_query(
            "MATCH ()-[e:RELATES_TO {uuid: $u}]->() SET e.invalid_at = $t, e.expired_at = $t",
            u=uuid, t=T,
        )
    assert all(await edge_state(arm, "proj", proj.uuid))

    got = await arm.restore([proj.uuid, glob.uuid, "XYZ-404"])

    assert sorted(got) == sorted([proj.uuid, glob.uuid])
    assert await edge_state(arm, "proj", proj.uuid) == (None, None)
    assert await edge_state(arm, "global", glob.uuid) == (None, None)
    assert await edge_state(arm, "proj", untouched.uuid) == (None, None)
    assert {m.id for m in await arm.recall("proj", "alex", 10_000)} >= {proj.uuid, glob.uuid}


async def test_history_returns_superseded_only(config, tmp_path):
    arm = make_arm(config, tmp_path)
    await arm.start()
    old = await add_edge(arm, "proj", FACT_TEA)
    await add_edge(arm, "proj", FACT_VIM)
    await arm._graphiti.driver.clone("proj").execute_query(
        "MATCH ()-[e:RELATES_TO {uuid: $u}]->() SET e.invalid_at = $t",
        u=old.uuid,
        t=datetime(2025, 2, 3, tzinfo=timezone.utc),
    )

    got = await arm.history("proj", "alice", 10_000)

    assert [m.id for m in got] == [old.uuid]
    assert got[0].text.startswith("[superseded 2025-02-03] ") and FACT_TEA in got[0].text
    assert got[0].tokens == count_tokens(got[0].text)
    assert await arm.history("proj", "alice", 1) == []


async def test_source_returns_latest_episode(config, tmp_path):
    from graphiti_core.nodes import EpisodicNode, EpisodeType

    arm = make_arm(config, tmp_path)
    await arm.start()
    edge = await add_edge(arm, "proj", FACT_TEA)
    driver = arm._graphiti.driver.clone("proj")
    eps = []
    for day, text in [(1, "first"), (5, "second")]:
        ep = EpisodicNode(
            name=f"ep{day}",
            group_id="proj",
            source=EpisodeType.text,
            source_description="seed",
            content=text,
            valid_at=datetime(2025, 1, day, tzinfo=timezone.utc),
        )
        await ep.save(driver)
        eps.append(ep.uuid)
    await driver.execute_query(
        "MATCH ()-[e:RELATES_TO {uuid: $u}]->() SET e.episodes = $eps",
        u=edge.uuid,
        eps=eps,
    )

    rec = await arm.source(edge.uuid)

    assert rec.text == "second" and rec.source_ref == "ep5"
    assert rec.ts == datetime(2025, 1, 5, tzinfo=timezone.utc)
    assert await arm.source("missing") is None


async def test_source_none_without_episodes(config, tmp_path):
    arm = make_arm(config, tmp_path)
    await arm.start()
    edge = await add_edge(arm, "proj", FACT_TEA)
    assert await arm.source(edge.uuid) is None


@live
async def test_live_supersession(config, tmp_path):
    arm = GraphitiArm(config, tmp_path)
    await arm.start()
    episodes = [
        (1, "Alice lives in Paris."),
        (20, "Alice moved out of Paris; she now lives in Berlin."),
    ]
    for day, text in episodes:
        ts = datetime(2025, 1, day, tzinfo=timezone.utc)
        await arm.ingest(IngestItem("proj", "s1", "session", ts, text))

    facts = " ".join(
        m.text for m in await arm.recall("proj", "Where does Alice live?", 1000)
    )

    assert "Berlin" in facts and "Paris" not in facts

    hist = await arm.history("proj", "Where does Alice live?", 1000)
    assert any("Paris" in m.text and m.text.startswith("[superseded ") for m in hist)
    src = await arm.source(hist[0].id)
    assert src is not None and src.text in {t for _, t in episodes}


# --- entity-aware recall, noise filters ---------------------------------------------

NOW = datetime.now(timezone.utc)


def edge(uuid, fact, valid_at=T, group="proj"):
    return SimpleNamespace(uuid=uuid, fact=fact, valid_at=valid_at, group_id=group)


def node(uuid, name, summary, created=T):
    return SimpleNamespace(uuid=uuid, name=name, summary=summary, created_at=created)


def fake_arm(config, tmp_path, nodes=None, edges=None, main=None, reranker=None):
    """Arm with search stubbed: nodes {name: node}, edges {center uuid: [edge]}, main [edge]."""
    arm = make_arm(config, tmp_path, reranker)
    calls = []

    async def search_nodes(project, name, limit=5):
        return [nodes[name]] if name in (nodes or {}) else []

    async def search(project, query, limit, center_node_uuid=None):
        calls.append((query, center_node_uuid))
        arm.limits.append(limit)
        if center_node_uuid is not None:
            return (edges or {}).get(center_node_uuid, [])
        return main or []

    arm._search_nodes = search_nodes
    arm._search = search
    arm.calls = calls
    arm.limits = []
    return arm


def test_stale_plan_needs_whole_word_and_tolerates_naive_datetimes():
    old = NOW - timedelta(days=30)
    assert not is_stale_plan("the willing helper", old, NOW)
    assert is_stale_plan("we will go", old.replace(tzinfo=None), NOW)


def test_near_duplicates_collapse():
    c = _FactCollector("graphiti")
    first = c.take(
        [
            edge("1", "Alice prefers the vim editor for all work"),
            edge("2", "alice prefers the vim editor, for all work!"),
            edge("3", "Alice prefers the emacs editor for all work"),  # 6/8 = 0.75 < 0.8
            edge("4", "Alice prefers the vim editor for all work today"),  # 8/9 >= 0.8
        ],
        1000,
    )
    assert [m.id for m in first] == ["1", "3"]
    # collapse also spans later calls
    assert c.take([edge("5", "alice prefers the vim editor for all work")], 1000) == []


async def test_entity_summary_first_then_centred_facts_then_main(config, tmp_path):
    n = node("n1", "Alice", "Staff engineer on platform.")
    arm = fake_arm(
        config, tmp_path,
        nodes={"Alice": n},
        edges={"n1": [edge("e1", "alice owns the gateway")]},
        main=[edge("m1", "bob uses emacs")],
    )

    mems = await arm.recall("proj", "who is alice", 1000, entities=["Alice", "Unknown"])

    assert [m.id for m in mems] == ["node:n1", "e1", "m1"]
    first = mems[0]
    assert first.text == "Alice: Staff engineer on platform."
    assert first.source_ref == "node:n1" and first.ts == T and first.arm == "graphiti"
    assert first.tokens == count_tokens(first.text)
    assert arm.calls == [("Alice", "n1"), ("who is alice", None)]


async def test_entity_without_summary_still_gets_facts(config, tmp_path):
    arm = fake_arm(
        config, tmp_path,
        nodes={"Alice": node("n1", "Alice", "  ")},
        edges={"n1": [edge("e1", "alice owns the gateway")]},
    )

    mems = await arm.recall("proj", "q", 1000, entities=["Alice"])

    assert [m.id for m in mems] == ["e1"]


async def test_entity_material_deduped_against_main_and_other_entities(config, tmp_path):
    shared = edge("e1", "alice and bob own the gateway")
    arm = fake_arm(
        config, tmp_path,
        nodes={"Alice": node("n1", "Alice", "a"), "Al": node("n1", "Alice", "a"),
               "Bob": node("n2", "Bob", "b")},
        edges={"n1": [shared], "n2": [shared, edge("e2", "bob uses emacs")]},
        main=[shared, edge("m1", "carol likes tea")],
    )

    mems = await arm.recall("proj", "q", 1000, entities=["Alice", "Al", "Bob"])

    assert [m.id for m in mems] == ["node:n1", "e1", "node:n2", "e2", "m1"]


async def test_per_entity_cap_limits_summary_and_facts(config, tmp_path):
    facts = [edge(f"e{i}", f"fact number {i} " + "pad " * 20) for i in range(20)]
    arm = fake_arm(
        config, tmp_path,
        nodes={"Alice": node("n1", "Alice", "word " * 400)},  # 500-token summary
        edges={"n1": facts},
    )

    mems = await arm.recall("proj", "q", 100_000, entities=["Alice"])

    assert mems[0].id == "node:n1" and sum(m.tokens for m in mems) <= 300

    arm = fake_arm(
        config, tmp_path,
        nodes={"Alice": node("n1", "Alice", "short summary")},
        edges={"n1": facts},
    )
    mems = await arm.recall("proj", "q", 100_000, entities=["Alice"])

    assert len(mems) > 2 and sum(m.tokens for m in mems[1:]) <= 250


async def test_total_entity_cap_is_forty_percent_of_budget(config, tmp_path):
    nodes = {f"E{i}": node(f"n{i}", f"E{i}", "summary " * 10) for i in range(3)}
    edges = {
        f"n{i}": [edge(f"e{i}{j}", f"entity fact {i} {j} " + "x" * 80) for j in range(8)]
        for i in range(3)
    }
    main = [edge(f"m{i}", f"main fact {i} " + "y" * 80) for i in range(30)]
    arm = fake_arm(config, tmp_path, nodes=nodes, edges=edges, main=main)

    mems = await arm.recall("proj", "q", 500, entities=["E0", "E1", "E2"])

    entity_tokens = sum(m.tokens for m in mems if not m.id.startswith("m"))
    assert mems[0].id == "node:n0"
    assert 100 < entity_tokens <= 200
    assert sum(m.tokens for m in mems) <= 500
    assert any(m.id.startswith("m") for m in mems)


async def test_entity_search_failure_falls_back_to_main(config, tmp_path):
    arm = fake_arm(config, tmp_path, main=[edge("m1", "carol likes tea")])

    async def boom(*a, **k):
        raise RuntimeError("db down")

    arm._search_nodes = boom

    assert [m.id for m in await arm.recall("proj", "q", 1000, entities=["Alice"])] == ["m1"]


async def test_find_node_prefers_exact_then_containing_name(config, tmp_path):
    arm = make_arm(config, tmp_path)

    async def search_nodes(project, name, limit=5):
        return [node("1", "Unrelated", "x"), node("2", "Alice Smith", "y"), node("3", "alice", "z")]

    arm._search_nodes = search_nodes

    assert (await arm._find_node("proj", "Alice")).uuid == "3"
    assert (await arm._find_node("proj", "smith")).uuid == "2"
    assert await arm._find_node("proj", "Zed") is None


async def test_source_for_node_ids(config, tmp_path):
    from graphiti_core.nodes import EntityNode

    arm = make_arm(config, tmp_path)
    await arm.start()
    driver = arm._graphiti.driver.clone("proj")
    n = EntityNode(name="Alice", group_id="proj", name_embedding=VEC, summary="Alice is an SRE.",
                   created_at=T)
    await n.save(driver)

    rec = await arm.source(f"node:{n.uuid}")

    assert rec.text == "Alice is an SRE." and rec.source_ref == f"node:{n.uuid}"
    assert rec.memory_id == f"node:{n.uuid}" and rec.ts == T
    assert await arm.source("node:missing") is None


async def test_entity_recall_against_real_graph(config, tmp_path, monkeypatch):
    monkeypatch.setattr(graphiti_mod, "ENTITY_DEADLINE_S", 30.0)  # not racing a loaded machine
    from graphiti_core.nodes import EntityNode

    arm = make_arm(config, tmp_path)
    await arm.start()
    await add_edge(arm, "proj", FACT_TEA)
    driver = arm._graphiti.driver.clone("proj")
    n = EntityNode(name="Alice", group_id="proj", name_embedding=VEC, summary="Alice drinks tea.")
    await n.save(driver)

    mems = await arm.recall("proj", "tea", 10_000, entities=["Alice"])

    assert mems[0].id == f"node:{n.uuid}" and mems[0].text == "Alice: Alice drinks tea."
    assert FACT_TEA in {m.text for m in mems}


# --- concurrent, bounded entity recall ------------------------------------------------

def slow_arm(config, tmp_path, nodes, edges, main, delays=None, errors=()):
    """Arm whose searches sleep delays[name or query] and whose lookups may raise."""
    arm = make_arm(config, tmp_path)
    delays = delays or {}

    async def search_nodes(project, name, limit=5):
        await asyncio.sleep(delays.get(name, 0))
        if name in errors:
            raise RuntimeError("graph down")
        return [nodes[name]] if name in nodes else []

    async def search(project, query, limit, center_node_uuid=None):
        await asyncio.sleep(delays.get(query, 0))
        if center_node_uuid is not None:
            return edges.get(center_node_uuid, [])
        return main

    arm._search_nodes = search_nodes
    arm._search = search
    return arm


async def test_entities_and_main_search_run_concurrently(config, tmp_path):
    names = ["a", "b", "c"]
    nodes = {n: node(n, n, f"{n} summary") for n in names}
    delays = {n: 0.2 for n in names} | {"q": 0.2}
    arm = slow_arm(config, tmp_path, nodes, {}, [edge("m", "main fact")], delays)

    t0 = time.monotonic()
    out = await arm.recall("proj", "q", 1000, entities=names)
    elapsed = time.monotonic() - t0

    assert elapsed < 0.6  # sequential would take about 1.4 s
    assert [m.id for m in out] == ["node:a", "node:b", "node:c", "m"]


async def test_entity_deadline_keeps_main_and_finished_entities(config, tmp_path, monkeypatch):
    monkeypatch.setattr(graphiti_mod, "ENTITY_DEADLINE_S", 0.1)
    nodes = {"fast": node("f", "fast", "fast summary"), "slow": node("s", "slow", "slow summary")}
    arm = slow_arm(config, tmp_path, nodes, {}, [edge("m", "main fact")], {"slow": 5.0})

    t0 = time.monotonic()
    out = await arm.recall("proj", "q", 1000, entities=["slow", "fast"])

    assert time.monotonic() - t0 < 1.0
    assert [m.id for m in out] == ["node:f", "m"]


async def test_cancelled_entity_tasks_are_awaited(config, tmp_path, monkeypatch):
    monkeypatch.setattr(graphiti_mod, "ENTITY_DEADLINE_S", 0.05)
    cleaned = []
    arm = slow_arm(config, tmp_path, {}, {}, [edge("m", "main fact")])

    async def fetch(project, name):
        try:
            await asyncio.sleep(5.0)
        finally:
            await asyncio.sleep(0.05)  # cleanup that outlives the cancel() call
            cleaned.append(name)

    arm._fetch_entity = fetch

    out = await arm.recall("proj", "q", 1000, entities=["a", "b"])

    assert [m.id for m in out] == ["m"]
    assert sorted(cleaned) == ["a", "b"]
    assert asyncio.all_tasks() == {asyncio.current_task()}


async def test_entity_exception_is_skipped(config, tmp_path):
    nodes = {"bad": node("b", "bad", "x"), "ok": node("o", "ok", "ok summary")}
    arm = slow_arm(config, tmp_path, nodes, {}, [edge("m", "main fact")], errors={"bad"})

    out = await arm.recall("proj", "q", 1000, entities=["bad", "ok"])

    assert [m.id for m in out] == ["node:o", "m"]


async def test_assembly_follows_entity_order_not_completion_order(config, tmp_path):
    nodes = {n: node(n, n, "s " * 50) for n in ("a", "b", "c")}
    edges = {
        "a": [edge("e1", "a likes tea"), edge("shared", "shared fact one")],
        "b": [edge("shared", "shared fact one"), edge("e2", "b likes coffee")],
        "c": [edge("e3", "c likes water")],
    }
    main = [edge("shared", "shared fact one"), edge("m1", "main only fact")]
    arm = slow_arm(config, tmp_path, nodes, edges, main, {"a": 0.15, "b": 0.1, "c": 0.0})
    ref = fake_arm(config, tmp_path, nodes, edges, main)

    out = await arm.recall("proj", "q", 1000, entities=["a", "b", "c"])
    expected = await ref.recall("proj", "q", 1000, entities=["a", "b", "c"])

    assert [(m.id, m.text) for m in out] == [(m.id, m.text) for m in expected]
    assert [m.id for m in out] == ["node:a", "e1", "shared", "node:b", "e2", "node:c", "e3", "m1"]


# --- cross-encoder rerank of recalled facts --------------------------------------------

class ScoringReranker:
    """Scores a pair by a function of its fact text; records every call."""

    def __init__(self, score):
        self.score = score
        self.calls = []

    def rerank_pairs(self, pairs):
        pairs = list(pairs)
        self.calls.append(pairs)
        return [self.score(q, d) for q, d in pairs]


class ReverseReranker(ScoringReranker):
    def __init__(self):
        super().__init__(None)

    def rerank_pairs(self, pairs):
        pairs = list(pairs)
        self.calls.append(pairs)
        return [float(i) for i in range(len(pairs))]  # later input scores higher


async def test_rerank_orders_main_facts_by_score(config, tmp_path):
    main = [edge("1", "fact one"), edge("2", "fact two"), edge("3", "fact three")]
    arm = fake_arm(config, tmp_path, main=main, reranker=ReverseReranker())

    mems = await arm.recall("proj", "q", 1000)

    assert [m.id for m in mems] == ["3", "2", "1"]


async def test_rerank_orders_entity_facts_and_keeps_summaries_first(config, tmp_path):
    nodes = {"Alice": node("a", "Alice", "Alice is an SRE.")}
    edges = {"a": [edge("e1", "alice fact one"), edge("e2", "alice fact two")]}
    main = [edge("m1", "main fact one"), edge("m2", "main fact two")]
    rr = ReverseReranker()
    arm = fake_arm(config, tmp_path, nodes, edges, main, reranker=rr)

    mems = await arm.recall("proj", "q", 1000, entities=["Alice"])

    assert [m.id for m in mems] == ["node:a", "e2", "e1", "m2", "m1"]
    assert len(rr.calls) == 1  # one batched call per recall
    pairs = rr.calls[0]
    assert [p for p in pairs if p[1].startswith("main")] == [
        ("q", "main fact one"), ("q", "main fact two")
    ]
    assert [p for p in pairs if p[1].startswith("alice")] == [
        ("Alice q", "alice fact one"), ("Alice q", "alice fact two")
    ]


async def test_rerank_over_fetches_candidates(config, tmp_path):
    nodes = {"Alice": node("a", "Alice", "Alice is an SRE.")}
    arm = fake_arm(config, tmp_path, nodes, {}, [edge("m", "main fact")])

    await arm.recall("proj", "q", 1000, entities=["Alice"])

    assert sorted(arm.limits) == [15, 40]


async def test_rerank_failure_keeps_search_order_and_logs_once(config, tmp_path, caplog):
    class Boom:
        def rerank_pairs(self, pairs):
            raise RuntimeError("onnx exploded")

    main = [edge("1", "fact one"), edge("2", "fact two")]
    arm = fake_arm(config, tmp_path, main=main, reranker=Boom())

    with caplog.at_level("WARNING"):
        first = await arm.recall("proj", "q", 1000)
        second = await arm.recall("proj", "q", 1000)

    assert [m.id for m in first] == [m.id for m in second] == ["1", "2"]
    assert sum("rerank unavailable" in r.message for r in caplog.records) == 1


async def test_rerank_load_failure_falls_back_without_retry(config, tmp_path, monkeypatch):
    loads = []

    def broken():
        loads.append(1)
        raise OSError("model not cached")

    monkeypatch.setattr(graphiti_mod, "_make_reranker", broken)
    arm = fake_arm(config, tmp_path, main=[edge("1", "fact one"), edge("2", "fact two")])
    arm._reranker = None

    assert [m.id for m in await arm.recall("proj", "q", 1000)] == ["1", "2"]
    assert [m.id for m in await arm.recall("proj", "q", 1000)] == ["1", "2"]
    assert len(loads) == 1


async def test_rerank_wrong_score_count_falls_back(config, tmp_path):
    class Short:
        def rerank_pairs(self, pairs):
            return [1.0]

    arm = fake_arm(config, tmp_path, main=[edge("1", "fact one"), edge("2", "fact two")],
                   reranker=Short())

    assert [m.id for m in await arm.recall("proj", "q", 1000)] == ["1", "2"]


async def test_rerank_timeout_keeps_order_and_does_not_pile_up_jobs(config, tmp_path, monkeypatch):
    import threading

    monkeypatch.setattr(graphiti_mod, "RERANK_TIMEOUT_S", 0.05)
    release = threading.Event()
    calls = []

    class Stalled:
        def rerank_pairs(self, pairs):
            calls.append(1)
            release.wait(5)
            return [float(i) for i in range(len(list(pairs)))]

    main = [edge("1", "fact one"), edge("2", "fact two")]
    arm = fake_arm(config, tmp_path, main=main, reranker=Stalled())

    t0 = time.monotonic()
    first = await arm.recall("proj", "q", 1000)
    second = await arm.recall("proj", "q", 1000)  # job still stuck: no second job queued
    elapsed = time.monotonic() - t0
    release.set()

    assert [m.id for m in first] == [m.id for m in second] == ["1", "2"]
    assert elapsed < 1.0 and len(calls) == 1
    await asyncio.sleep(0.1)  # stalled job finished; the next recall reranks again
    assert [m.id for m in await arm.recall("proj", "q", 1000)] == ["2", "1"]


@pytest.mark.parametrize(
    "text",
    [
        "XYZ-123 is a story",
        "XYZ-123 is a Story in the kitchen project.",
        "XYZ-9 is a subtask",
        "Fix whisk is a spike",
        "Rollout is an epic",
        "Fix 1234 is a pull request",
        "acme-tools is a repository",
        "foo are a package",
        "XYZ-1 is a ticket",
        "XYZ-123 is part of XYZ-50",
        "XYZ-123 is related to XYZ-51",
        "XYZ-123 is associated with the dashboard.",
        "Repo X contains the code location for service Y",
        "repo X holds the specification",
        "XYZ-12 is a story under XYZ-7, the Widget 2.0 launch epic",
        "XYZ-2 is a story that is part of the XYZ-7 epic about Widget 2.0 lids",
        "gizmo-handle is a task epic within the XYZ-7 Widget 2.0 Lids epic",
        "XYZ-3 lid sizing story is part of the XYZ-7 Widget 2.0 Lids epic",
        "XYZ-9 is a story within the XYZ-7 epic about Widget 2.0 lids",
    ],
)
def test_trivial_facts_are_dropped(text):
    assert is_trivial_fact(text)


@pytest.mark.parametrize(
    "text",
    [
        "Jordan likes tea",
        "XYZ-123 is a story, blocked on review",  # clause after comma
        "XYZ-123 is a story; owner is Sam",  # clause after semicolon
        "gizmo is a package at version 2.3.1",  # version
        "XYZ-123 is a story created 2030-03-04",  # date
        "XYZ-123 is part of the 2030 roadmap",  # year
        "XYZ-123 was a story",
        "Alex is a staff engineer",
        "XYZ-123 is a story " + "x" * 110,  # over the length cap
        "XYZ-50 blocks XYZ-51 because XYZ-51 reuses the lid template defined in XYZ-50",
        "XYZ-50 must merge before XYZ-2's sample run because the handle field changes every Widget build tag",
        "XYZ-7 was sketched on Nov 3 2030 against acme.core main abc1234.",
        "XYZ-7 proposes the labels acme.core.lid, acme.core.handle, acme.core.blade, and acme.core.motor for the Widget 2.0 design",
        "Jordan is recommended to own XYZ-9 (the lid supplier check) as part of the sourcing plan",
        "XYZ-1 is a story under XYZ-2, which blocks XYZ-3",  # content words in the rest
        "XYZ-1 is a story under XYZ-2, created on the 28th",  # stray digits in the rest
    ],
)
def test_nontrivial_facts_are_kept(text):
    assert not is_trivial_fact(text)


def test_stale_plan_is_moved_last_keeping_order():
    old, recent = NOW - timedelta(days=30), NOW - timedelta(days=3)
    edges = [
        edge("1", "Sam will ship the fix", old),
        edge("2", "Jordan uses vim", old),
        edge("3", "Alex should refactor", recent),
        edge("4", "Riley plans to leave", old),
        edge("5", "Sam said next week is fine", old),
        edge("6", "Alex likes tea", None),
        edge("7", "Jordan will rest", None),
    ]

    assert [e.uuid for e in rank_facts(edges, NOW)] == ["2", "3", "6", "7", "1", "4", "5"]


def test_rank_facts_drops_trivia():
    edges = [edge("1", "XYZ-1 is a story"), edge("2", "Alex likes tea")]
    assert [e.uuid for e in rank_facts(edges, NOW)] == ["2"]


async def test_recall_without_entities_filters_noise_and_dedups(config, tmp_path):
    arm = fake_arm(
        config, tmp_path,
        main=[edge("1", "XYZ-1 is a story"), edge("2", "Alex likes tea"), edge("2", "Alex likes tea")],
    )

    mems = await arm.recall("proj", "q", 1000)

    assert [m.id for m in mems] == ["2"]
    assert arm.calls == [("q", None)]


@pytest.mark.parametrize(
    "entity, node_name",
    [("XYZ-12", "XYZ-123"), ("XYZ-1", "XYZ-1234"), ("Go", "Google"), ("git", "GitHub"),
     ("XYZ-123", "XYZ-12")],
)
async def test_find_node_rejects_partial_word_matches(config, tmp_path, entity, node_name):
    arm = make_arm(config, tmp_path)

    async def search_nodes(project, name, limit=5):
        return [node("1", node_name, "wrong summary")]

    arm._search_nodes = search_nodes

    assert await arm._find_node("proj", entity) is None


async def test_find_node_matches_whole_word_runs(config, tmp_path):
    arm = make_arm(config, tmp_path)

    async def search_nodes(project, name, limit=5):
        return [node("1", "The XYZ-12 batch", "x"), node("2", "acme-tools", "y")]

    arm._search_nodes = search_nodes

    assert (await arm._find_node("proj", "XYZ-12")).uuid == "1"
    assert (await arm._find_node("proj", "Acme-Tools")).uuid == "2"


async def test_filters_apply_after_rerank(config, tmp_path):
    main = [
        edge("1", "Alex likes tea"),
        edge("2", "XYZ-1 is a story"),  # trivial: dropped even when ranked first
        edge("3", "Alex should plan the cleanup", valid_at=T),  # stale plan: moved last
        edge("4", "Alex likes tea a lot"),
        edge("5", "Jordan uses a whisk daily"),
    ]
    scores = {"2": 9, "3": 8, "1": 7, "4": 6, "5": 5}
    rr = ScoringReranker(lambda q, d: next(
        s for i, s in scores.items() if d == next(e.fact for e in main if e.uuid == i)
    ))
    arm = fake_arm(config, tmp_path, main=main, reranker=rr)

    mems = await arm.recall("proj", "q", 1000)

    assert [m.id for m in mems] == ["1", "4", "5", "3"]
    # budget still caps the reranked list
    tight = await arm.recall("proj", "q", count_tokens("Alex likes tea"))
    assert [m.id for m in tight] == ["1"]


async def test_strict_project_searches_only_the_project_group(config, tmp_path):
    arm = make_arm(config, tmp_path)
    await arm.start()
    seen = []

    async def search(query, group_ids=None, **kw):
        seen.append(group_ids)
        return []

    class Res:
        nodes = []

    async def search_(query, group_ids=None, **kw):
        seen.append(group_ids)
        return Res()

    arm._graphiti.search = search
    arm._graphiti.search_ = search_

    await arm.recall("proj", "q", 1000, entities=["e"], strict_project=True)
    await arm.history("proj", "q", 1000, strict_project=True)
    assert seen and all(g == ["proj"] for g in seen)

    seen.clear()
    await arm.recall("proj", "q", 1000, entities=["e"])
    assert seen and all(g == ["proj", "global"] for g in seen)


async def test_provenance_names_the_sandbox_session_of_a_facts_episodes(config, tmp_path):
    from graphiti_core.nodes import EpisodicNode, EpisodeType

    arm = make_arm(config, tmp_path)
    await arm.start()
    sandboxed = await add_edge(arm, "proj", FACT_TEA)
    owned = await add_edge(arm, "proj", "Bob likes coffee")
    unsourced = await add_edge(arm, "proj", "Carol likes juice")
    driver = arm._graphiti.driver.clone("proj")
    for edge, desc in [(sandboxed, "sandbox:sbx-7"), (owned, "session")]:
        ep = EpisodicNode(
            name="ep", group_id="proj", source=EpisodeType.text, source_description=desc,
            content="x", valid_at=datetime(2025, 1, 1, tzinfo=timezone.utc),
        )
        await ep.save(driver)
        await driver.execute_query(
            "MATCH ()-[e:RELATES_TO {uuid: $u}]->() SET e.episodes = $eps", u=edge.uuid, eps=[ep.uuid]
        )
    mems = [Memory(e.uuid, e.fact, 1, None, "graphiti", "proj") for e in (sandboxed, owned, unsourced)]

    assert await arm.provenance(mems) == {sandboxed.uuid: "sbx-7"}
