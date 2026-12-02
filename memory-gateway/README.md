# memory-gateway

Local HTTP service fronting several agent-memory "arms" (Graphiti, Cognee, wiki, Hindsight) for
an evaluation. pi talks only to this gateway; arms live in `memory_gateway/arms/`.

## API (default `127.0.0.1:8010`)

- `GET /health` → `{"ok", "arms": {name: "ok"|"error: ..."}, "queue_depth"}`
- `POST /ingest` `{project, session_id, source: session|seed|retain, timestamp, text, doc_id?}`
  → 202. Persisted to `state_dir/queue.sqlite`, then delivered to each arm independently
  by a background worker (per-arm ordering, exponential backoff, gives up after 24h).
- `POST /recall` `{project, query, budget_tokens, arms?}` → `{results: {arm: [Memory]}, errors: {arm: msg}}`.
  Every call is appended to `state_dir/recall-log.jsonl`.
- `POST /forget` `{project, text, reason}` → `{arms: {arm: [ids]}}` (marks superseded, never deletes).
- `GET /sandbox/items`, `POST /sandbox/revoke-item`, `POST /sandbox/revoke-session`: owner
  review of sandbox writes (see "Reviewing sandbox writes").

## Config

JSON at `$MEMORY_GATEWAY_CONFIG` (default `~/.config/memory-gateway/config.json`); all keys optional:
`host`, `port`, `state_dir`, `arms`, `hindsight_url`, `hindsight_bank`, `bedrock_model`,
`aws_region`, `wiki_source`, `arm_timeout_s`, `label_timeout_s`, `revoke_timeout_s`, `revoke_deadline_s`, `owner_user`, `tokens` (defaults: see
`memory_gateway/config.py`). `arms` defaults to `["graphiti"]`; the Hindsight and wiki arms
run only when listed. `owner_user` (default `"owner"`) is the user that unbound tokens act as.
Arms that fail to import or start are reported unhealthy; the server keeps running.

## Authentication and sandbox tokens

`tokens` is a list of bearer tokens. Each entry has exactly one of `token_sha256` (hex
sha256 of the token) or `token_file` (path to a file holding the token; hashed at startup). Two tokens with the same digest are rejected at startup.
Token values are never stored in the config or logged.

    "tokens": [
      {"token_sha256": "<hex>", "kind": "sandbox", "user": "alice", "project": "acme", "session": "sbx-42"},
      {"token_file": "~/.config/memory-gateway/mac.token"}
    ]

Rule:

- **`tokens` empty or absent:** no authentication; every request behaves as before.
- **`tokens` non-empty:** every route except `GET /health` needs `Authorization: Bearer <token>`.
  A missing or unknown token gets 401.
- **Unbound token** (no `kind`; the Macs): today's behaviour, all routes, `project` optional,
  client-supplied `session_id` required. It acts as `owner_user`, as does every request
  when `tokens` is empty.
- **Sandbox token** (`kind: "sandbox"`; `project` and `session` required, `user` optional and
  defaulting to `owner_user`): a token is bound to (user, project, session).
  - `/ingest`, `/recall`, `/history`: the request must name the bound `project`; another
    project, or a null/omitted project (global scope), gets 403.
  - Memory is per user. One function (`memory_gateway/scope.py`, `scope_name`) maps
    (user, project) to a Graphiti group and a Cognee dataset. The owner keeps the existing
    names (Graphiti `<project>` and `global`; Cognee `project_<project>` and `global`), so
    nothing is migrated. Any other user gets the same name prefixed `user__<user>__` (for
    example `user__alice__acme`, `user__alice__global`). Writes go to, and recalls read
    from, only the token's user's groups. The gateway passes the user to arms in
    `IngestItem.user` and as a `user` argument to `recall`/`history`; it does not query an
    arm without that argument on behalf of a non-owner user.
  - Names of sandbox bindings and other users are never sanitised. A project that is not
    already `[A-Za-z0-9_-]+`, is `global` or starts with `user__`, and a user that is not
    `[A-Za-z0-9_-]+`, contains `__` or ends in `_`, is rejected: at config load for a
    sandbox binding (including one for the owner user), with 422 on `/ingest`, `/recall`
    and `/history` for a non-owner user. **Exception, the owner:** unbound tokens (and
    no-token mode) keep the sanitising mapping they always had, so no project name is
    rejected for them: any character outside `[A-Za-z0-9_-]` becomes `_` (`ml.demo-bot` is
    Graphiti group `ml_demo-bot`, Cognee dataset `project_ml_demo-bot`) and existing groups
    keep working. A queued item from before user binding (no `user`, possibly a dotted
    project) is delivered with this owner mapping.
  - `/recall`, `/history` run in strict project scope: only the bound project's items, no
    global items and no other projects. Arms take a `strict_project` argument for this:
    Cognee skips the `global` dataset, Graphiti searches only the project group. The wiki
    arm cannot enforce it (it ranks the whole note corpus and only boosts the project), so
    for sandbox tokens it is skipped and reported in `errors` ("arm cannot enforce a strict
    project scope"). Any arm that lacks `strict_project` is treated the same way (fail
    closed). The Hindsight arm is excluded from sandboxes: it takes no `strict_project`
    (its `any_strict` tag matching was never verified against a live server) and sets no
    `project_scoped_ingest`. It is not deployed, and it serves the owner user only.
  - `/ingest`: the gateway sets `session_id` to the bound session and ignores the client's
    value; a client `doc_id` is stored as `<session>:<doc_id>` so it cannot overwrite
    another document.
  - `/ingest` is delivered only to arms that set `project_scoped_ingest = True` (writes
    stay inside the bound user's project): Cognee (per-project dataset) and Graphiti
    (per-project group). The Hindsight arm does not have it (see above). The wiki arm does not: its ingest ranks
    the whole note corpus for related notes and may append to or revise any of them, so a
    sandbox write would change global and other projects' notes. Arms without the flag
    are skipped (fail closed). The 202 response lists them under `skipped_arms`
    (arm -> reason), and the journal records a `deliveries` row with `status='skipped'`
    and the reason in `last_error`. Unbound tokens still reach every configured arm.
  - `/forget`, `/restore`, `/source` and the review routes below: 403.
  - Provenance: the gateway sets `origin: "sandbox"` on every sandbox ingest (a client cannot
    set it) and the server-assigned session in `session_id`. Graphiti stores the session in the
    episode's `source_description` (`sandbox:<session>`) and Cognee in the document name
    (`sandbox:<session>:<source>@...`); an arm's optional `provenance(memories)` hook reads it
    back after the arm's recall, within its own `label_timeout_s` budget (default 2 s; a slow or
    failing hook leaves the memories unlabelled and never fails the recall), and owner `/recall`
    and `/history` results carry `sandbox_session` (null for
    anything else) so clients can label them. Items ingested before this field existed are
    not identifiable as sandbox writes.

### Reviewing sandbox writes

Sandbox writes go straight into memory; there is no quarantine. The owner reviews them
afterwards with operator-only routes (unbound tokens; sandbox tokens get 403, no token 401):

- `GET /sandbox/items?project=<p>&limit=50` (limit 1-200; omit `project` for the global
  scope) → `{items: [{id, session_id, project, user, doc_id, timestamp, created, text,
  revoked}]}`: sandbox items of the project, newest first by journal id: those not revoked, plus those
  whose revocation is incomplete (`revoked: true`, see below).
  `created` is the server time of the ingest. Only the owner user's items are listed: arms
  cannot scope a forget to another user.
- `POST /sandbox/revoke-item` `{item_id, reason?}` revokes one item;
  `POST /sandbox/revoke-session` `{session_id, reason?}` revokes every item of that session.
  404 for an unknown id or session or for an item that is not a sandbox write of the owner
  user. Response `{revoked: [ids], pending: [ids], arms: {arm: [memory ids]}, errors?: {arm: msg}}`;
  `pending` lists the items the request did not finish within `revoke_deadline_s` (below);
  `revoked` the others. If any arm failed the status is 502 with that body as `detail`.
  Repeating a revocation is the way to retry after a 502 or a non-empty `pending`: it only
  asks the arms that have not yet confirmed an item, and skips settled items, so every retry
  makes progress even for a session with more items than fit in one deadline.

Revocation, in order:

1. The journal records it (table `revocations`: `item_id`, `revoked`, `reason`, `settled`) and
   undelivered `deliveries` rows (`pending`/`failed`) become `skipped` with `last_error='revoked'`,
   so the item is never delivered afterwards. Rows in `items` are not deleted. A delivery
   already in flight is not interrupted: once it finishes the worker asks the arm to supersede
   the item (step 2), and a failed attempt is not retried.
2. For each arm that already holds the item (`deliveries.status='done'`), the gateway calls the
   arm's `forget(project, text, reason, strict_project=True)` (for arms whose `forget` takes it), the same supersede path as `/forget`, with the
   first 2000 characters of the item's text. Arms are asked concurrently, but each arm one
   item at a time, because an arm serialises forgets with ingest on one lock; each call has
   its own `revoke_timeout_s` budget (default 330 s, above `ingest_timeout_s` + `arm_timeout_s`
   since a call may wait behind a running ingest), not the query-time `arm_timeout_s`. After a timeout the arm's remaining
   items are not tried and stay unsettled, so a hung arm costs one budget, not one per item.
   The whole request is also bounded by `revoke_deadline_s` (default 50 s; must be above 0
   and below the client's timeout, the pi extension gives up after 60 s, otherwise the config
   is rejected). With the defaults this deadline, not the longer `revoke_timeout_s`, is what
   limits a revocation. Calls still running then are
   cancelled, and the items not finished stay unsettled, listed by `GET /sandbox/items`, and
   are returned in `pending` so the client can tell the user to run review again. The late
   supersede of a delivery that was in flight (step 1) is not bounded by that deadline, only by
   the per-call budget: a hung one delays that arm's further deliveries for up to
   `revoke_timeout_s`. An arm's finished forget is recorded per item (table
   `revocation_arms`), so a retry does not ask it again. Per arm:
   - **Graphiti:** searches only the item's project group (`strict_project`; the global group
     is not searched, so sandbox text cannot supersede global facts) for facts similar to the text; the
     forget judge confirms which state the same claim, and those edges get `invalid_at` and
     `expired_at` (superseded, not deleted; `/restore` undoes it). This is a best-effort
     match on the text, not a lookup by episode, so facts extracted from the item that the
     judge does not confirm stay current; a rebuild is the complete fix. The superseded ids come
     back in `arms`; the pi extension lists them after a review revocation so the owner can
     `/restore` any that were collateral.
   - **Cognee:** `forget` is a no-op (no non-destructive invalidation); the documents stay
     searchable until a rebuild.
   - **Hindsight, wiki:** never receive sandbox writes, so they are not asked.
3. The revocation is `settled` (column `revocations.settled`) once no arm failed, including
   the supersede of a delivery that finished while the revocation ran. An item
   where an arm failed, or that was still `pending` at the deadline, stays in `GET /sandbox/items` with `revoked: true` until a repeated
   revocation succeeds.
4. A rebuild excludes revoked items (see below).

### Excluding a session's items and rebuilding

The raw journal is `state_dir/queue.sqlite`. Table `items` holds every accepted `/ingest`
(`payload` is JSON with `project`, `user`, `session_id`, `source`, `timestamp`, `text`, `doc_id`);
rows are never deleted, including items dropped by `exclude_patterns` (which get no
`deliveries` rows). Table `deliveries` tracks per-arm delivery. So a session's items are
identifiable with:

    SELECT id, json_extract(payload,'$.text') FROM items
    WHERE json_extract(payload,'$.session_id') = 'sbx-42';

Items revoked through the review routes are listed in `revocations`; to drop all of them
use `WHERE id NOT IN (SELECT item_id FROM revocations)` (see the rebuild below).

There is no built-in rebuild command. To rebuild without a session (stop the gateway first;
keep the old state dir and arm stores as backup):

1. Point `state_dir` (and the arm stores: Hindsight bank, Graphiti DB, wiki notes, Cognee
   datasets `global` and `project_*`) at fresh, empty locations.
2. Create the new `queue.sqlite` by starting and stopping the gateway once (it must stay
   empty: new ids start at 1), then copy the kept items and, per item, the arms the old
   journal delivered to: every `deliveries` row that is not `skipped`. That keeps each
   item's original targets (for example a seed run with `--arms`) and does not replay
   sandbox items into arms that were skipped for them (the wiki arm). Old ids are mapped to
   new ones by rank:

       sqlite3 new/queue.sqlite "ATTACH 'old/queue.sqlite' AS old;
         CREATE TEMP TABLE idmap AS
           SELECT id AS old_id, row_number() OVER (ORDER BY id) AS new_id FROM old.items
           WHERE json_extract(payload,'$.session_id') <> 'sbx-42'
             AND id NOT IN (SELECT item_id FROM old.revocations);
         INSERT INTO items(payload, created)
           SELECT payload, strftime('%s','now') FROM old.items
           JOIN idmap ON old_id = id ORDER BY id;
         INSERT INTO deliveries(item_id, arm, next_attempt)
           SELECT new_id, arm, 0 FROM old.deliveries JOIN idmap ON old_id = item_id
           WHERE status <> 'skipped';"

   Items dropped by `exclude_patterns` have no `deliveries` rows and stay that way.
   `arm_sources` and `exclude_patterns` are applied at ingest time, so the copied rows
   already reflect them. Skipped rows are not copied: the workers never deliver them.
3. Start the gateway; the workers redeliver in order. `created` is reset to now because
   deliveries are abandoned 24h after `created` (`MAX_AGE_S` in `queue.py`).

Limit: `/forget` and `/restore` act on the arms only and are not recorded in the journal;
redo them after a rebuild. Revocations are journaled, and the rebuild above drops revoked items.
In step 2, `ATTACH` requires the old journal to have a `revocations` table: start the current
gateway once against it, or omit that line for a journal that has none.

### Client tokens

Every client sends `Authorization: Bearer <token>`; with no token configured no header is
sent and behaviour is unchanged. Token values are never logged.

- **Pi extension** (`memory.ts`), in `~/.config/memory-gateway/client.json`, which Home Manager generates from `programs.pi-extensions.memory`
  (no file unless `enable` is set; changes need a rebuild and a Pi restart):
  `"tokenEnv": "NAME"` reads the token from that environment variable; `"tokenFile": "~/.config/memory-gateway/mac.token"`
  reads it from a file. The env var wins when both are set. On 401/403 the extension keeps
  its ingest cursor, retries on the next settle/compaction and warns once.
- **`memory_gateway.seed` and `memory_gateway.eval.score`:** environment variable
  `MEMORY_GATEWAY_TOKEN`, else `--token-file PATH` (or `MEMORY_GATEWAY_TOKEN_FILE`).

## Run / test

    uv sync --frozen
    uv run --frozen memory-gateway
    uv run --frozen pytest -q

## LLM usage / cost

Wiki (extractor) and Graphiti (Bedrock client proxy) append one line per LLM call to
`state_dir/llm-usage.jsonl` (`{ts, arm, op, input_tokens, output_tokens, model}`); the eval
cost tie-break reads it. Hindsight makes its LLM calls server-side, so it logs nothing there.
Hindsight 1.1.0 exposes traced usage at `GET /v1/default/banks/{bank}/llm-requests/stats`
(requires `HINDSIGHT_API_LLM_TRACE_ENABLED` on the server; limited to
`HINDSIGHT_API_LLM_TRACE_RETENTION_DAYS`). `HindsightArm.usage()` returns
`{input_tokens, output_tokens}` from it. If tracing is off, read Hindsight cost from AWS
billing / CloudWatch Bedrock model-invocation metrics.
