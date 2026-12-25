"""Triage Broker state (SQLite WAL, design §3.2–§3.4, §4.1.4, §4.4). Python 3.9 stdlib only.

P0.1 runs in shadow mode: one isolated ``shadow-pilot.db`` (``role="shadow"``), Owner DM
notifications OFF (outbox rows stay ``held``), and a hard refusal to open anything under
``~/.orca`` (production Bots keep their live state in ``~/.orca/bots/``).
"""

import contextlib
import hashlib
import json
import os
import re
import sqlite3
import subprocess
import time
import uuid
from typing import Any, Callable, Dict, Iterator, List, Optional, Sequence, Tuple

import schema

DAY_MS = 86_400_000
HOUR_MS = 3_600_000
HELD_HEALTH_TTL_MS = 7 * DAY_MS
# Design §4.4: an IM older than 25 days is stale on arrival (strictly inside the 30-day IM dedupe
# horizon, so a replayed old file can never become fresh work after retention).
STALE_IM_MS = 25 * DAY_MS
LEASE_MS = 300_000
MAX_ATTEMPTS = 3
SHADOW_DB_NAME = "shadow-pilot.db"


class Retry(Exception):
    """The lease was taken over or the group changed under us; roll back and reselect."""


class ShadowGuardError(RuntimeError):
    pass


class Unsettled(Exception):
    """A decide would leave an expected revision of the lease without a class: rolled back."""


# ---------------------------------------------------------------------------------------------
# Paths and connection
# ---------------------------------------------------------------------------------------------

def _forbidden_roots(home: Optional[str]) -> List[str]:
    h = home if home is not None else os.path.expanduser("~")
    return [os.path.join(h, ".orca")]


def guard_path(path: str, home: Optional[str] = None) -> str:
    """Refuses any path under ``~/.orca`` (string check FIRST, so nothing there is even stat'ed),
    then re-checks the resolved path. Returns the absolute path."""
    absolute = os.path.abspath(os.path.expanduser(path))
    for root in _forbidden_roots(home):
        if absolute == root or absolute.startswith(root + os.sep):
            raise ShadowGuardError("refusing a path under ~/.orca (live Bot / Orca state)")
    resolved = os.path.realpath(absolute)
    for root in _forbidden_roots(home):
        real_root = root
        if resolved == real_root or resolved.startswith(real_root + os.sep):
            raise ShadowGuardError("refusing a path that resolves under ~/.orca")
    return absolute


def connect(path: str, role: str = "shadow", home: Optional[str] = None) -> sqlite3.Connection:
    """Opens (creating if needed) the broker DB with the mandatory pragmas and schema."""
    if role != "shadow":
        raise ShadowGuardError("P0.1 only supports role=shadow")
    absolute = guard_path(path, home)
    if os.path.basename(absolute) != SHADOW_DB_NAME and absolute != ":memory:":
        raise ShadowGuardError("the shadow database must be named %s" % SHADOW_DB_NAME)
    conn = sqlite3.connect(absolute, isolation_level=None, timeout=5.0)
    try:
        os.chmod(absolute, 0o600)
    except OSError:
        pass
    _configure(conn)
    _ensure_schema(conn, role)
    return conn


def connect_memory(role: str = "shadow") -> sqlite3.Connection:
    """In-memory DB for tests (same pragmas and schema)."""
    conn = sqlite3.connect(":memory:", isolation_level=None)
    _configure(conn)
    _ensure_schema(conn, role)
    return conn


def _configure(conn: sqlite3.Connection) -> None:
    conn.row_factory = sqlite3.Row
    for p in schema.PRAGMAS:
        conn.execute(p)
    if conn.execute("PRAGMA foreign_keys").fetchone()[0] != 1:
        raise RuntimeError("PRAGMA foreign_keys is not enabled")


def _ensure_schema(conn: sqlite3.Connection, role: str) -> None:
    exists = conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='observation'").fetchone()
    if not exists:
        # One transaction: the full §3.2 DDL plus the role marker.
        conn.executescript(
            "BEGIN IMMEDIATE;\n" + schema.DDL
            + "\nINSERT INTO kv(key, value) VALUES ('db_role', %s);" % _sql_literal(role)
            + "\nINSERT INTO kv(key, value) VALUES ('schema_version', '%d');\nCOMMIT;" % schema.SCHEMA_VERSION
        )
        for p in schema.PRAGMAS:  # executescript does not disturb them, re-assert anyway
            conn.execute(p)
    stored = kv_get(conn, "db_role")
    if stored != role:
        raise ShadowGuardError("database role mismatch")


def _sql_literal(value: str) -> str:
    if not re.match(r"^[a-z_]{1,32}$", value):
        raise ValueError("invalid role")
    return "'%s'" % value


@contextlib.contextmanager
def tx(conn: sqlite3.Connection) -> Iterator[sqlite3.Connection]:
    conn.execute("BEGIN IMMEDIATE")
    try:
        yield conn
    except BaseException:
        _rollback(conn)
        raise
    try:
        conn.execute("COMMIT")
    except BaseException:
        _rollback(conn)
        raise


def _rollback(conn: sqlite3.Connection) -> None:
    try:
        if conn.in_transaction:
            conn.execute("ROLLBACK")
    except sqlite3.Error:
        pass


def kv_get(conn: sqlite3.Connection, key: str) -> Optional[str]:
    row = conn.execute("SELECT value FROM kv WHERE key=?", (key,)).fetchone()
    return None if row is None else row[0]


def kv_set(conn: sqlite3.Connection, key: str, value: str) -> None:
    conn.execute("INSERT INTO kv(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", (key, value))


def kv_json(conn: sqlite3.Connection, key: str, default: Any = None) -> Any:
    raw = kv_get(conn, key)
    if raw is None:
        return default
    try:
        return json.loads(raw)
    except ValueError:
        return default


# ---------------------------------------------------------------------------------------------
# Clocks (§3.4): boot id + CLOCK_MONOTONIC (keeps counting during sleep on Darwin)
# ---------------------------------------------------------------------------------------------

def boot_id() -> str:
    out = subprocess.run(["/usr/sbin/sysctl", "-n", "kern.boottime"], capture_output=True, text=True, timeout=5, check=True).stdout
    m = re.search(r"sec\s*=\s*(\d+),\s*usec\s*=\s*(\d+)", out)
    if not m:
        raise RuntimeError("cannot read kern.boottime")
    return "boot:%s.%s" % (m.group(1), m.group(2))


def mono_ms() -> int:
    return int(time.clock_gettime(time.CLOCK_MONOTONIC) * 1000)


def now_ms() -> int:
    return int(time.time() * 1000)


# ---------------------------------------------------------------------------------------------
# Privacy: defense-in-depth redaction of any free text the Broker stores
# ---------------------------------------------------------------------------------------------

_REDACTIONS: Sequence[Tuple[re.Pattern, str]] = (
    (re.compile(r"-----BEGIN [A-Z0-9 ]+-----[\s\S]*?(?:-----END [A-Z0-9 ]+-----|$)"), "[REDACTED_KEY]"),
    (re.compile(r"\b(?:Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}", re.I), "[REDACTED_AUTH]"),
    (re.compile(r"\bhttps?://[^\s<>\"'）)】\]]+", re.I), "[URL]"),
    (re.compile(r"\b(?:sk|pk|rk|ghp|gho|ghs|ghu|github_pat|xox[abposr]|glpat|AKIA|ASIA|t-g|u-)[-_A-Za-z0-9]{12,}"), "[REDACTED_TOKEN]"),
    (re.compile(r"\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}"), "[REDACTED_TOKEN]"),
    (re.compile(r"\b(?:api[_-]?key|secret|password|passwd|token|access[_-]?key)\s*[:=]\s*\S{6,}", re.I), "[REDACTED_SECRET]"),
    (re.compile(r"\b(?:ou|oc|on|omt|cli)_[A-Za-z0-9]{8,}\b"), "[ID]"),
    (re.compile(r"\b[A-Fa-f0-9]{32,}\b"), "[REDACTED_HEX]"),
    (re.compile(r"\b[A-Za-z0-9+/_-]{40,}={0,2}"), "[REDACTED_BLOB]"),
)


def redact_text(text: str) -> str:
    out = text
    for pattern, repl in _REDACTIONS:
        out = pattern.sub(repl, out)
    return out


def redact_payload_body(body: Dict[str, Any]) -> Dict[str, Any]:
    clean = json.loads(json.dumps(body))
    for t in clean.get("triggers", []):
        t["text"] = redact_text(t.get("text", ""))
        t["sender_label"] = redact_text(t.get("sender_label", ""))
    for c in clean.get("context", []):
        c["text"] = redact_text(c.get("text", ""))
        c["sender_label"] = redact_text(c.get("sender_label", ""))
    if "chat_name" in clean:
        clean["chat_name"] = redact_text(clean["chat_name"])
    return clean


# ---------------------------------------------------------------------------------------------
# Health (§4.1.4)
# ---------------------------------------------------------------------------------------------

def health(conn: sqlite3.Connection) -> Dict[str, Any]:
    return kv_json(conn, "classifier_health", {"status": "unknown"}) or {"status": "unknown"}


def set_health(conn: sqlite3.Connection, value: Dict[str, Any]) -> None:
    kv_set(conn, "classifier_health", json.dumps(value, sort_keys=True))


def is_green(conn: sqlite3.Connection, fingerprint: Optional[str] = None) -> bool:
    h = health(conn)
    if h.get("mode") == "no_model":
        return h.get("status") == "green_local"
    if h.get("status") != "green":
        return False
    return fingerprint is None or h.get("fingerprint") == fingerprint


# ---------------------------------------------------------------------------------------------
# Admission (§3.3)
# ---------------------------------------------------------------------------------------------

def _obs_id(producer: str, delivery_id: str) -> str:
    return "obs_" + hashlib.sha256(("%s|%s" % (producer, delivery_id)).encode()).hexdigest()[:24]


def attempt_uuid_for(notify_key: str) -> str:
    return hashlib.sha256(notify_key.encode("utf-8")).hexdigest()[:32]


def insert_outbox(conn: sqlite3.Connection, kind: str, scope: str, epoch: str, entity_key: Optional[str],
                  revision_id: Optional[str], cls: str, text: Optional[str], now: int, status: str = "held",
                  notify_key: Optional[str] = None) -> int:
    """``INSERT ... ON CONFLICT(notify_key) DO NOTHING``; returns the inserted row count (0 or 1)."""
    key = notify_key or "%s|%s|%s|%s|%s" % (kind, scope, entity_key, revision_id, cls)
    cur = conn.execute(
        "INSERT INTO outbox(notify_id, notify_key, kind, recipient_scope, pairing_epoch, entity_key, revision_id,"
        " attempt_uuid, text, status, created_ms) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(notify_key) DO NOTHING",
        ("ntf_" + uuid.uuid4().hex, key, kind, scope, epoch, entity_key, revision_id, attempt_uuid_for(key),
         text, status, now),
    )
    return cur.rowcount


def admit_watch(conn: sqlite3.Connection, env: Dict[str, Any], now: int, model_enabled: bool = True,
                fingerprint: Optional[str] = None) -> str:
    """One ``BEGIN IMMEDIATE`` transaction. Returns ``admitted``, ``held_health``, ``decided``
    (metadata_only, no model), ``stale`` (every trigger older than 25 days) or ``duplicate``.
    The binding is taken ONLY from the envelope. Stale triggers never create an entity, so a
    replay after retention cannot become fresh work; fresh triggers of a mixed batch proceed."""
    schema.validate_watch_envelope(env)
    rb = env["recipient_binding"]
    epoch = rb["pairing_epoch"]
    binding_key = "bot:%s" % epoch
    scope = "bot:%s:%s" % (rb["app_id"], epoch)
    body = redact_payload_body(env["body"])
    metadata_only = body.get("text_mode") == "metadata_only" or not model_enabled
    obs_id = _obs_id(env["producer"], env["delivery_id"])
    with tx(conn):
        try:
            conn.execute(
                "INSERT INTO observation(obs_id, producer, delivery_id, kind, domain, binding_key, recipient_scope,"
                " pairing_epoch, binding_json, payload, received_ms, status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                (obs_id, env["producer"], env["delivery_id"], env["kind"], "im", binding_key, scope, epoch,
                 json.dumps(rb, sort_keys=True), json.dumps(body, ensure_ascii=False, sort_keys=True), now, "admitted"),
            )
        except sqlite3.IntegrityError:
            return "duplicate"
        new_keys: List[str] = []
        fresh = [t for t in body["triggers"] if now - int(t["create_time_ms"]) <= STALE_IM_MS]
        if not fresh:
            conn.execute("UPDATE observation SET status='stale', terminal_ms=? WHERE obs_id=?", (now, obs_id))
            return "stale"
        for t in fresh:
            key = "im:" + t["message_id"]
            cur = conn.execute(
                "INSERT OR IGNORE INTO entity(entity_key, domain, immutable, first_seen_ms, current_revision, updated_ms)"
                " VALUES (?, 'im', 1, ?, 'r0', ?)", (key, now, now))
            legacy = conn.execute("SELECT legacy FROM entity WHERE entity_key=?", (key,)).fetchone()[0]
            is_new = 1 if cur.rowcount == 1 and legacy == 0 else 0
            signal = {"message_id": t["message_id"], "create_time_ms": t["create_time_ms"], "broadcast_also": t["broadcast_also"]}
            conn.execute("INSERT OR IGNORE INTO entity_observation(entity_key, obs_id, is_new, signal_json) VALUES (?,?,?,?)",
                         (key, obs_id, is_new, json.dumps(signal, sort_keys=True)))
            if is_new:
                new_keys.append(key)
                conn.execute("INSERT OR IGNORE INTO revision(entity_key, revision_id, recipient_scope, first_seen_ms)"
                             " VALUES (?, 'r0', ?, ?)", (key, scope, now))
                for purpose in ("classified", "notified"):
                    conn.execute("INSERT OR IGNORE INTO duty(entity_key, revision_id, recipient_scope, purpose, status)"
                                 " VALUES (?, 'r0', ?, ?, 'pending')", (key, scope, purpose))
        if metadata_only:
            # No model: one uniform digest item per new trigger; never held_health (§4.4 / D2-C).
            label = body.get("chat_name") or "群"
            decisions = []
            for t in fresh:
                if "im:" + t["message_id"] in new_keys:
                    decisions.append({"message_id": t["message_id"], "class": "fyi",
                                      "reason": "%s · %s @了你" % (label, t["sender_label"]), "confidence": 1.0})
            _apply_decisions(conn, [obs_id], None, decisions, now, scope, epoch, decided_by="broker",
                             reason_code="metadata_only")
            return "decided"
        if not is_green(conn, fingerprint):
            conn.execute("UPDATE observation SET status='held_health' WHERE obs_id=?", (obs_id,))
            return "held_health"
        return "admitted"


# ---------------------------------------------------------------------------------------------
# Lease (§3.3): explicit group, same binding_key, dynamic `?` placeholders, rowcount fence
# ---------------------------------------------------------------------------------------------

def lease_group(conn: sqlite3.Connection, now: int, scope: Optional[str], limit: int = 10
                ) -> Optional[Tuple[str, List[str], str]]:
    """Leases due observations of exactly ONE full ``recipient_scope`` (``bot:<app_id>:<epoch>``),
    the current one. ``scope=None`` (binding unknown) leases nothing: work is held."""
    if scope is None:
        return None
    with tx(conn):
        rows = conn.execute(
            "SELECT obs_id FROM observation WHERE recipient_scope=?"
            " AND ((status='admitted' AND not_before_ms<=?) OR (status='leased' AND lease_until_ms<?))"
            " ORDER BY received_ms, obs_id LIMIT ?", (scope, now, now, limit)).fetchall()
        if not rows:
            return None
        ids = [r[0] for r in rows]
        token = uuid.uuid4().hex
        ph = ",".join("?" * len(ids))
        cur = conn.execute(
            "UPDATE observation SET status='leased', lease_token=?, lease_until_ms=?, attempts=attempts+1"
            " WHERE obs_id IN (%s) AND recipient_scope=?"
            " AND ((status='admitted' AND not_before_ms<=?) OR (status='leased' AND lease_until_ms<?))" % ph,
            (token, now + LEASE_MS, *ids, scope, now, now))
        if cur.rowcount != len(ids):
            raise Retry("lease rowcount mismatch")
        return token, ids, scope


def load_group(conn: sqlite3.Connection, ids: Sequence[str]) -> Dict[str, Any]:
    """Per observation (lease order): payload and the trigger ids that still need a decision."""
    ph = ",".join("?" * len(ids))
    obs = conn.execute("SELECT obs_id, payload, recipient_scope, pairing_epoch FROM observation WHERE obs_id IN (%s)"
                       " ORDER BY received_ms, obs_id" % ph, tuple(ids)).fetchall()
    scopes = {o["recipient_scope"] for o in obs}
    if len(scopes) != 1 or len(obs) != len(ids):
        raise Retry("a lease must cover exactly one recipient scope")
    scope = obs[0]["recipient_scope"]
    items = []
    for o in obs:
        undecided = [r[0][3:] for r in conn.execute(
            "SELECT eo.entity_key FROM entity_observation eo JOIN revision v ON v.entity_key = eo.entity_key"
            " AND v.revision_id='r0' AND v.recipient_scope=? WHERE eo.obs_id=? AND eo.is_new=1 AND v.class IS NULL"
            " ORDER BY eo.entity_key", (scope, o["obs_id"]))]
        items.append({"obs_id": o["obs_id"], "payload": json.loads(o["payload"]) if o["payload"] else {},
                      "expected": undecided})
    return {
        "items": items,
        "payloads": [i["payload"] for i in items],
        "expected_ids": sorted({m for i in items for m in i["expected"]}),
        "scope": scope,
        "epoch": obs[0]["pairing_epoch"],
    }


def _apply_decisions(conn: sqlite3.Connection, ids: Sequence[str], token: Optional[str], decisions: Sequence[Dict[str, Any]],
                     now: int, scope: str, epoch: str, decided_by: str = "broker", reason_code: str = "model") -> None:
    ph = ",".join("?" * len(ids))
    if token is None:
        cur = conn.execute("UPDATE observation SET status='decided', terminal_ms=? WHERE obs_id IN (%s)"
                           " AND status IN ('admitted','leased')" % ph, (now, *ids))
    else:
        cur = conn.execute("UPDATE observation SET status='decided', terminal_ms=?, lease_token=NULL WHERE obs_id IN (%s)"
                           " AND status='leased' AND lease_token=?" % ph, (now, *ids, token))
    if cur.rowcount != len(ids):
        raise Retry("lease lost before decide")
    for d in decisions:
        key = "im:" + d["message_id"]
        summary = redact_text(d["reason"])[: schema.MAX_REASON]
        conn.execute("UPDATE revision SET class=?, reason_codes=?, summary=?, decided_by=?, decided_ms=?"
                     " WHERE entity_key=? AND revision_id='r0' AND recipient_scope=? AND class IS NULL",
                     (d["class"], json.dumps([reason_code, "conf:%.2f" % d["confidence"]]), summary, decided_by, now, key, scope))
        conn.execute("UPDATE duty SET status='done', done_ms=? WHERE entity_key=? AND revision_id='r0' AND recipient_scope=?"
                     " AND purpose='classified'", (now, key, scope))
        if d["class"] == "ignore":
            conn.execute("UPDATE duty SET status='not_applicable', done_ms=? WHERE entity_key=? AND revision_id='r0'"
                         " AND recipient_scope=? AND purpose='notified'", (now, key, scope))
        else:
            kind = "dm" if d["class"] == "needs_you" else "digest_item"
            # P0.1 shadow: Owner DM notifications are OFF, so every outbox row stays `held`.
            insert_outbox(conn, kind, scope, epoch, key, "r0", d["class"], summary, now, status="held")
        conn.execute("UPDATE entity SET notified_revision='r0', updated_ms=? WHERE entity_key=?", (now, key))
    # Every expected revision of these observations must now carry a class (same scope only).
    left = conn.execute(
        "SELECT COUNT(*) FROM entity_observation eo JOIN revision v ON v.entity_key = eo.entity_key"
        " AND v.revision_id='r0' AND v.recipient_scope=? WHERE eo.obs_id IN (%s) AND eo.is_new=1 AND v.class IS NULL"
        % ph, (scope, *ids)).fetchone()[0]
    if left:
        raise Unsettled("%d expected revisions without a decision" % left)


def decide(conn: sqlite3.Connection, ids: Sequence[str], token: str, decisions: Sequence[Dict[str, Any]], now: int,
           scope: str, epoch: str) -> None:
    """Decision, outbox and notified baseline in ONE transaction fenced by ``lease_token``."""
    with tx(conn):
        _apply_decisions(conn, ids, token, decisions, now, scope, epoch)


def release_failed(conn: sqlite3.Connection, ids: Sequence[str], token: str, now: int, source_label: str = "飞书群") -> str:
    """A failed classification. Retry exhaustion is tracked PER OBSERVATION: only members that used
    their MAX_ATTEMPTS become ``failed`` (with the fixed held DM); the others retry after 60 s.
    Returns ``retry``, ``failed`` or ``mixed``."""
    ph = ",".join("?" * len(ids))
    with tx(conn):
        rows = conn.execute("SELECT obs_id, attempts, recipient_scope, pairing_epoch FROM observation WHERE obs_id IN (%s)"
                            " AND status='leased' AND lease_token=?" % ph, (*ids, token)).fetchall()
        if len(rows) != len(ids):
            raise Retry("lease lost before release")
        failed = [r for r in rows if r["attempts"] >= MAX_ATTEMPTS]
        retry = [r for r in rows if r["attempts"] < MAX_ATTEMPTS]
        for r in failed:
            conn.execute("UPDATE observation SET status='failed', terminal_ms=?, lease_token=NULL WHERE obs_id=?",
                         (now, r["obs_id"]))
            insert_outbox(conn, "dm", r["recipient_scope"], r["pairing_epoch"], None, None, "failed",
                          "有 1 条事项未能自动分类：%s" % source_label, now, status="held",
                          notify_key="dm|%s|failed|%s" % (r["recipient_scope"], r["obs_id"]))
        for r in retry:
            conn.execute("UPDATE observation SET status='admitted', lease_token=NULL, lease_until_ms=NULL,"
                         " not_before_ms=? WHERE obs_id=?", (now + 60_000, r["obs_id"]))
        return "failed" if not retry else ("retry" if not failed else "mixed")


def hold_leased(conn: sqlite3.Connection, ids: Sequence[str], token: str) -> None:
    """Health turned red mid-flight: the group goes back to `held_health` (no attempt consumed)."""
    ph = ",".join("?" * len(ids))
    with tx(conn):
        conn.execute("UPDATE observation SET status='held_health', lease_token=NULL, lease_until_ms=NULL,"
                     " attempts=MAX(attempts-1,0) WHERE obs_id IN (%s) AND status='leased' AND lease_token=?" % ph, (*ids, token))


def unlease(conn: sqlite3.Connection, ids: Sequence[str], token: str) -> None:
    """Hands a leased group back untouched (e.g. a launch cap blocked it); no attempt is consumed."""
    ph = ",".join("?" * len(ids))
    with tx(conn):
        conn.execute("UPDATE observation SET status='admitted', lease_token=NULL, lease_until_ms=NULL,"
                     " attempts=MAX(attempts-1,0) WHERE obs_id IN (%s) AND status='leased' AND lease_token=?" % ph, (*ids, token))


def release_held(conn: sqlite3.Connection, now: int, current_scope: Optional[str]) -> Tuple[int, int]:
    """After a green probe, in ONE transaction: first every `held_health` row older than 7 days
    becomes `expired_health`; then, only when the current binding is KNOWN, rows of that scope go
    back to `admitted` and rows of any other scope become `expired_binding`. With an unknown
    binding (``current_scope=None``) nothing is released or expired by scope: work stays held."""
    with tx(conn):
        conn.execute("UPDATE observation SET status='expired_health', terminal_ms=? WHERE status='held_health'"
                     " AND received_ms < ?", (now, now - HELD_HEALTH_TTL_MS))
        if current_scope is None:
            return 0, 0
        released = conn.execute("UPDATE observation SET status='admitted', not_before_ms=0 WHERE status='held_health'"
                                " AND recipient_scope=?", (current_scope,)).rowcount
        expired = conn.execute("UPDATE observation SET status='expired_binding', terminal_ms=? WHERE status='held_health'"
                               " AND recipient_scope<>?", (now, current_scope)).rowcount
        return released, expired


def reconcile_binding(conn: sqlite3.Connection, now: int, binding: Optional[Dict[str, Any]]) -> Dict[str, int]:
    """Applies the plugin's current binding record (``watch-binding.json``) to outstanding work.

    * unknown (absent / unreadable): nothing changes, nothing is leased (work is held);
    * leased rows are included, live or not (a withdrawn binding wins over any lease);
    * inactive or unpaired: every outstanding observation is revoked (`expired_binding`);
    * active and paired: outstanding work of any OTHER scope is revoked;
    * ``metadata_only``: outstanding full-text work of the current scope is resolved locally,
      exactly like a metadata-only envelope (text dropped, uniform digest item, no model)."""
    counts = {"expired_binding": 0, "resolved_metadata_only": 0}
    if binding is None:
        return counts
    # Leased rows are reconciled too, live or not: the single Broker (instance lock) reconciles only
    # between groups, and a withdrawn binding must win over any lease it holds or a dead one left.
    open_states = "('admitted','held_health','leased')"
    scope = current_scope_of(binding)
    with tx(conn):
        if scope is None:
            counts["expired_binding"] = conn.execute(
                "UPDATE observation SET status='expired_binding', terminal_ms=?, lease_token=NULL"
                " WHERE status IN %s" % open_states, (now,)).rowcount
            return counts
        counts["expired_binding"] = conn.execute(
            "UPDATE observation SET status='expired_binding', terminal_ms=?, lease_token=NULL"
            " WHERE recipient_scope<>? AND status IN %s" % open_states, (now, scope)).rowcount
        if binding.get("watch_text_mode") != "metadata_only":
            return counts
        rows = conn.execute("SELECT obs_id, payload, pairing_epoch FROM observation WHERE recipient_scope=?"
                            " AND status IN %s" % open_states, (scope,)).fetchall()
        for r in rows:
            body = json.loads(r["payload"]) if r["payload"] else {"triggers": [], "context": []}
            for item in body.get("triggers", []) + body.get("context", []):
                item["text"] = ""
            body["context"] = []
            body["text_mode"] = "metadata_only"
            conn.execute("UPDATE observation SET payload=?, status='admitted', lease_token=NULL, lease_until_ms=NULL"
                         " WHERE obs_id=?",
                         (json.dumps(body, ensure_ascii=False, sort_keys=True), r["obs_id"]))
            label = body.get("chat_name") or "群"
            undecided = {k[3:] for (k,) in conn.execute(
                "SELECT eo.entity_key FROM entity_observation eo JOIN revision v ON v.entity_key = eo.entity_key"
                " AND v.revision_id='r0' AND v.recipient_scope=? WHERE eo.obs_id=? AND eo.is_new=1 AND v.class IS NULL",
                (scope, r["obs_id"]))}
            decisions = [{"message_id": t["message_id"], "class": "fyi", "reason": "%s · %s @了你" % (label, t["sender_label"]),
                          "confidence": 1.0} for t in body.get("triggers", []) if t["message_id"] in undecided]
            _apply_decisions(conn, [r["obs_id"]], None, decisions, now, scope, r["pairing_epoch"], decided_by="broker",
                             reason_code="metadata_only")
            counts["resolved_metadata_only"] += 1
        return counts


def current_scope_of(binding: Optional[Dict[str, Any]]) -> Optional[str]:
    """``bot:<app_id>:<epoch>`` of an active, paired binding record; otherwise None."""
    if not binding or binding.get("active") is not True or binding.get("paired") is not True:
        return None
    if not binding.get("pairing_epoch"):
        return None
    return "bot:%s:%s" % (binding["app_id"], binding["pairing_epoch"])


def expire_held(conn: sqlite3.Connection, now: int) -> int:
    """`held_health` older than 7 days becomes terminal `expired_health` (runs BEFORE retention)."""
    with tx(conn):
        cur = conn.execute("UPDATE observation SET status='expired_health', terminal_ms=? WHERE status='held_health'"
                           " AND received_ms < ?", (now, now - HELD_HEALTH_TTL_MS))
        return cur.rowcount


TERMINAL = ("decided", "duplicate", "stale", "failed", "expired_binding", "expired_health")


def retention(conn: sqlite3.Connection, now: int, expire_held_first: bool = True) -> Dict[str, int]:
    """Daily cleanup (§4.4) in one transaction; dependency-protected entity deletion. The 7-day
    `held_health` expiry runs first (``expire_held_first=False`` only isolates the dependency rule in tests)."""
    if expire_held_first:
        expire_held(conn, now)
    d14, d30, d7 = now - 14 * DAY_MS, now - 30 * DAY_MS, now - 7 * DAY_MS
    ph = ",".join("?" * len(TERMINAL))
    counts: Dict[str, int] = {}
    with tx(conn):
        counts["payload"] = conn.execute("UPDATE observation SET payload=NULL WHERE payload IS NOT NULL AND status IN (%s)"
                                         " AND terminal_ms < ?" % ph, (*TERMINAL, d14)).rowcount
        counts["signal"] = conn.execute(
            "UPDATE entity_observation SET signal_json=NULL WHERE signal_json IS NOT NULL AND obs_id IN"
            " (SELECT obs_id FROM observation WHERE status IN (%s) AND terminal_ms < ?)" % ph, (*TERMINAL, d14)).rowcount
        counts["summary"] = conn.execute("UPDATE revision SET summary=NULL, reason_codes=NULL WHERE decided_ms < ?"
                                         " AND (summary IS NOT NULL OR reason_codes IS NOT NULL)", (d14,)).rowcount
        counts["state"] = conn.execute("UPDATE entity SET state_json=NULL WHERE state_json IS NOT NULL AND updated_ms < ?",
                                       (d14,)).rowcount
        counts["outbox_text"] = conn.execute("UPDATE outbox SET text=NULL WHERE text IS NOT NULL AND settled_ms < ?",
                                             (d7,)).rowcount
        counts["calibration"] = conn.execute("DELETE FROM calibration WHERE status='resolved' AND resolved_ms < ?",
                                             (d30,)).rowcount
        counts["observation"] = conn.execute("DELETE FROM observation WHERE status IN (%s) AND terminal_ms < ?" % ph,
                                             (*TERMINAL, d30)).rowcount
        counts["entity"] = conn.execute(
            "DELETE FROM entity WHERE first_seen_ms < ?"
            " AND NOT EXISTS (SELECT 1 FROM entity_observation eo JOIN observation o ON o.obs_id = eo.obs_id"
            "   WHERE eo.entity_key = entity.entity_key AND o.status IN ('admitted','leased','held_health'))"
            " AND NOT EXISTS (SELECT 1 FROM duty d WHERE d.entity_key = entity.entity_key AND d.status IN ('pending','leased'))"
            " AND NOT EXISTS (SELECT 1 FROM outbox x WHERE x.entity_key = entity.entity_key"
            "   AND x.status IN ('held','pending','sending','in_batch'))", (d30,)).rowcount
        counts["outbox"] = conn.execute("DELETE FROM outbox WHERE settled_ms IS NOT NULL AND settled_ms < ?", (d30,)).rowcount
        counts["send_log"] = conn.execute("DELETE FROM send_log WHERE at_ms < ?", (now - DAY_MS,)).rowcount
        counts["reconcile"] = conn.execute("DELETE FROM reconcile_job WHERE finished_ms IS NOT NULL AND finished_ms < ?",
                                           (d7,)).rowcount
    conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    return counts


# ---------------------------------------------------------------------------------------------
# Mutable entities (§3.2 transition rule) — exercised in P0.1 tests, used from P0.2 on
# ---------------------------------------------------------------------------------------------

def observe_transition(conn: sqlite3.Connection, entity_key: str, domain: str, digest: str, scope: str, epoch: str,
                       cls: str, now: int) -> Tuple[str, int]:
    """Applies the transition rule and inserts the entity notification. Returns (revision_id, outbox rows inserted)."""
    with tx(conn):
        conn.execute("INSERT OR IGNORE INTO entity(entity_key, domain, immutable, first_seen_ms, updated_ms)"
                     " VALUES (?,?,0,?,?)", (entity_key, domain, now, now))
        row = conn.execute("SELECT current_digest, transition_seq, current_revision FROM entity WHERE entity_key=?",
                           (entity_key,)).fetchone()
        if row["current_digest"] == digest and row["current_revision"]:
            revision = row["current_revision"]
        else:
            seq = row["transition_seq"] + 1
            revision = "t%d" % seq
            conn.execute("UPDATE entity SET transition_seq=?, current_digest=?, current_revision=?, updated_ms=?"
                         " WHERE entity_key=?", (seq, digest, revision, now, entity_key))
        conn.execute("INSERT OR IGNORE INTO revision(entity_key, revision_id, recipient_scope, content_digest, first_seen_ms)"
                     " VALUES (?,?,?,?,?)", (entity_key, revision, scope, digest, now))
        for purpose in ("classified", "notified", "poll_duties"):
            conn.execute("INSERT OR IGNORE INTO duty(entity_key, revision_id, recipient_scope, purpose, status)"
                         " VALUES (?,?,?,?, 'pending')", (entity_key, revision, scope, purpose))
        inserted = insert_outbox(conn, "dm", scope, epoch, entity_key, revision, cls, None, now, status="held")
        return revision, inserted


# ---------------------------------------------------------------------------------------------
# Recoverable send claim (§3.4). P0.1 never sends; the SQL is here so the triggers and the
# dual-clock deadline are exercised against the exact production schema.
# ---------------------------------------------------------------------------------------------

CLAIM_SQL = """
UPDATE outbox
   SET status='sending', send_lease_until_ms=:now+90000, attempts=attempts+1,
       first_attempt_ms=COALESCE(first_attempt_ms,:now),
       retry_deadline_ms=COALESCE(retry_deadline_ms,:now+3000000),
       retry_deadline_boot_id=COALESCE(retry_deadline_boot_id,:boot),
       retry_deadline_mono_ms=COALESCE(retry_deadline_mono_ms,:mono+3000000)
 WHERE notify_id=:id AND status='pending' AND next_attempt_ms<=:now
   AND pairing_epoch=:current_epoch
   AND (has_uncertain_attempt=0
        OR (:now < retry_deadline_ms AND :boot = retry_deadline_boot_id AND :mono < retry_deadline_mono_ms))
"""


def claim_send(conn: sqlite3.Connection, notify_id: str, now: int, boot: str, mono: int, current_epoch: str) -> int:
    with tx(conn):
        return conn.execute(CLAIM_SQL, {"id": notify_id, "now": now, "boot": boot, "mono": mono,
                                        "current_epoch": current_epoch}).rowcount


# ---------------------------------------------------------------------------------------------
# Launch caps (§4.3): reserved BEFORE every launch (hard caps in SQLite)
# ---------------------------------------------------------------------------------------------

def reserve_launch(conn: sqlite3.Connection, now: int, hourly_cap: int, daily_cap: int) -> Tuple[bool, Optional[int]]:
    """Rolling windows (the last 3,600 s and 86,400 s), reserved BEFORE every launch. Returns
    ``(True, None)`` or ``(False, earliest_slot_ms)`` when a cap is exhausted."""
    if hourly_cap <= 0 or daily_cap <= 0:
        return False, None  # a non-positive cap is never a slot (configuration rejects it anyway)
    with tx(conn):
        stamps = [int(t) for t in kv_json(conn, "launches", []) if isinstance(t, int) and t > now - DAY_MS]
        stamps.sort()
        hour = [t for t in stamps if t > now - HOUR_MS]
        waits = []
        if len(hour) >= hourly_cap:
            waits.append(hour[len(hour) - hourly_cap] + HOUR_MS)
        if len(stamps) >= daily_cap:
            waits.append(stamps[len(stamps) - daily_cap] + DAY_MS)
        if waits:
            kv_set(conn, "launches", json.dumps(stamps))
            return False, max(waits)
        stamps.append(now)
        kv_set(conn, "launches", json.dumps(stamps))
        return True, None


def status_counts(conn: sqlite3.Connection) -> Dict[str, Any]:
    obs = {r[0]: r[1] for r in conn.execute("SELECT status, COUNT(*) FROM observation GROUP BY status")}
    classes = {r[0] or "undecided": r[1] for r in conn.execute("SELECT class, COUNT(*) FROM revision GROUP BY class")}
    outbox = {r[0]: r[1] for r in conn.execute("SELECT status, COUNT(*) FROM outbox GROUP BY status")}
    triggers = conn.execute("SELECT COUNT(*) FROM entity_observation").fetchone()[0]
    return {"observations": obs, "classes": classes, "outbox": outbox, "triggers": triggers,
            "health": {k: v for k, v in health(conn).items() if k in ("status", "mode", "checked_ms", "reason")}}
