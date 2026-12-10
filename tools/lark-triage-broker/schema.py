"""Triage Broker schema (design r5/r6.1 §3.2, verbatim DDL) and strict validators. Python 3.9 stdlib."""

import json
import re
from typing import Any, Dict, List, Optional, Sequence

SCHEMA_VERSION = 1

PRAGMAS = (
    "PRAGMA foreign_keys = ON",
    "PRAGMA journal_mode = WAL",
    "PRAGMA synchronous = FULL",
    "PRAGMA fullfsync = ON",
    "PRAGMA secure_delete = ON",
    "PRAGMA busy_timeout = 5000",
)

# The 14 tables, 2 triggers and 4 indexes of §3.2 (r5, unchanged in r6/r6.1).
DDL = r"""
CREATE TABLE observation(
  obs_id          TEXT PRIMARY KEY NOT NULL,
  producer        TEXT NOT NULL CHECK (producer IN ('plugin_watch','supervisor','poll')),
  delivery_id     TEXT NOT NULL,
  kind            TEXT NOT NULL CHECK (kind IN ('watch','user_event','gap','alert','poll_candidate')),
  domain          TEXT NOT NULL,
  binding_key     TEXT NOT NULL,
  recipient_scope TEXT NOT NULL,
  pairing_epoch   TEXT NOT NULL,
  binding_json    TEXT NOT NULL,
  payload         TEXT,
  received_ms     INTEGER NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('admitted','leased','decided','duplicate','stale','failed','expired_binding','held_health','expired_health')),
  terminal_ms     INTEGER,
  not_before_ms   INTEGER NOT NULL DEFAULT 0,
  lease_token     TEXT,
  lease_until_ms  INTEGER,
  attempts        INTEGER NOT NULL DEFAULT 0,
  UNIQUE (producer, delivery_id)
);
CREATE TABLE entity(
  entity_key        TEXT PRIMARY KEY NOT NULL,
  domain            TEXT NOT NULL,
  immutable         INTEGER NOT NULL CHECK (immutable IN (0,1)),
  legacy            INTEGER NOT NULL DEFAULT 0 CHECK (legacy IN (0,1)),
  first_seen_ms     INTEGER NOT NULL,
  hw_business_ms    INTEGER,
  hw_event_id       TEXT,
  current_digest    TEXT,
  transition_seq    INTEGER NOT NULL DEFAULT 0,
  current_revision  TEXT,
  notified_revision TEXT,
  state_json        TEXT,
  ambiguous         INTEGER NOT NULL DEFAULT 0,
  updated_ms        INTEGER NOT NULL
);
CREATE TABLE entity_observation(
  entity_key  TEXT NOT NULL REFERENCES entity(entity_key) ON DELETE CASCADE,
  obs_id      TEXT NOT NULL REFERENCES observation(obs_id) ON DELETE CASCADE,
  is_new      INTEGER NOT NULL CHECK (is_new IN (0,1)),
  signal_json TEXT,
  PRIMARY KEY (entity_key, obs_id)
);
CREATE TABLE revision(
  entity_key      TEXT NOT NULL REFERENCES entity(entity_key) ON DELETE CASCADE,
  revision_id     TEXT NOT NULL,
  recipient_scope TEXT NOT NULL,
  content_digest  TEXT,
  first_seen_ms   INTEGER NOT NULL,
  class           TEXT CHECK (class IN ('needs_you','fyi','ignore')),
  reason_codes    TEXT,
  summary         TEXT,
  decided_by      TEXT CHECK (decided_by IN ('broker','poll','legacy')),
  decided_ms      INTEGER,
  PRIMARY KEY (entity_key, revision_id, recipient_scope)
);
CREATE TABLE duty(
  entity_key      TEXT NOT NULL,
  revision_id     TEXT NOT NULL,
  recipient_scope TEXT NOT NULL,
  purpose         TEXT NOT NULL CHECK (purpose IN ('classified','notified','poll_duties')),
  status          TEXT NOT NULL CHECK (status IN ('pending','leased','done','not_applicable','legacy_settled')),
  lease_token     TEXT,
  lease_until_ms  INTEGER,
  done_ms         INTEGER,
  PRIMARY KEY (entity_key, revision_id, recipient_scope, purpose),
  FOREIGN KEY (entity_key, revision_id, recipient_scope)
    REFERENCES revision(entity_key, revision_id, recipient_scope) ON DELETE CASCADE
);
CREATE TABLE outbox(
  notify_id              TEXT PRIMARY KEY NOT NULL,
  notify_key             TEXT NOT NULL UNIQUE,
  kind                   TEXT NOT NULL CHECK (kind IN ('dm','digest_item','digest','alert')),
  recipient_scope        TEXT NOT NULL,
  pairing_epoch          TEXT NOT NULL,
  entity_key             TEXT,
  revision_id            TEXT,
  attempt_uuid           TEXT UNIQUE CHECK (attempt_uuid IS NULL OR length(attempt_uuid) = 32),
  text                   TEXT,
  status                 TEXT NOT NULL CHECK (status IN ('held','pending','sending','sent','ambiguous','expired_binding','in_batch')),
  batch_id               TEXT REFERENCES outbox(notify_id) ON DELETE SET NULL,
  first_attempt_ms       INTEGER,
  retry_deadline_ms      INTEGER,
  retry_deadline_boot_id TEXT,
  retry_deadline_mono_ms INTEGER,
  has_uncertain_attempt  INTEGER NOT NULL DEFAULT 0 CHECK (has_uncertain_attempt IN (0,1)),
  send_lease_until_ms    INTEGER,
  next_attempt_ms        INTEGER NOT NULL DEFAULT 0,
  attempts               INTEGER NOT NULL DEFAULT 0,
  last_outcome           TEXT,
  message_id             TEXT,
  settled_ms             INTEGER,
  created_ms             INTEGER NOT NULL,
  CHECK (has_uncertain_attempt = 0 OR (retry_deadline_ms IS NOT NULL AND retry_deadline_boot_id IS NOT NULL AND retry_deadline_mono_ms IS NOT NULL))
);
CREATE TRIGGER outbox_uncertain_monotonic BEFORE UPDATE OF has_uncertain_attempt ON outbox
  WHEN OLD.has_uncertain_attempt = 1 AND NEW.has_uncertain_attempt = 0
  BEGIN SELECT RAISE(ABORT, 'has_uncertain_attempt is monotonic'); END;
CREATE TRIGGER outbox_deadline_frozen BEFORE UPDATE OF retry_deadline_ms, retry_deadline_boot_id, retry_deadline_mono_ms ON outbox
  WHEN OLD.has_uncertain_attempt = 1
   AND (NEW.retry_deadline_ms IS NOT OLD.retry_deadline_ms
        OR NEW.retry_deadline_boot_id IS NOT OLD.retry_deadline_boot_id
        OR NEW.retry_deadline_mono_ms IS NOT OLD.retry_deadline_mono_ms)
  BEGIN SELECT RAISE(ABORT, 'retry deadline frozen after uncertainty'); END;
CREATE TABLE send_log(at_ms INTEGER NOT NULL, notify_id TEXT NOT NULL, pairing_epoch TEXT NOT NULL);
CREATE TABLE sweep(
  sweep_id        TEXT PRIMARY KEY NOT NULL,
  domain          TEXT NOT NULL,
  binding_key     TEXT NOT NULL,
  recipient_scope TEXT NOT NULL,
  lower_ms        INTEGER NOT NULL,
  upper_ms        INTEGER NOT NULL,
  wall_ms         INTEGER NOT NULL,
  cont_s          REAL NOT NULL,
  uptime_s        REAL NOT NULL,
  boot_id         TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('open','committed','abandoned','quarantined')),
  committed_ms    INTEGER
);
CREATE TABLE sweep_shard(
  sweep_id   TEXT NOT NULL REFERENCES sweep(sweep_id) ON DELETE CASCADE,
  shard      TEXT NOT NULL CHECK (shard IN ('p2p','at_me','flags')),
  status     TEXT NOT NULL CHECK (status IN ('open','capped','complete','failed')),
  pages      INTEGER NOT NULL DEFAULT 0,
  page_token TEXT,
  PRIMARY KEY (sweep_id, shard)
);
CREATE TABLE reconcile_job(
  job_id          TEXT PRIMARY KEY NOT NULL,
  domain          TEXT NOT NULL,
  gap_id          TEXT NOT NULL,
  recipient_scope TEXT NOT NULL,
  page_token      TEXT,
  pages_done      INTEGER NOT NULL DEFAULT 0,
  cursor_state    TEXT NOT NULL CHECK (cursor_state IN ('open','exhausted','capped')),
  status          TEXT NOT NULL CHECK (status IN ('running','complete','partial')),
  created_ms      INTEGER NOT NULL,
  finished_ms     INTEGER
);
CREATE TABLE reconcile_item(
  job_id      TEXT NOT NULL REFERENCES reconcile_job(job_id) ON DELETE CASCADE,
  resource_id TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('pending','done','failed')),
  PRIMARY KEY (job_id, resource_id)
);
CREATE TABLE calibration(cal_id TEXT PRIMARY KEY NOT NULL, payload TEXT, status TEXT NOT NULL CHECK (status IN ('open','resolved')), created_ms INTEGER NOT NULL, resolved_ms INTEGER);
CREATE TABLE counter(name TEXT PRIMARY KEY NOT NULL, value INTEGER NOT NULL);
CREATE TABLE kv(key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL);
CREATE INDEX obs_due ON observation(status, not_before_ms, lease_until_ms);
CREATE INDEX obs_scope ON observation(recipient_scope, status);
CREATE INDEX outbox_due ON outbox(status, next_attempt_ms, send_lease_until_ms);
CREATE INDEX duty_open ON duty(purpose, status, recipient_scope);
"""

TABLES = (
    "observation", "entity", "entity_observation", "revision", "duty", "outbox", "send_log",
    "sweep", "sweep_shard", "reconcile_job", "reconcile_item", "calibration", "counter", "kv",
)

# ---------------------------------------------------------------------------------------------
# Inbox envelope (unified outer envelope §1.4; P0.1 admits producer plugin_watch / kind watch)
# ---------------------------------------------------------------------------------------------

INBOX_NAME_RE = re.compile(r"^[a-z0-9_.:-]{1,120}\.json$")
DELIVERY_ID_RE = re.compile(r"^wch_[0-9a-f]{24}$")
MESSAGE_ID_RE = re.compile(r"^om_[A-Za-z0-9_-]{1,120}$")
CHAT_ID_RE = re.compile(r"^oc_[A-Za-z0-9_-]{1,64}$")
APP_ID_RE = re.compile(r"^cli_[A-Za-z0-9_]{1,64}$")
EPOCH_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$")
# Poison-file read ceiling for any producer (bounded read, then quarantine).
MAX_INBOX_BYTES = 64 * 1024
# The plugin watch producer's own wire limit (it never writes more than 16 KB of UTF-8).
PLUGIN_MAX_BYTES = 16 * 1024
MAX_JSON_DEPTH = 32
THREAD_ID_RE = re.compile(r"^omt_[A-Za-z0-9_-]{1,120}$")
DEGRADED_RE = re.compile(r"^[a-z_]{1,64}$")
FORBIDDEN_KEYS = {"open_id", "sender_open_id", "request_id", "conversation_key", "thread_link"}

ENVELOPE_KEYS = {"schema_version", "producer", "kind", "delivery_id", "produced_at_ms", "recipient_binding", "body"}
BODY_KEYS = {
    "chat_id", "chat_name", "container", "context_scope", "thread_id", "root_id", "text_mode", "triggers",
    "context", "chronology", "trigger_in_context", "context_gap", "degraded_reason", "truncated", "split", "overflow",
}
BODY_REQUIRED = {"chat_id", "container", "context_scope", "triggers", "context", "trigger_in_context", "context_gap", "truncated"}
TRIGGER_KEYS = {"message_id", "create_time_ms", "sender_label", "msg_type", "text", "broadcast_also", "tie"}
CONTEXT_KEYS = {"message_id", "create_time_ms", "sender_label", "msg_type", "text", "tie"}


class EnvelopeError(ValueError):
    pass


def _max_depth(text: str) -> int:
    """Nesting depth of a JSON text without recursion (strings and escapes are skipped)."""
    depth = deepest = 0
    in_str = esc = False
    for ch in text:
        if in_str:
            if esc:
                esc = False
            elif ch == "\\":
                esc = True
            elif ch == '"':
                in_str = False
        elif ch == '"':
            in_str = True
        elif ch in "[{":
            depth += 1
            deepest = max(deepest, depth)
        elif ch in "]}":
            depth -= 1
    return deepest


def strict_json_loads(text: str, max_depth: int = MAX_JSON_DEPTH) -> Any:
    """One JSON value: bounded nesting, no duplicate object keys, no NaN / Infinity."""
    if _max_depth(text) > max_depth:
        raise ValueError("JSON nesting too deep")

    def pairs(items: List[Any]) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        for k, v in items:
            if k in out:
                raise ValueError("duplicate JSON key")
            out[k] = v
        return out

    def no_constant(name: str) -> Any:
        raise ValueError("non-standard JSON constant")

    try:
        return json.loads(text, object_pairs_hook=pairs, parse_constant=no_constant)
    except RecursionError:
        raise ValueError("JSON nesting too deep")


def _encodable(value: Any) -> bool:
    """Every string (keys included) must be storable as UTF-8 (no lone surrogates)."""
    stack = [value]
    while stack:
        v = stack.pop()
        if isinstance(v, str):
            try:
                v.encode("utf-8")
            except UnicodeEncodeError:
                return False
        elif isinstance(v, dict):
            stack.extend(v.keys())
            stack.extend(v.values())
        elif isinstance(v, list):
            stack.extend(v)
    return True


def _has_forbidden_key(value: Any) -> bool:
    """Actual object keys only: a message whose text is the word "open_id" is legitimate."""
    stack = [value]
    while stack:
        v = stack.pop()
        if isinstance(v, dict):
            if FORBIDDEN_KEYS & set(v.keys()):
                return True
            stack.extend(v.values())
        elif isinstance(v, list):
            stack.extend(v)
    return False


def parse_inbox_bytes(raw: bytes, producer_limit: int = PLUGIN_MAX_BYTES) -> Dict[str, Any]:
    """Untrusted inbox bytes -> validated envelope, or EnvelopeError (a per-entry DATA failure)."""
    if len(raw) > producer_limit:
        raise EnvelopeError("larger than the producer wire limit")
    try:
        text = raw.decode("utf-8")
        env = strict_json_loads(text)
    except (UnicodeDecodeError, ValueError):
        raise EnvelopeError("not strict UTF-8 JSON")
    if not _encodable(env):
        raise EnvelopeError("unencodable string")
    return validate_watch_envelope(env)


def _req(cond: bool, what: str) -> None:
    if not cond:
        raise EnvelopeError(what)


def _str(v: Any, max_len: int) -> bool:
    return isinstance(v, str) and len(v) <= max_len


MAX_TIMESTAMP_MS = 4_102_444_800_000  # 2100-01-01T00:00:00Z: representable on every platform clock


def _ts(v: Any) -> bool:
    """A representable producer timestamp (epoch ms): rendering can never overflow on it."""
    return isinstance(v, int) and not isinstance(v, bool) and 0 <= v <= MAX_TIMESTAMP_MS


def _int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def validate_watch_envelope(env: Any) -> Dict[str, Any]:
    """Strict check of a plugin watch envelope. Raises EnvelopeError naming the first problem."""
    _req(isinstance(env, dict), "envelope is not an object")
    _req(set(env.keys()) == ENVELOPE_KEYS, "envelope keys")
    _req(env["schema_version"] == SCHEMA_VERSION, "schema_version")
    _req(env["producer"] == "plugin_watch", "producer")
    _req(env["kind"] == "watch", "kind")
    _req(isinstance(env["delivery_id"], str) and DELIVERY_ID_RE.match(env["delivery_id"]) is not None, "delivery_id")
    _req(_ts(env["produced_at_ms"]), "produced_at_ms")
    rb = env["recipient_binding"]
    _req(isinstance(rb, dict) and set(rb.keys()) == {"type", "app_id", "pairing_epoch"}, "recipient_binding keys")
    _req(rb["type"] == "bot_owner", "recipient_binding.type")
    _req(isinstance(rb["app_id"], str) and APP_ID_RE.match(rb["app_id"]) is not None, "recipient_binding.app_id")
    _req(isinstance(rb["pairing_epoch"], str) and EPOCH_RE.match(rb["pairing_epoch"]) is not None, "recipient_binding.pairing_epoch")
    body = env["body"]
    _req(isinstance(body, dict), "body")
    _req(set(body.keys()) <= BODY_KEYS and BODY_REQUIRED <= set(body.keys()), "body keys")
    _req(isinstance(body["chat_id"], str) and CHAT_ID_RE.match(body["chat_id"]) is not None, "body.chat_id")
    _req(_str(body.get("chat_name", ""), 256), "body.chat_name")
    _req(body["container"] in ("chat", "thread"), "body.container")
    _req(body["context_scope"] in ("thread", "reply_chain", "chat_recent"), "body.context_scope")
    _req(body.get("text_mode", "full") in ("full", "metadata_only"), "body.text_mode")
    for k in ("trigger_in_context", "context_gap", "truncated"):
        _req(isinstance(body[k], bool), "body." + k)
    _req(_int(body.get("overflow", 0)), "body.overflow")
    if "thread_id" in body:
        _req(isinstance(body["thread_id"], str) and THREAD_ID_RE.match(body["thread_id"]) is not None, "body.thread_id")
    if "root_id" in body:
        _req(isinstance(body["root_id"], str) and MESSAGE_ID_RE.match(body["root_id"]) is not None, "body.root_id")
    if "degraded_reason" in body:
        _req(isinstance(body["degraded_reason"], str) and DEGRADED_RE.match(body["degraded_reason"]) is not None,
             "body.degraded_reason")
    if "chronology" in body:
        _req(body["chronology"] == "create_time_best_effort", "body.chronology")
    if "split" in body:
        sp = body["split"]
        _req(isinstance(sp, dict) and set(sp.keys()) == {"index", "total"} and _int(sp["index"]) and _int(sp["total"])
             and 1 <= sp["index"] <= sp["total"] <= 100, "body.split")
    triggers = body["triggers"]
    _req(isinstance(triggers, list) and 1 <= len(triggers) <= 50, "body.triggers")
    seen = set()
    for t in triggers:
        _req(isinstance(t, dict) and set(t.keys()) <= TRIGGER_KEYS and (TRIGGER_KEYS - {"tie"}) <= set(t.keys()), "trigger keys")
        _req(isinstance(t["message_id"], str) and MESSAGE_ID_RE.match(t["message_id"]) is not None, "trigger.message_id")
        _req(t["message_id"] not in seen, "duplicate trigger")
        seen.add(t["message_id"])
        _req(_ts(t["create_time_ms"]), "trigger.create_time_ms")
        _req(_str(t["sender_label"], 64) and _str(t["msg_type"], 32) and _str(t["text"], 8000), "trigger fields")
        _req(isinstance(t["broadcast_also"], bool), "trigger.broadcast_also")
        _req(t.get("tie", True) is True, "trigger.tie")
        if body.get("text_mode") == "metadata_only":
            _req(t["text"] == "", "metadata_only trigger carries text")
    ctx = body["context"]
    _req(isinstance(ctx, list) and len(ctx) <= 50, "body.context")
    for c in ctx:
        _req(isinstance(c, dict) and set(c.keys()) <= CONTEXT_KEYS and (CONTEXT_KEYS - {"tie"}) <= set(c.keys()), "context keys")
        _req(isinstance(c["message_id"], str) and MESSAGE_ID_RE.match(c["message_id"]) is not None, "context.message_id")
        _req(_ts(c["create_time_ms"]) and _str(c["sender_label"], 64) and _str(c["msg_type"], 32) and _str(c["text"], 2000), "context fields")
        _req(c.get("tie", True) is True, "context.tie")
        if body.get("text_mode") == "metadata_only":
            _req(c["text"] == "", "metadata_only context carries text")
    _req(not _has_forbidden_key(body), "forbidden body field")
    _req(_encodable(env), "unencodable string")
    return env


# ---------------------------------------------------------------------------------------------
# Classifier output (strict, local validation is the only authority)
# ---------------------------------------------------------------------------------------------

CLASSES = ("needs_you", "fyi", "ignore")
MAX_REASON = 200


class DecisionError(ValueError):
    pass


def validate_decisions(value: Any, expected_ids: Sequence[str]) -> List[Dict[str, Any]]:
    """``{"decisions":[{"message_id","class","reason","confidence"}]}`` with exactly one decision per
    expected trigger id (set equality, no extras, no duplicates)."""
    if not isinstance(value, dict) or set(value.keys()) != {"decisions"}:
        raise DecisionError("top level must be exactly {decisions}")
    decisions = value["decisions"]
    if not isinstance(decisions, list):
        raise DecisionError("decisions must be a list")
    out: List[Dict[str, Any]] = []
    seen = set()
    for d in decisions:
        if not isinstance(d, dict) or set(d.keys()) != {"message_id", "class", "reason", "confidence"}:
            raise DecisionError("decision keys")
        mid = d["message_id"]
        if not isinstance(mid, str) or mid in seen:
            raise DecisionError("decision message_id")
        seen.add(mid)
        if d["class"] not in CLASSES:
            raise DecisionError("decision class")
        if not isinstance(d["reason"], str) or len(d["reason"]) > MAX_REASON:
            raise DecisionError("decision reason")
        conf = d["confidence"]
        if isinstance(conf, bool) or not isinstance(conf, (int, float)) or not (0.0 <= float(conf) <= 1.0):
            raise DecisionError("decision confidence")
        out.append({"message_id": mid, "class": d["class"], "reason": d["reason"], "confidence": float(conf)})
    if seen != set(expected_ids):
        raise DecisionError("decision ids differ from the expected trigger ids")
    return out


def parse_bare_json(text: Optional[str]) -> Any:
    """Exactly one bare JSON value (surrounding whitespace only)."""
    if not isinstance(text, str):
        raise DecisionError("final text missing")
    stripped = text.strip()
    if not stripped.startswith("{"):
        raise DecisionError("final text is not a bare JSON object")
    try:
        return strict_json_loads(stripped)
    except ValueError as exc:
        raise DecisionError("final text is not valid JSON") from exc
