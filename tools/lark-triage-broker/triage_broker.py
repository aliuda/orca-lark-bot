#!/usr/bin/python3 -I
"""Orca Lark Triage Broker — P0.1 shadow pilot (Python 3.9 stdlib + sqlite3, no pip deps).

Commands:
  init-shadow    create the 0700 tree, shadow-pilot.db, default rubric and broker.json
  configure-dsh  save the non-secret DSH settings and print the one-line Keychain command
  health-check   synthetic positive/negative probe through Seatbelt + proxy + real DSH
  drain          ingest inbox/{plugin,supervisor}, classify, retention (daemon or --once)
  status | shadow-report | doctor | selftest

Never reads or prints a credential except the API key, which is fetched from the Keychain at
classification time and handed to the sandboxed child only through its environment.
"""

import argparse
import errno
import fcntl
import json
import os
import random
import shutil
import sqlite3
import stat
import sys
import tempfile
import time
from typing import Any, Callable, Dict, List, Optional, Tuple

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import broker_db  # noqa: E402
import dsh_classifier as dc  # noqa: E402
import proxy as proxy_mod  # noqa: E402
import schema  # noqa: E402
from dsh_classifier import read_json, read_text  # noqa: E402

DEFAULT_ROOT = os.path.join(os.path.expanduser("~"), "Library", "Application Support", "orca-lark-events")
LEAVES = ("plugin", "supervisor")
BACKOFF_MIN_S = 1.0
BACKOFF_MAX_S = 300.0
LOG_MAX_BYTES = 5 * 1024 * 1024
LOG_KEEP = 3
DEFAULT_CONFIG: Dict[str, Any] = {
    "role": "shadow",
    "notify": "off",
    "backend": "dsh",
    "dsh": None,
    "limits": {"hourly_launch_cap": 60, "daily_launch_cap": 400},
}


# ---------------------------------------------------------------------------------------------
# Paths, config, logging
# ---------------------------------------------------------------------------------------------

class Paths:
    def __init__(self, root: str) -> None:
        self.root = broker_db.guard_path(root)
        self.staging = {leaf: os.path.join(self.root, "staging", leaf) for leaf in LEAVES}
        self.inbox = {leaf: os.path.join(self.root, "inbox", leaf) for leaf in LEAVES}
        self.rejected = os.path.join(self.root, "rejected")
        self.logs = os.path.join(self.root, "logs")
        self.run = os.path.join(self.root, "run")
        self.db = os.path.join(self.root, broker_db.SHADOW_DB_NAME)
        self.rubric = os.path.join(self.root, "triage-rubric.v1.md")
        self.config = os.path.join(self.root, "broker.json")
        self.lock = os.path.join(self.root, "broker.lock")
        self.health = os.path.join(self.root, "health.json")

    def dirs(self) -> List[str]:
        return [self.root, *self.staging.values(), *self.inbox.values(), self.rejected, self.logs, self.run,
                os.path.join(self.root, "staging"), os.path.join(self.root, "inbox")]


def atomic_write(path: str, text: str, mode: int = 0o600) -> None:
    d = os.path.dirname(path)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(text)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def load_config(paths: Paths) -> Dict[str, Any]:
    try:
        with open(paths.config, encoding="utf-8") as fh:
            cfg = json.load(fh)
    except (OSError, ValueError):
        cfg = {}
    merged = json.loads(json.dumps(DEFAULT_CONFIG))
    merged.update({k: v for k, v in cfg.items() if k in DEFAULT_CONFIG})
    if merged.get("role") != "shadow" or merged.get("notify") != "off":
        raise SystemExit("broker.json: P0.1 requires role=shadow and notify=off")
    return merged


class Log:
    """JSONL event log: event names, counts and error kinds only — never content or secrets."""

    def __init__(self, paths: Paths, echo: bool = False) -> None:
        self.path = os.path.join(paths.logs, "broker.log")
        self.echo = echo

    def __call__(self, event: str, **fields: Any) -> None:
        rec = {"at": int(time.time() * 1000), "event": event}
        for k, v in fields.items():
            if isinstance(v, (int, float, bool)) or v is None or (isinstance(v, str) and len(v) <= 80):
                rec[k] = v
        line = json.dumps(rec, sort_keys=True)
        try:
            if os.path.exists(self.path) and os.path.getsize(self.path) > LOG_MAX_BYTES:
                for i in range(LOG_KEEP - 1, 0, -1):
                    src = "%s.%d" % (self.path, i)
                    if os.path.exists(src):
                        os.replace(src, "%s.%d" % (self.path, i + 1))
                os.replace(self.path, self.path + ".1")
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(fd, "a", encoding="utf-8") as fh:
                fh.write(line + "\n")
        except OSError:
            pass
        if self.echo:
            print(line, file=sys.stderr)


# ---------------------------------------------------------------------------------------------
# init-shadow / configure-dsh
# ---------------------------------------------------------------------------------------------

def init_shadow(root: str) -> Paths:
    paths = Paths(root)
    old = os.umask(0o077)
    try:
        for d in paths.dirs():
            os.makedirs(d, mode=0o700, exist_ok=True)
            st = os.lstat(d)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
                raise SystemExit("unsafe directory: %s" % d)
            os.chmod(d, 0o700)
        if not os.path.exists(paths.rubric):
            shutil.copyfile(os.path.join(HERE, "triage-rubric.v1.md"), paths.rubric)
        os.chmod(paths.rubric, 0o600)
        if not os.path.exists(paths.config):
            atomic_write(paths.config, json.dumps(DEFAULT_CONFIG, indent=2) + "\n")
        conn = broker_db.connect(paths.db)
        conn.close()
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(paths.db + suffix):
                os.chmod(paths.db + suffix, 0o600)
    finally:
        os.umask(old)
    return paths


def configure_dsh(root: str, base_url: str, model: str, effort: str, service: str, account: str,
                  daily_cap: int, hourly_cap: int) -> str:
    paths = Paths(root)
    if not os.path.isdir(paths.root):
        raise SystemExit("run init-shadow first")
    proxy_mod.host_port_from_base_url(base_url)
    dc.render_patch(base_url, model, effort, "placeholder rubric")  # validates model/effort/url
    cfg = load_config(paths)
    cfg["backend"] = "dsh"
    cfg["dsh"] = {"base_url": base_url, "model": model, "effort": effort, "keychain_service": service,
                  "keychain_account": account, "node": dc.DEFAULT_NODE, "dsh_root": dc.DEFAULT_DSH_ROOT}
    cfg["limits"] = {"hourly_launch_cap": int(hourly_cap), "daily_launch_cap": int(daily_cap)}
    atomic_write(paths.config, json.dumps(cfg, indent=2) + "\n")
    # `-w` as the last option makes `security` prompt for the value: it never touches argv or history.
    return "security add-generic-password -U -s %s -a %s -w" % (service, account)


# ---------------------------------------------------------------------------------------------
# The Broker
# ---------------------------------------------------------------------------------------------

class Stuck:
    def __init__(self, since: float) -> None:
        self.attempts = 0
        self.since = since
        self.next_retry = since

    def bump(self, now: float) -> float:
        self.attempts += 1
        delay = min(BACKOFF_MAX_S, BACKOFF_MIN_S * (2 ** (self.attempts - 1)))
        self.next_retry = now + delay
        return delay


class Broker:
    def __init__(self, root: str, now: Callable[[], float] = time.time, sleep: Callable[[float], None] = time.sleep,
                 classifier_factory: Optional[Callable[[Dict[str, Any], str], Any]] = None,
                 key_loader: Optional[Callable[[Dict[str, Any]], str]] = None,
                 unlink: Callable[[str], None] = os.unlink, rename: Callable[[str, str], None] = os.rename,
                 echo: bool = False, auto_probe: bool = True) -> None:
        self.paths = Paths(root)
        self.auto_probe = auto_probe
        self.now = now
        self.sleep = sleep
        self.unlink = unlink
        self.rename = rename
        self.log = Log(self.paths, echo)
        self.config = load_config(self.paths)
        self.conn = broker_db.connect(self.paths.db)
        self.stuck: Dict[str, Stuck] = {}
        self.classifier_factory = classifier_factory or self._default_classifier
        self.key_loader = key_loader or self._default_key
        self.stats: Dict[str, int] = {}
        self.sleeps: List[float] = []
        self._fingerprint: Optional[str] = None

    def now_ms(self) -> int:
        return int(self.now() * 1000)

    def bump(self, key: str, n: int = 1) -> None:
        self.stats[key] = self.stats.get(key, 0) + n

    # -- classifier wiring ---------------------------------------------------------------------
    def rubric(self) -> str:
        with open(self.paths.rubric, encoding="utf-8") as fh:
            return fh.read()

    def _default_classifier(self, cfg: Dict[str, Any], rubric: str) -> dc.DshClassifier:
        return dc.DshClassifier(
            cfg["base_url"], model=cfg["model"], effort=cfg["effort"], rubric=rubric, run_parent=self.paths.run,
            deny_paths=dc.default_deny_paths(os.path.expanduser("~"), self.paths.root, self.paths.db),
            node_path=cfg.get("node", dc.DEFAULT_NODE), dsh_root=cfg.get("dsh_root", dc.DEFAULT_DSH_ROOT))

    @staticmethod
    def _default_key(cfg: Dict[str, Any]) -> str:
        return dc.load_api_key(cfg["keychain_service"], cfg["keychain_account"])

    def model_enabled(self) -> bool:
        return self.config.get("backend") == "dsh"

    def current_fingerprint(self) -> Optional[str]:
        cfg = self.config.get("dsh")
        if not cfg:
            return None
        if self._fingerprint is None:
            fp = dc.fingerprint(cfg.get("node", dc.DEFAULT_NODE), cfg.get("dsh_root", dc.DEFAULT_DSH_ROOT),
                                cfg["base_url"], cfg["model"], cfg["effort"], self.rubric())
            self._fingerprint = fp["fingerprint"]
        return self._fingerprint

    def safe_fingerprint(self) -> Optional[str]:
        try:
            return self.current_fingerprint()
        except (OSError, ValueError, KeyError, dc.ClassifierError):
            return None

    def check_fingerprint(self) -> bool:
        """Green only while the recorded fingerprint matches; a mismatch flips health to failed."""
        if not self.model_enabled():
            broker_db.set_health(self.conn, {"mode": "no_model", "status": "green_local"})
            return True
        h = broker_db.health(self.conn)
        fp = self.safe_fingerprint()
        if h.get("status") == "green" and h.get("fingerprint") != fp:
            self.set_red("fingerprint_mismatch")
            self.log("health_red", reason="fingerprint_mismatch")
            return False
        return h.get("status") == "green" and fp is not None

    def set_red(self, reason: str) -> None:
        """Health failed: probe again after 15 min -> 30 min -> 1 h (cap)."""
        h = broker_db.health(self.conn)
        failures = int(h.get("probe_failures", 0)) + 1
        delay_min = min(60, 15 * (2 ** (failures - 1)))
        h.update({"status": "failed", "reason": reason, "checked_ms": self.now_ms(), "probe_failures": failures,
                  "next_probe_ms": self.now_ms() + delay_min * 60_000})
        broker_db.set_health(self.conn, h)

    # -- inbox ---------------------------------------------------------------------------------
    def reject(self, leaf: str, path: str, reason: str) -> bool:
        name = os.path.basename(path)
        safe = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in name)[:80]
        dest_dir = os.path.join(self.paths.rejected, leaf)
        os.makedirs(dest_dir, mode=0o700, exist_ok=True)
        dest = os.path.join(dest_dir, "%d-%08x-%s" % (self.now_ms(), random.getrandbits(32), safe))
        try:
            self.rename(path, dest)
        except OSError:
            self.mark_stuck(path)
            return False
        self.stuck.pop(path, None)
        self.bump("rejected")
        self.log("rejected", leaf=leaf, reason=reason)
        return True

    def mark_stuck(self, path: str) -> None:
        st = self.stuck.get(path)
        if st is None:
            st = self.stuck[path] = Stuck(self.now())
            self.log("inbox_stuck", count=len(self.stuck))
        st.bump(self.now())
        self.write_health_file()

    def write_health_file(self) -> None:
        oldest = min((s.since for s in self.stuck.values()), default=None)
        doc = {"inbox_stuck": {"count": len(self.stuck), "oldest_since_ms": int(oldest * 1000) if oldest else None},
               "updated_ms": self.now_ms()}
        try:
            atomic_write(self.paths.health, json.dumps(doc) + "\n")
        except OSError:
            pass

    def process_entry(self, leaf: str, path: str) -> None:
        st = self.stuck.get(path)
        if st is not None and self.now() < st.next_retry:
            return
        name = os.path.basename(path)
        try:
            info = os.lstat(path)
        except FileNotFoundError:
            self.stuck.pop(path, None)
            return
        if not stat.S_ISREG(info.st_mode):
            self.reject(leaf, path, "not_regular")
            return
        if info.st_size > schema.MAX_INBOX_BYTES:
            self.reject(leaf, path, "too_large")
            return
        if not schema.INBOX_NAME_RE.match(name):
            self.reject(leaf, path, "bad_name")
            return
        if leaf != "plugin":
            self.reject(leaf, path, "producer_not_enabled_in_p01")
            return
        try:
            fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
            with os.fdopen(fd, "rb") as fh:
                raw = fh.read(schema.MAX_INBOX_BYTES + 1)
            env = json.loads(raw.decode("utf-8"))
            schema.validate_watch_envelope(env)
        except (OSError, ValueError, UnicodeDecodeError, schema.EnvelopeError):
            self.reject(leaf, path, "invalid_envelope")
            return
        fp = self.safe_fingerprint() if self.model_enabled() else None
        try:
            result = broker_db.admit_watch(self.conn, env, self.now_ms(), model_enabled=self.model_enabled(),
                                           fingerprint=fp or "unavailable")
        except (sqlite3.Error, OSError):
            # Disk full / DB error: keep the inbox file, back off in-process, never exit.
            self.log("db_error_keep_file", leaf=leaf)
            self.mark_stuck(path)
            return
        self.bump(result)
        self.log("admit", result=result)
        # Committed: only now unlink. A crash before this line is harmless (delivery_id dedupe).
        try:
            self.unlink(path)
        except FileNotFoundError:
            pass
        except OSError:
            self.mark_stuck(path)
            return
        if self.stuck.pop(path, None) is not None:
            self.write_health_file()

    def scan(self) -> int:
        seen = 0
        for leaf in LEAVES:
            try:
                names = sorted(os.listdir(self.paths.inbox[leaf]))
            except FileNotFoundError:
                continue
            for name in names:
                seen += 1
                self.process_entry(leaf, os.path.join(self.paths.inbox[leaf], name))
        return seen

    def leaves_empty(self) -> bool:
        for leaf in LEAVES:
            try:
                if os.listdir(self.paths.inbox[leaf]):
                    return False
            except FileNotFoundError:
                pass
        return True

    # -- classification ------------------------------------------------------------------------
    def classify_ready(self, max_groups: int = 50) -> None:
        if not self.model_enabled():
            return
        cfg = self.config.get("dsh")
        if not cfg or not self.check_fingerprint():
            return
        limits = self.config.get("limits", {})
        classifier = None
        for _ in range(max_groups):
            now = self.now_ms()
            try:
                leased = broker_db.lease_group(self.conn, now)
            except broker_db.Retry:
                continue
            if leased is None:
                return
            token, ids, _binding = leased
            group = broker_db.load_group(self.conn, ids)
            if not group["expected_ids"]:
                broker_db.decide(self.conn, ids, token, [], now, group["scope"], group["epoch"])
                continue
            if not broker_db.reserve_launch(self.conn, now, int(limits.get("hourly_launch_cap", 60)),
                                            int(limits.get("daily_launch_cap", 400))):
                broker_db.unlease(self.conn, ids, token)
                self.log("launch_cap_reached")
                return
            try:
                if classifier is None:
                    classifier = self.classifier_factory(cfg, self.rubric())
                text = dc.render_observation(group["payloads"], group["expected_ids"])
                key = self.key_loader(cfg)
                decisions = classifier.classify(text, group["expected_ids"], key)
                del key
                broker_db.decide(self.conn, ids, token, decisions, self.now_ms(), group["scope"], group["epoch"])
                self.bump("decided_groups")
                self.log("decided", triggers=len(decisions))
            except dc.ClassifierError as exc:
                self.log("classify_failed", kind=exc.kind)
                if exc.kind in dc.HEALTH_KINDS:
                    broker_db.hold_leased(self.conn, ids, token)
                    self.set_red(exc.kind)
                    return
                outcome = broker_db.release_failed(self.conn, ids, token, self.now_ms())
                self.bump("classify_" + outcome)
            except broker_db.Retry:
                self.log("lease_lost")
            except Exception as exc:  # never let one group crash the drain; retry with backoff
                self.log("classify_failed", kind="internal_" + type(exc).__name__)
                try:
                    outcome = broker_db.release_failed(self.conn, ids, token, self.now_ms())
                    self.bump("classify_" + outcome)
                except broker_db.Retry:
                    self.log("lease_lost")

    # -- maintenance ---------------------------------------------------------------------------
    def maintenance(self) -> None:
        now = self.now_ms()
        expired = broker_db.expire_held(self.conn, now)
        if expired:
            self.log("expired_health", count=expired)
        last = int(broker_db.kv_get(self.conn, "last_retention_ms") or 0)
        if now - last >= broker_db.DAY_MS:
            counts = broker_db.retention(self.conn, now)
            with broker_db.tx(self.conn):
                broker_db.kv_set(self.conn, "last_retention_ms", str(now))
            self.log("retention", **{k: v for k, v in counts.items()})
            self.prune_rejected(now)
        if self.model_enabled() and self.config.get("dsh"):
            held = self.conn.execute("SELECT COUNT(*) FROM observation WHERE status='held_health'").fetchone()[0]
            if held and self.check_fingerprint():
                released, exp = broker_db.release_held(self.conn, now, self.scope_valid)
                self.log("held_released", released=released, expired=exp)
            elif held and self.auto_probe and now >= int(broker_db.health(self.conn).get("next_probe_ms", 0)):
                self.health_check()
            h = broker_db.health(self.conn)
            if self.auto_probe and h.get("status") == "green" and now >= int(h.get("next_probe_ms", 0)):
                self.health_check()  # 7-day re-validation

    def scope_valid(self, scope: str) -> bool:
        current = broker_db.kv_get(self.conn, "recipient_scope_current")
        return current is None or current == scope

    def prune_rejected(self, now_ms: int) -> None:
        cutoff = now_ms / 1000 - 7 * 86400
        for leaf in LEAVES:
            d = os.path.join(self.paths.rejected, leaf)
            for name in os.listdir(d) if os.path.isdir(d) else []:
                p = os.path.join(d, name)
                try:
                    if os.lstat(p).st_mtime < cutoff:
                        if os.path.isdir(p) and not os.path.islink(p):
                            shutil.rmtree(p, ignore_errors=True)
                        else:
                            os.unlink(p)
                except OSError:
                    pass

    def due_soon(self) -> bool:
        if not self.model_enabled() or not broker_db.is_green(self.conn, self.current_fingerprint()):
            return False
        row = self.conn.execute("SELECT COUNT(*) FROM observation WHERE (status='admitted' AND not_before_ms<=?)"
                                " OR (status='leased' AND lease_until_ms<=?)",
                                (self.now_ms() + 60_000, self.now_ms() + 60_000)).fetchone()
        return row[0] > 0

    # -- drain ---------------------------------------------------------------------------------
    def drain(self, once: bool = False, max_loops: int = 1_000_000) -> Dict[str, int]:
        for _ in range(max_loops):
            self.scan()
            self.maintenance()
            self.classify_ready()
            if once:
                break
            if self.leaves_empty() and not self.stuck and not self.due_soon():
                break
            if self.stuck:
                wait = max(0.0, min(s.next_retry for s in self.stuck.values()) - self.now())
                wait = min(max(wait, 0.05), BACKOFF_MAX_S)
            else:
                wait = 1.0
            self.sleeps.append(wait)
            self.sleep(wait)
        return dict(self.stats)

    # -- health-check --------------------------------------------------------------------------
    PROBES = (
        ("om_probe_positive", "User 1", "@王主人 合同终稿今天下班前需要你审批，财务在等你签字。", "needs_you"),
        ("om_probe_negative", "User 2", "@王主人 中午大家去吃火锅吗？纯闲聊，不用回。", "ignore"),
    )

    def health_check(self) -> Dict[str, Any]:
        cfg = self.config.get("dsh")
        if not cfg:
            raise SystemExit("run configure-dsh first")
        now = self.now_ms()
        result: Dict[str, Any] = {"status": "failed"}
        try:
            rubric = self.rubric()
            dc.validate_rubric(rubric)
            self._fingerprint = None
            fp = self.current_fingerprint()
            classifier = self.classifier_factory(cfg, rubric)
            probe = dc.seatbelt_probe(self.paths.run, dc.default_deny_paths(os.path.expanduser("~"), self.paths.root, self.paths.db), {
                "outside": self.paths.config, "orca_dir": os.path.join(os.path.expanduser("~"), ".orca"),
                "db": self.paths.db, "write_outside": os.path.join(self.paths.root, "probe-should-not-exist")})
            denied = all(probe.get(k) == "EPERM" for k in ("read_outside", "list_orca", "read_db", "write_outside", "spawn",
                                                           "loopback_other", "direct_remote"))
            if not denied or probe.get("proxy") != "ALLOWED":
                raise dc.ClassifierError("policy_denied", "seatbelt probe did not match the expected denials")
            key = self.key_loader(cfg)
            for mid, label, text, expected in self.PROBES:
                body = {"chat_name": "合成探测群", "triggers": [{"message_id": mid, "create_time_ms": now, "sender_label": label,
                                                             "msg_type": "text", "text": text, "broadcast_also": False}],
                        "context": []}
                if not broker_db.reserve_launch(self.conn, now, int(self.config["limits"]["hourly_launch_cap"]),
                                                int(self.config["limits"]["daily_launch_cap"])):
                    raise dc.ClassifierError("launch_cap")
                decisions = classifier.classify(dc.render_observation([body], [mid]), [mid], key)
                if decisions[0]["class"] != expected:
                    raise dc.ClassifierError("probe_misclassified", mid)
            del key
            result = {"status": "green", "fingerprint": fp, "checked_ms": now, "mode": "dsh", "probe_failures": 0,
                      "next_probe_ms": now + 7 * broker_db.DAY_MS}
            broker_db.set_health(self.conn, result)
            released, expired = broker_db.release_held(self.conn, now, self.scope_valid)
            result = dict(result, released=released, expired_binding=expired)
            self.log("health_green", released=released)
        except dc.ClassifierError as exc:
            self.set_red(exc.kind)
            self.log("health_red", reason=exc.kind)
            result = {"status": "failed", "reason": exc.kind}
        except Exception as exc:  # any unexpected failure keeps health red; no fallback
            self.set_red("internal_error")
            self.log("health_red", reason="internal_" + type(exc).__name__)
            result = {"status": "failed", "reason": "internal_error"}
        return result

    def close(self) -> None:
        self.conn.close()


# ---------------------------------------------------------------------------------------------
# Lock, status, doctor, selftest
# ---------------------------------------------------------------------------------------------

class InstanceLock:
    def __init__(self, path: str) -> None:
        self.path = path
        self.fd: Optional[int] = None

    def acquire(self) -> bool:
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            return True
        except OSError as exc:
            if exc.errno in (errno.EWOULDBLOCK, errno.EAGAIN):
                os.close(self.fd)
                self.fd = None
                return False
            raise

    def release(self) -> None:
        if self.fd is not None:
            fcntl.flock(self.fd, fcntl.LOCK_UN)
            os.close(self.fd)
            self.fd = None


def doctor(root: str) -> List[Tuple[str, bool]]:
    paths = Paths(root)
    checks: List[Tuple[str, bool]] = []
    for d in paths.dirs():
        ok = os.path.isdir(d) and not os.path.islink(d) and stat.S_IMODE(os.lstat(d).st_mode) == 0o700
        checks.append(("dir_0700:%s" % os.path.relpath(d, paths.root), ok))
    for f in (paths.config, paths.rubric, paths.db):
        ok = os.path.isfile(f) and stat.S_IMODE(os.lstat(f).st_mode) == 0o600
        checks.append(("file_0600:%s" % os.path.basename(f), ok))
    try:
        conn = broker_db.connect(paths.db)
        checks.append(("db_foreign_keys", conn.execute("PRAGMA foreign_keys").fetchone()[0] == 1))
        checks.append(("db_wal", conn.execute("PRAGMA journal_mode").fetchone()[0] == "wal"))
        checks.append(("db_role_shadow", broker_db.kv_get(conn, "db_role") == "shadow"))
        checks.append(("db_tables_14", len([t for t in schema.TABLES if conn.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (t,)).fetchone()]) == 14))
        conn.close()
    except Exception:  # noqa: BLE001 - doctor reports, never raises
        checks.append(("db_open", False))
    try:
        cfg = load_config(paths)
        checks.append(("config_shadow_notify_off", True))
        rubric = read_text(paths.rubric)
        dc.validate_rubric(rubric)
        checks.append(("rubric_valid", True))
        if cfg.get("dsh"):
            d = cfg["dsh"]
            cl = dc.DshClassifier(d["base_url"], d["model"], d["effort"], rubric, paths.run)
            cl.check_install()
            dc.verify_composition(cl.dsh_root, dc.render_patch(d["base_url"], d["model"], d["effort"], rubric))
            checks.append(("dsh_installed_and_composition", True))
            res = __import__("subprocess").run(
                ["/usr/bin/security", "find-generic-password", "-s", d["keychain_service"], "-a", d["keychain_account"]],
                stdout=__import__("subprocess").DEVNULL, stderr=__import__("subprocess").DEVNULL, timeout=5)
            checks.append(("keychain_item_present", res.returncode == 0))
    except (SystemExit, OSError, dc.ClassifierError, ValueError):
        checks.append(("config_or_dsh", False))
    return checks


def main(argv: Optional[List[str]] = None) -> int:
    ap = argparse.ArgumentParser(prog="triage_broker.py", description=__doc__.split("\n\n")[0])
    ap.add_argument("--root", default=DEFAULT_ROOT)
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("init-shadow")
    cfg = sub.add_parser("configure-dsh")
    cfg.add_argument("--base-url", required=True)
    cfg.add_argument("--model", default=dc.DEFAULT_MODEL)
    cfg.add_argument("--effort", default="low")
    cfg.add_argument("--keychain-service", default="orca-lark-triage-dsh")
    cfg.add_argument("--keychain-account", default="pilot")
    cfg.add_argument("--daily-launch-cap", type=int, default=400)
    cfg.add_argument("--hourly-launch-cap", type=int, default=60)
    sub.add_parser("health-check")
    dr = sub.add_parser("drain")
    dr.add_argument("--once", action="store_true")
    sub.add_parser("status")
    sub.add_parser("shadow-report")
    sub.add_parser("doctor")
    sub.add_parser("selftest")
    args = ap.parse_args(argv)
    os.umask(0o077)

    if args.cmd == "init-shadow":
        paths = init_shadow(args.root)
        print(json.dumps({"ok": True, "root": paths.root}))
        return 0
    if args.cmd == "configure-dsh":
        cmd = configure_dsh(args.root, args.base_url, args.model, args.effort, args.keychain_service,
                            args.keychain_account, args.daily_launch_cap, args.hourly_launch_cap)
        print("Saved non-secret settings to broker.json. Store the scoped API key once (you will be prompted):")
        print(cmd)
        return 0
    if args.cmd == "doctor":
        checks = doctor(args.root)
        for name, ok in checks:
            print("%s %s" % ("PASS" if ok else "FAIL", name))
        return 0 if all(ok for _, ok in checks) else 1
    if args.cmd == "selftest":
        import selftest  # local module
        results = selftest.run_all()
        for name, ok in results:
            print("%s %s" % ("PASS" if ok else "FAIL", name))
        return 0 if all(ok for _, ok in results) else 1

    paths = Paths(args.root)
    lock = InstanceLock(paths.lock)
    if not lock.acquire():
        print(json.dumps({"ok": True, "skipped": "another broker instance holds the lock"}))
        return 0
    try:
        broker = Broker(args.root)
        try:
            if args.cmd == "health-check":
                res = broker.health_check()
                print(json.dumps(res))
                return 0 if res.get("status") == "green" else 1
            if args.cmd == "drain":
                print(json.dumps({"ok": True, "stats": broker.drain(once=args.once)}))
                return 0
            if args.cmd in ("status", "shadow-report"):
                print(json.dumps(broker_db.status_counts(broker.conn), sort_keys=True))
                return 0
        finally:
            broker.close()
    finally:
        lock.release()
    return 2


if __name__ == "__main__":
    sys.exit(main())
