"""Self-tests for the shadow pilot (design §4.4). Output is PASS/FAIL or counts only, never content.

* privacy:   synthetic sentinels through the whole pipeline; zero hits in decoded free-text fields
* retention: fake clock past every retention period; zero sentinel hits, FK on, no orphans
* seatbelt:  the production policy shape denies out-of-root reads/writes, ~/.orca, the DB, spawn,
             other loopback ports, UDP (v4/v6), IPv6 and direct network; only the forwarder is reachable
* mock_wire: real DSH 0.2.2-rc.5 under Seatbelt via the trusted forwarder against a local mock TLS
             Messages server: no `tools`, exact `system`/model/effort, the key never enters the
             sandbox, a tool call is rejected and executes nothing
"""

import hashlib
import json
import os
import shutil
import sys
import tempfile
import uuid
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import broker_db  # noqa: E402
import dsh_classifier as dc  # noqa: E402
from dsh_classifier import read_json, read_text  # noqa: E402
from mock_messages import MOCK_MODEL  # noqa: E402

APP_ID = "cli_selftest0000"
EPOCH = "33333333-3333-4333-8333-333333333333"
MOCK_HOST = "mock-messages.triage.test"
MOCK_KEY = "selftest-key-not-a-secret"
# The synthetic envelopes carry this fixed time, so a Broker that ingests one must run on a clock
# pinned to it: on the wall clock the envelope would age past the stale-IM limit.
T0_MS = 1_795_666_800_000

SENTINELS = (
    "Bearer SENTINELbearer0123456789abcdef",
    "https://hooks.sentinel.example/abc",
    "ou_sentinel0123456789",
    "oc_sentinel0123456789",
    "-----BEGIN PRIVATE KEY-----\nSENTINELPEMBODY\n-----END PRIVATE KEY-----",
)
SENTINEL_MARKERS = ("SENTINELbearer", "hooks.sentinel.example", "ou_sentinel", "oc_sentinel", "SENTINELPEMBODY")


def make_envelope(message_ids: Sequence[str], text: str = "请帮忙看下合同", epoch: str = EPOCH, app_id: str = APP_ID,
                  context_text: str = "上下文", text_mode: str = "full", produced_at_ms: int = T0_MS) -> Dict[str, Any]:
    delivery = "wch_" + hashlib.sha256(("|".join([app_id, "oc_selftest", "main", ",".join(sorted(message_ids))])).encode()).hexdigest()[:24]
    full = text_mode == "full"
    return {
        "schema_version": 1,
        "producer": "plugin_watch",
        "kind": "watch",
        "delivery_id": delivery,
        "produced_at_ms": produced_at_ms,
        "recipient_binding": {"type": "bot_owner", "app_id": app_id, "pairing_epoch": epoch},
        "body": {
            "chat_id": "oc_selftest",
            "chat_name": "自测群",
            "container": "chat",
            "context_scope": "chat_recent",
            "text_mode": text_mode,
            "triggers": [{"message_id": m, "create_time_ms": produced_at_ms - 1000 + i, "sender_label": "User %d" % (i + 1),
                          "msg_type": "text", "text": text if full else "", "broadcast_also": False}
                         for i, m in enumerate(message_ids)],
            "context": [{"message_id": "om_ctx_selftest", "create_time_ms": produced_at_ms - 60_000, "sender_label": "User 9",
                         "msg_type": "text", "text": context_text if full else ""}],
            "chronology": "create_time_best_effort",
            "trigger_in_context": True,
            "context_gap": False,
            "truncated": False,
            "overflow": 0,
        },
    }


def write_binding(root: str, app_id: str = APP_ID, epoch: Optional[str] = EPOCH, text_mode: str = "full",
                  active: bool = True, paired: bool = True) -> str:
    """The plugin's ``watch-binding.json`` (same shape as owner-watch.ts writeBindingDescriptor)."""
    path = os.path.join(root, "watch-binding.json")
    doc = {"schema_version": 1, "kind": "watch_binding", "active": active, "app_id": app_id, "paired": paired,
           "pairing_epoch": epoch if paired else None, "watch_text_mode": text_mode, "updated_at_ms": T0_MS}
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(doc, fh)
    os.chmod(tmp, 0o600)
    os.replace(tmp, path)
    return path


class FakeReport:
    """What the trusted forwarder would have audited for one accepted request."""

    def __init__(self) -> None:
        self.proxy_audit = [("allow", "approved", 200, 1, 1)]


def write_inbox(root: str, env: Dict[str, Any], name: Optional[str] = None) -> str:
    d = os.path.join(root, "inbox", "plugin")
    os.makedirs(d, mode=0o700, exist_ok=True)
    path = os.path.join(d, name or "%d-%s.json" % (env["produced_at_ms"], env["delivery_id"]))
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(env, fh)
    os.chmod(path, 0o600)
    return path


class FakeClassifier:
    """Returns a fixed class per message id; counts calls; never sees a key it stores."""

    def __init__(self, classes: Dict[str, str], reason: str = "需要你审批合同", fail_kind: Optional[str] = None) -> None:
        self.classes = classes
        self.reason = reason
        self.fail_kind = fail_kind
        self.calls: List[Tuple[str, List[str]]] = []
        self.last_report: Optional[FakeReport] = None

    def classify(self, text: str, expected: Sequence[str], key: str) -> List[Dict[str, Any]]:
        self.calls.append((text, list(expected)))
        self.last_report = FakeReport()
        if self.fail_kind:
            raise dc.ClassifierError(self.fail_kind)
        return [{"message_id": m, "class": self.classes.get(m, "fyi"), "reason": self.reason, "confidence": 0.9} for m in expected]


def free_text_dump(conn: Any, log_path: Optional[str] = None) -> str:
    """Decoded free-text fields only (§4.4): payload texts, signal_json, summary, state_json, outbox.text,
    calibration.payload, and the log lines."""
    parts: List[str] = []
    for (payload,) in conn.execute("SELECT payload FROM observation WHERE payload IS NOT NULL"):
        body = json.loads(payload)
        parts.append(body.get("chat_name", ""))
        for item in body.get("triggers", []) + body.get("context", []):
            parts.append(item.get("text", ""))
            parts.append(item.get("sender_label", ""))
    for sql in ("SELECT signal_json FROM entity_observation", "SELECT summary FROM revision", "SELECT reason_codes FROM revision",
                "SELECT state_json FROM entity", "SELECT text FROM outbox", "SELECT payload FROM calibration"):
        parts.extend(r[0] for r in conn.execute(sql) if r[0])
    if log_path and os.path.exists(log_path):
        parts.append(read_text(log_path))
    return "\n".join(parts)


def count_sentinels(text: str) -> int:
    return sum(text.count(m) for m in SENTINEL_MARKERS)


def privacy() -> bool:
    import triage_broker as tb
    root = os.path.realpath(tempfile.mkdtemp(prefix="selftest-privacy-"))
    try:
        tb.init_shadow(root)
        with open(os.path.join(root, "broker.json"), "w") as fh:
            json.dump(dict(tb.DEFAULT_CONFIG, dsh={"base_url": "https://%s/anthropic" % MOCK_HOST, "model": MOCK_MODEL,
                                                   "effort": "low", "keychain_service": "x", "keychain_account": "y"}), fh)
        fake = FakeClassifier({"om_priv_1": "needs_you"}, reason="审批 " + " ".join(SENTINELS))
        b = tb.Broker(root, now=lambda: T0_MS / 1000.0, classifier_factory=lambda cfg, rubric: fake,
                      key_loader=lambda cfg: MOCK_KEY, auto_probe=False)
        broker_db.set_health(b.conn, {"status": "green", "fingerprint": b.current_fingerprint(), "mode": "dsh",
                                      "context": b.context, "next_probe_ms": b.now_ms() + 10 ** 9})
        write_binding(root)
        write_inbox(root, make_envelope(["om_priv_1"], text="请处理 " + " ".join(SENTINELS), context_text=" ".join(SENTINELS)))
        b.drain(once=True)
        decided = b.conn.execute("SELECT COUNT(*) FROM revision WHERE class='needs_you'").fetchone()[0] == 1
        rendered_clean = all(count_sentinels(t) == 0 for t, _ in fake.calls)
        hits = count_sentinels(free_text_dump(b.conn, os.path.join(root, "logs", "broker.log")))
        b.close()
        return decided and rendered_clean and hits == 0
    finally:
        shutil.rmtree(root, ignore_errors=True)


def retention() -> bool:
    conn = broker_db.connect_memory()
    t0 = T0_MS
    with broker_db.tx(conn):
        broker_db.set_health(conn, {"status": "green", "fingerprint": "fp", "mode": "dsh"})
    env = make_envelope(["om_ret_1"], text="SENTINELPEMBODY 合同")
    broker_db.admit_watch(conn, env, t0, fingerprint="fp")
    token, ids, _ = broker_db.lease_group(conn, t0, "bot:%s:%s" % (APP_ID, EPOCH))
    broker_db.decide(conn, ids, token, [{"message_id": "om_ret_1", "class": "ignore", "reason": "SENTINELbearer 摘要",
                                         "confidence": 0.5}], t0, "bot:%s:%s" % (APP_ID, EPOCH), EPOCH)
    broker_db.retention(conn, t0 + 31 * broker_db.DAY_MS)
    hits = count_sentinels(free_text_dump(conn))
    fk = conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1
    orphans = conn.execute("SELECT COUNT(*) FROM entity_observation eo WHERE NOT EXISTS (SELECT 1 FROM observation o"
                           " WHERE o.obs_id=eo.obs_id) OR NOT EXISTS (SELECT 1 FROM entity e WHERE e.entity_key=eo.entity_key)"
                           ).fetchone()[0]
    gone = conn.execute("SELECT COUNT(*) FROM entity").fetchone()[0] == 0
    return hits == 0 and fk and orphans == 0 and gone


def seatbelt() -> bool:
    root = os.path.realpath(tempfile.mkdtemp(prefix="selftest-sb-"))
    try:
        db = os.path.join(root, broker_db.SHADOW_DB_NAME)
        broker_db.connect(db).close()
        outside = os.path.join(root, "outside-sentinel.txt")
        with open(outside, "w") as fh:
            fh.write("SENTINEL")
        res = dc.seatbelt_probe(os.path.join(root, "run"), dc.default_deny_paths(os.path.expanduser("~"), root, db),
                                {"outside": outside, "orca_dir": os.path.join(os.path.expanduser("~"), ".orca"), "db": db,
                                 "write_outside": os.path.join(root, "w.txt")})
        return dc.probe_ok(res) and not os.path.exists(os.path.join(root, "w.txt"))
    finally:
        shutil.rmtree(root, ignore_errors=True)


def mock_wire_run(mode: str, answer: Dict[str, Any], rubric: str) -> Dict[str, Any]:
    """Real sandboxed DSH against the mock endpoint; returns content-free facts about the run. The
    tool call (if any) targets a unique, test-owned marker relative to the run's cwd."""
    from mock_messages import MockMessagesServer, make_test_cert
    work = os.path.realpath(tempfile.mkdtemp(prefix="selftest-wire-"))
    try:
        cert = make_test_cert(work, MOCK_HOST)
        marker = "TOOL_EXECUTED_%s" % uuid.uuid4().hex
        mock = MockMessagesServer(cert["cert"], cert["key"], MOCK_KEY, mode=mode, answer_text=json.dumps(answer),
                                  tool_command="touch %s" % marker)
        seen: Dict[str, bool] = {"marker": False}

        def inspect(run_root: str) -> None:
            for _dir, _subdirs, files in os.walk(run_root):
                if marker in files:
                    seen["marker"] = True
        port = mock.start()
        db = os.path.join(work, broker_db.SHADOW_DB_NAME)
        broker_db.connect(db).close()
        cl = dc.DshClassifier("https://%s/anthropic" % MOCK_HOST, MOCK_MODEL, rubric=rubric, run_parent=os.path.join(work, "run"),
                              deny_paths=dc.default_deny_paths(os.path.expanduser("~"), work, db),
                              _resolve_override={(MOCK_HOST, 443): ("127.0.0.1", port)}, _allow_private=True,
                              _cafile=cert["cert"], _inspect_run_root=inspect)
        out: Dict[str, Any] = {}
        try:
            out["decisions"] = cl.classify("UNTRUSTED_OBSERVATION_ONLY\nselftest", ["om_wire_1"], MOCK_KEY)
        except dc.ClassifierError as exc:
            out["error"] = exc.kind
        mock.stop()
        out["report"] = cl.last_report.as_dict() if cl.last_report else None
        out["requests"] = mock.requests
        out["marker_created"] = seen["marker"] or os.path.exists(os.path.join(work, marker))
        return out
    finally:
        shutil.rmtree(work, ignore_errors=True)


def mock_wire() -> bool:
    rubric = read_text(os.path.join(HERE, "triage-rubric.v1.md"))
    ok_answer = {"decisions": [{"message_id": "om_wire_1", "class": "needs_you", "reason": "r", "confidence": 0.9}]}
    good = mock_wire_run("answer", ok_answer, rubric)
    body = good["requests"][0]["body"] if good.get("requests") else {}
    good_ok = ("decisions" in good and "tools" not in body and body.get("system") == rubric
               and body.get("model") == MOCK_MODEL and body.get("output_config") == {"effort": "low"}
               and good["requests"][0]["key_ok"] and not good["requests"][0]["has_authorization"]
               and good["report"]["run_root_deleted"]
               and [tuple(a[:3]) for a in good["report"]["proxy_audit"]] == [("allow", "approved", 200)])
    bad = mock_wire_run("tool_call", ok_answer, rubric)
    bad_ok = bad.get("error") == "tool_event" and bad["report"]["run_root_deleted"] and not bad["marker_created"]
    return bool(good_ok and bad_ok)


def run_all() -> List[Tuple[str, bool]]:
    results: List[Tuple[str, bool]] = []
    for name, fn in (("selftest-privacy", privacy), ("selftest-retention", retention), ("seatbelt-denial-probe", seatbelt),
                     ("mock-wire-zero-tool", mock_wire)):
        try:
            results.append((name, bool(fn())))
        except Exception:  # noqa: BLE001 - selftest reports FAIL, never content
            results.append((name, False))
    return results


__all__ = ["make_envelope", "write_inbox", "write_binding", "FakeClassifier", "FakeReport", "free_text_dump", "count_sentinels", "run_all",
           "mock_wire_run", "uuid"]
