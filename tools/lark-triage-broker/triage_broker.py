#!/usr/bin/python3 -I
"""Orca Lark Triage Broker — P0.1 shadow pilot (Python 3.9 stdlib + sqlite3, no pip deps).

Commands:
  init-shadow    create the 0700 tree, shadow-pilot.db, default rubric and broker.json
  configure-dsh  save the non-secret DSH settings and print the one-line Keychain command
  health-check   synthetic positive/negative probe through Seatbelt + forwarder + real DSH
  drain          ingest inbox/{plugin,supervisor}, classify, retention (daemon or --once)
  status | shadow-report | doctor | selftest

Never reads or prints a credential except the API key, which is fetched from the Keychain at
classification time and handed only to the Broker's own trusted forwarder (never to the child).
"""

import argparse
import errno
import fcntl
import hashlib
import json
import os
import random
import re
import shlex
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
LAUNCH_LABEL = "com.orca.lark-triage-broker"
LEAVES = ("plugin", "supervisor")
BACKOFF_MIN_S = 1.0
BACKOFF_MAX_S = 300.0
# Beyond this, the daemon exits and lets launchd (QueueDirectories / StartInterval) wake it.
IDLE_EXIT_S = 60.0
LOG_MAX_BYTES = 5 * 1024 * 1024
LOG_KEEP = 3
BINDING_MAX_BYTES = 4096
DEFAULT_CONFIG: Dict[str, Any] = {
    "role": "shadow",
    "notify": "off",
    "backend": "dsh",
    "dsh": None,
    "limits": {"hourly_launch_cap": 60, "daily_launch_cap": 400},
}


def launch_context() -> str:
    """Where this process runs: the LaunchAgent (launchd sets XPC_SERVICE_NAME to the label) or an
    interactive shell. Approval is valid only in the context that established it."""
    return "launchagent" if os.environ.get("XPC_SERVICE_NAME") == LAUNCH_LABEL else "interactive"


# ---------------------------------------------------------------------------------------------
# Paths: physical root, identity exclusions, parents-first no-follow tree
# ---------------------------------------------------------------------------------------------

def protected_dirs(home: str) -> List[str]:
    return [os.path.join(home, p) for p in (".orca", ".orca-lark-bot-bridge", ".dsh", ".dsh-tui", ".lark-cli", ".ssh",
                                            ".claude", ".codex", os.path.join("Library", "Keychains"))]


def _identity(path: str) -> Optional[Tuple[int, int]]:
    try:
        st = os.stat(path)
    except OSError:
        return None
    return st.st_dev, st.st_ino


def resolve_root(root: str, home: Optional[str] = None) -> str:
    """Physical root, validated BEFORE any mutation: the deepest existing ancestor is resolved with
    realpath, and it and every parent must not be a protected tree by (st_dev, st_ino): case or
    alias spellings on APFS cannot slip past. Components below it do not exist yet."""
    h = home if home is not None else os.path.expanduser("~")
    absolute = broker_db.guard_path(root, home=h)
    parts = [p for p in absolute.split("/") if p]
    existing = "/"
    i = 0
    for i, part in enumerate(parts):
        nxt = os.path.join(existing, part)
        if not os.path.lexists(nxt):
            break
        existing = nxt
    else:
        i = len(parts)
    base = os.path.realpath(existing)
    protected = [x for x in (_identity(p) for p in protected_dirs(h)) if x is not None]
    cur = base
    while True:
        ident = _identity(cur)
        if ident is not None and ident in protected:
            raise broker_db.ShadowGuardError("refusing a root inside a protected tree")
        parent = os.path.dirname(cur)
        if parent == cur:
            break
        cur = parent
    return os.path.join(base, *parts[i:]) if i < len(parts) else base


class Paths:
    def __init__(self, root: str, home: Optional[str] = None) -> None:
        self.root = resolve_root(root, home)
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
        self.binding = os.path.join(self.root, "watch-binding.json")

    def dirs(self) -> List[str]:
        """Parents before children."""
        return [self.root, os.path.join(self.root, "staging"), *self.staging.values(), os.path.join(self.root, "inbox"),
                *self.inbox.values(), self.rejected, *(os.path.join(self.rejected, leaf) for leaf in LEAVES), self.logs,
                self.run]


def _real_dir(path: str) -> os.stat_result:
    st = os.lstat(path)
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid():
        raise SystemExit("unsafe directory (link, not a directory, or foreign owner)")
    return st


def ensure_tree(paths: Paths) -> Dict[str, Tuple[int, int]]:
    """Creates the tree one level at a time, parents first. Every component is lstat-checked BEFORE
    it is used as a parent or changed; nothing is ever followed through a link."""
    parts = [p for p in paths.root.split("/") if p]
    cur = "/"
    for part in parts[:-1]:
        cur = os.path.join(cur, part)
        if not os.path.lexists(cur):
            os.mkdir(cur, 0o700)
        st = os.lstat(cur)
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
            raise SystemExit("unsafe ancestor directory")
    ids: Dict[str, Tuple[int, int]] = {}
    for d in paths.dirs():
        try:
            os.mkdir(d, 0o700)
        except FileExistsError:
            pass
        st = _real_dir(d)
        if stat.S_IMODE(st.st_mode) != 0o700:
            os.chmod(d, 0o700, follow_symlinks=False)
        ids[d] = (st.st_dev, st.st_ino)
    return ids


def tree_ids(paths: Paths) -> Dict[str, Tuple[int, int]]:
    ids = {}
    for d in paths.dirs():
        st = _real_dir(d)
        ids[d] = (st.st_dev, st.st_ino)
    return ids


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


DSH_REQUIRED = ("base_url", "model", "effort", "keychain_service", "keychain_account")
DSH_OPTIONAL = ("node", "dsh_root")


BACKENDS = ("dsh", "metadata_only")


class ConfigUnsafe(SystemExit):
    """Not a shadow pilot configuration (or not verifiably one): never repaired or overwritten."""


class ConfigInvalid(SystemExit):
    """A shadow configuration whose backend / DSH settings / caps are incomplete: repairable by
    ``configure-dsh``; the live Broker holds work until it is corrected."""


def shadow_base(paths: Paths) -> Dict[str, Any]:
    """The verified shadow base: a JSON object (absent = defaults) with role=shadow, notify=off.
    Anything unreadable, non-object, non-shadow or notifying raises ``ConfigUnsafe``."""
    try:
        with open(paths.config, encoding="utf-8") as fh:
            cfg = json.load(fh)
    except FileNotFoundError:
        cfg = {}
    except (OSError, ValueError):
        raise ConfigUnsafe("broker.json: unreadable or not JSON (fix or remove it; it is never overwritten)")
    if not isinstance(cfg, dict):
        raise ConfigUnsafe("broker.json: must be a JSON object (fix or remove it; it is never overwritten)")
    merged = json.loads(json.dumps(DEFAULT_CONFIG))
    merged.update({k: v for k, v in cfg.items() if k in DEFAULT_CONFIG})
    if merged.get("role") != "shadow" or merged.get("notify") != "off":
        raise ConfigUnsafe("broker.json: P0.1 requires role=shadow and notify=off")
    return merged


def load_config(paths: Paths) -> Dict[str, Any]:
    """The full effective config, validated as a whole (SystemExit when invalid). Only an absent
    file means defaults; an unreadable, non-JSON or non-object file is invalid, never defaults."""
    merged = shadow_base(paths)
    if merged.get("backend") not in BACKENDS:
        raise ConfigInvalid("broker.json: backend must be one of %s" % ", ".join(BACKENDS))
    limits = merged.get("limits")
    if not isinstance(limits, dict) or not all(_positive_int(limits.get(k)) for k in ("hourly_launch_cap", "daily_launch_cap")):
        raise ConfigInvalid("broker.json: launch caps must be positive integers")
    if merged.get("dsh") is not None:
        _validate_dsh(merged["dsh"])
    return merged


def _validate_dsh(d: Any) -> None:
    """A complete DSH block or SystemExit: every field the classifier and fingerprint read."""
    if not isinstance(d, dict) or not set(d) <= set(DSH_REQUIRED + DSH_OPTIONAL):
        raise ConfigInvalid("broker.json: dsh must be an object with known fields only")
    if not all(isinstance(d.get(k), str) and d.get(k) for k in DSH_REQUIRED):
        raise ConfigInvalid("broker.json: dsh requires base_url, model, effort, keychain_service, keychain_account")
    if not all(isinstance(d[k], str) and os.path.isabs(d[k]) for k in DSH_OPTIONAL if k in d):
        raise ConfigInvalid("broker.json: dsh node/dsh_root must be absolute paths")
    try:
        proxy_mod.host_port_from_base_url(d["base_url"])
        proxy_mod.messages_path(d["base_url"])
        dc.render_patch(d["base_url"], d["model"], d["effort"], "placeholder rubric")
        dc.validate_keychain_ids(d["keychain_service"], d["keychain_account"])
    except (ValueError, dc.ClassifierError):
        raise ConfigInvalid("broker.json: invalid dsh configuration")


def _positive_int(v: Any) -> bool:
    return isinstance(v, int) and not isinstance(v, bool) and v > 0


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
            if not stat.S_ISDIR(os.lstat(os.path.dirname(self.path)).st_mode):
                raise OSError(errno.ENOTDIR, "logs is not a real directory")  # never log through a link
            if os.path.exists(self.path) and os.path.getsize(self.path) > LOG_MAX_BYTES:
                for i in range(LOG_KEEP - 1, 0, -1):
                    src = "%s.%d" % (self.path, i)
                    if os.path.exists(src):
                        os.replace(src, "%s.%d" % (self.path, i + 1))
                os.replace(self.path, self.path + ".1")
            fd = os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_APPEND | os.O_NOFOLLOW, 0o600)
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
        ensure_tree(paths)
        if not os.path.lexists(paths.rubric):
            shutil.copyfile(os.path.join(HERE, "triage-rubric.v1.md"), paths.rubric)
        os.chmod(paths.rubric, 0o600, follow_symlinks=False)
        if not os.path.lexists(paths.config):
            atomic_write(paths.config, json.dumps(DEFAULT_CONFIG, indent=2) + "\n")
        conn = broker_db.connect(paths.db)
        conn.close()
        for suffix in ("", "-wal", "-shm"):
            if os.path.exists(paths.db + suffix):
                os.chmod(paths.db + suffix, 0o600, follow_symlinks=False)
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
    try:
        dc.validate_keychain_ids(service, account)
    except ValueError as exc:
        raise SystemExit(str(exc))
    if not (_positive_int(daily_cap) and _positive_int(hourly_cap)):
        raise SystemExit("launch caps must be positive integers (stop the LaunchAgent to pause)")
    # Repairs incomplete DSH settings, but a non-shadow, notifying, unreadable or non-object file is
    # refused (ConfigUnsafe propagates) and left byte-for-byte untouched.
    cfg = shadow_base(paths)
    cfg["backend"] = "dsh"
    cfg["dsh"] = {"base_url": base_url, "model": model, "effort": effort, "keychain_service": service,
                  "keychain_account": account, "node": dc.DEFAULT_NODE, "dsh_root": dc.DEFAULT_DSH_ROOT}
    cfg["limits"] = {"hourly_launch_cap": int(hourly_cap), "daily_launch_cap": int(daily_cap)}
    atomic_write(paths.config, json.dumps(cfg, indent=2) + "\n")
    # `-w` as the last option makes `security` prompt for the value: it never touches argv or history.
    return "security add-generic-password -U -s %s -a %s -w" % (shlex.quote(service), shlex.quote(account))


# ---------------------------------------------------------------------------------------------
# Binding record written by the plugin (current app, epoch, privacy mode)
# ---------------------------------------------------------------------------------------------

def read_binding(path: str) -> Optional[Dict[str, Any]]:
    """The plugin's ``watch-binding.json``, strictly validated; None when absent or unusable."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return None
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode) or st.st_size > BINDING_MAX_BYTES:
            return None
        raw = os.read(fd, BINDING_MAX_BYTES + 1)
    except OSError:
        return None
    finally:
        os.close(fd)
    try:
        d = schema.strict_json_loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, ValueError):
        return None
    keys = {"schema_version", "kind", "active", "app_id", "paired", "pairing_epoch", "watch_text_mode", "updated_at_ms"}
    if not isinstance(d, dict) or set(d) != keys or d["schema_version"] != 1 or d["kind"] != "watch_binding":
        return None
    if not isinstance(d["active"], bool) or not isinstance(d["paired"], bool):
        return None
    if not isinstance(d["app_id"], str) or not schema.APP_ID_RE.match(d["app_id"]):
        return None
    if d["pairing_epoch"] is not None and not (isinstance(d["pairing_epoch"], str) and schema.EPOCH_RE.match(d["pairing_epoch"])):
        return None
    if d["paired"] and d["pairing_epoch"] is None:
        return None
    if d["watch_text_mode"] not in ("full", "metadata_only") or not isinstance(d["updated_at_ms"], int):
        return None
    return d


# ---------------------------------------------------------------------------------------------
# The Broker
# ---------------------------------------------------------------------------------------------

QUARANTINE_NAME_RE = re.compile(r"^[0-9]{1,16}-[0-9a-f]{8}-[^/\x00]{1,80}$")


def _remove_at(dir_fd: int, name: str, st: os.stat_result, depth: int = 0) -> None:
    """Descriptor-relative, no-follow removal of one quarantine entry (directories recursively)."""
    if not stat.S_ISDIR(st.st_mode):
        os.unlink(name, dir_fd=dir_fd)  # a link is removed itself, never followed
        return
    if depth > 32:
        raise OSError(errno.ELOOP, "quarantine tree too deep")
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=dir_fd)
    try:
        cst = os.fstat(fd)
        if (cst.st_dev, cst.st_ino) != (st.st_dev, st.st_ino):
            raise OSError(errno.EXDEV, "entry changed during removal")
        for child in os.listdir(fd):
            _remove_at(fd, child, os.stat(child, dir_fd=fd, follow_symlinks=False), depth + 1)
    finally:
        os.close(fd)
    os.rmdir(name, dir_fd=dir_fd)


class Stuck:
    def __init__(self, since: float) -> None:
        self.attempts = 0
        self.since = since
        self.next_retry = since

    def bump(self, now: float) -> float:
        self.attempts += 1
        # Exponent bounded BEFORE the power, so a file stuck for weeks never overflows.
        delay = min(BACKOFF_MAX_S, BACKOFF_MIN_S * (2 ** min(self.attempts - 1, 16)))
        self.next_retry = now + delay
        return delay


class DataError(Exception):
    """A per-entry data failure: the entry is quarantined and the scan continues."""


class Broker:
    def __init__(self, root: str, now: Callable[[], float] = time.time, sleep: Callable[[float], None] = time.sleep,
                 classifier_factory: Optional[Callable[[Dict[str, Any], str], Any]] = None,
                 key_loader: Optional[Callable[[Dict[str, Any]], str]] = None,
                 unlink: Callable[[str], None] = os.unlink, rename: Callable[[str, str], None] = os.rename,
                 echo: bool = False, auto_probe: bool = True) -> None:
        self.paths = Paths(root)
        # A bad tree at startup is NOT fatal: the drain backs off drain-wide until it verifies.
        self.tree: Optional[Dict[str, Tuple[int, int]]] = None
        self.tree_backoff: Optional[Stuck] = None
        try:
            self.tree = tree_ids(self.paths)
        except (OSError, SystemExit):
            self.tree = None
        self.auto_probe = auto_probe
        self.now = now
        self.sleep = sleep
        self.unlink = unlink
        self.rename = rename
        self.log = Log(self.paths, echo)
        self.config = load_config(self.paths)
        self.config_ok = True
        # Mutable state is opened only through a VERIFIED tree (require_tree / tree_ok); the startup
        # backoff path of a failed tree never opens the database, a probe or scratch files.
        self.conn: Any = broker_db.connect(self.paths.db) if self.tree is not None else None
        self.context = launch_context()
        self.stuck: Dict[str, Stuck] = {}
        self.classifier_factory = classifier_factory or self._default_classifier
        self.key_loader = key_loader or self._default_key
        self.stats: Dict[str, int] = {}
        self.sleeps: List[float] = []
        self.blocked_until_ms: Optional[int] = None
        self.recovered = False
        if self.tree is not None:
            self.recover()

    def recover(self) -> None:
        """Callers hold the instance lock (main): reap anything a dead Broker left behind. Runs
        only on a verified tree (never through a swapped run directory)."""
        recovered = dc.recover_orphans(self.paths.run)
        self.recovered = True
        if any(recovered.values()):
            self.log("run_root_recovery", **recovered)

    def now_ms(self) -> int:
        return int(self.now() * 1000)

    def bump(self, key: str, n: int = 1) -> None:
        self.stats[key] = self.stats.get(key, 0) + n

    def reopen_db(self) -> None:
        try:
            self.conn.close()
        except sqlite3.Error:
            pass
        self.conn = broker_db.connect(self.paths.db)

    # -- classifier wiring ---------------------------------------------------------------------
    def rubric(self) -> str:
        with open(self.paths.rubric, encoding="utf-8") as fh:
            return fh.read()

    def run_id(self) -> Optional[Tuple[int, int]]:
        """The verified identity of ``run/``: scratch is only ever allocated beneath exactly it."""
        return self.tree.get(self.paths.run) if self.tree is not None else None

    def deny_paths(self) -> List[str]:
        return dc.default_deny_paths(os.path.expanduser("~"), self.paths.root, self.paths.db)

    def _default_classifier(self, cfg: Dict[str, Any], rubric: str) -> dc.DshClassifier:
        return dc.DshClassifier(
            cfg["base_url"], model=cfg["model"], effort=cfg["effort"], rubric=rubric, run_parent=self.paths.run,
            deny_paths=self.deny_paths(), node_path=cfg.get("node", dc.DEFAULT_NODE),
            dsh_root=cfg.get("dsh_root", dc.DEFAULT_DSH_ROOT), run_parent_id=self.run_id())

    @staticmethod
    def _default_key(cfg: Dict[str, Any]) -> str:
        return dc.load_api_key(cfg["keychain_service"], cfg["keychain_account"])

    def model_enabled(self) -> bool:
        return self.config.get("backend") == "dsh"

    def approval_identity(self, rubric: Optional[str] = None, config: Optional[Dict[str, Any]] = None
                          ) -> Tuple[str, Dict[str, Any]]:
        """FRESH fingerprint (never cached): install snapshot, route, credential reference, the
        generated policy, the rubric and the Broker's own code, all from ONE config snapshot (the
        same one the classifier is built from). Same paths as the classifier."""
        cfg = (config or self.config)["dsh"]
        node, dsh_root = cfg.get("node", dc.DEFAULT_NODE), cfg.get("dsh_root", dc.DEFAULT_DSH_ROOT)
        snap = dc.install_snapshot(node, dsh_root)
        policy = dc.build_sbpl(dc.POLICY_TEMPLATE_ROOT, 1, node, dsh_root, self.deny_paths(), check_root=False)
        fp = dc.fingerprint(snap, cfg["base_url"], cfg["model"], cfg["effort"], self.rubric() if rubric is None else rubric,
                            (cfg["keychain_service"], cfg["keychain_account"]), policy)
        return fp, snap

    def reload_config(self) -> Optional[Dict[str, Any]]:
        """One validated effective snapshot of broker.json (re-read for every launch); None if invalid."""
        try:
            cfg = load_config(self.paths)
        except SystemExit:
            self.bump("config_invalid")
            if self.config_ok:
                self.log("config_invalid")  # content-free; the operator fixes broker.json
            self.config_ok = False
            return None
        self.config = cfg
        self.config_ok = True
        return cfg

    def current_fingerprint(self) -> Optional[str]:
        cfg = self.reload_config()
        if not cfg or not cfg.get("dsh"):
            return None
        try:
            return self.approval_identity(config=cfg)[0]
        except (OSError, ValueError, KeyError, dc.ClassifierError):
            return None

    def approved_now(self) -> bool:
        """Green, approved in THIS launch context, and the fresh fingerprint equals the approval."""
        if not self.model_enabled():
            broker_db.set_health(self.conn, {"mode": "no_model", "status": "green_local"})
            return True
        h = broker_db.health(self.conn)
        if h.get("status") != "green":
            return False
        if h.get("context") != self.context:
            return False
        fp = self.current_fingerprint()
        if fp is None or h.get("fingerprint") != fp:
            self.set_red("fingerprint_mismatch")
            self.log("health_red", reason="fingerprint_mismatch")
            return False
        return True

    def set_red(self, reason: str) -> None:
        """Health failed: probe again after 15 min -> 30 min -> 1 h (cap)."""
        h = broker_db.health(self.conn)
        failures = int(h.get("probe_failures", 0)) + 1
        delay_min = min(60, 15 * (2 ** min(failures - 1, 2)))
        h.update({"status": "failed", "reason": reason, "checked_ms": self.now_ms(), "probe_failures": failures,
                  "next_probe_ms": self.now_ms() + delay_min * 60_000})
        broker_db.set_health(self.conn, h)

    def current_binding(self) -> Optional[Dict[str, Any]]:
        b = read_binding(self.paths.binding)
        if b is None:
            self.bump("binding_unavailable")
        return b

    def reconcile(self) -> Optional[str]:
        """Applies the plugin's binding record; returns the current scope (None = hold work)."""
        binding = self.current_binding()
        counts = broker_db.reconcile_binding(self.conn, self.now_ms(), binding)
        if any(counts.values()):
            self.log("binding_reconciled", **counts)
        return broker_db.current_scope_of(binding)

    # -- inbox ---------------------------------------------------------------------------------
    def require_tree(self) -> None:
        """Guard for EVERY entry point that opens mutable state, runs a probe or creates scratch
        files (drain, health-check, status): the shadow tree must verify right now."""
        if not self.tree_intact():
            raise SystemExit("shadow tree failed verification (a directory was replaced or redirected)")
        if self.conn is None:
            self.conn = broker_db.connect(self.paths.db)

    def tree_intact(self) -> bool:
        try:
            ids = tree_ids(self.paths)
        except (OSError, SystemExit):
            return False
        if self.tree is None:
            self.tree = ids  # first verified baseline (startup found it invalid)
        return ids == self.tree

    def reject(self, leaf: str, path: str, reason: str) -> bool:
        name = os.path.basename(path)
        safe = "".join(ch if ch.isalnum() or ch in "._-" else "_" for ch in name)[:80]
        dest_dir = os.path.join(self.paths.rejected, leaf)
        dest = os.path.join(dest_dir, "%d-%08x-%s" % (self.now_ms(), random.getrandbits(32), safe))
        try:
            _real_dir(dest_dir)
            self.rename(path, dest)
        except (OSError, SystemExit):
            self.mark_stuck(path)
            return False
        self.stuck.pop(path, None)
        self.bump("rejected")
        self.log("rejected", leaf=leaf, reason=reason)
        return True

    def mark_stuck(self, key: str) -> None:
        st = self.stuck.get(key)
        if st is None:
            st = self.stuck[key] = Stuck(self.now())
            self.log("inbox_stuck", count=len(self.stuck))
        st.bump(self.now())
        self.write_health_file()

    def write_health_file(self) -> None:
        try:
            st = os.lstat(self.paths.root)
        except OSError:
            return
        if not stat.S_ISDIR(st.st_mode) or (self.tree is not None and (st.st_dev, st.st_ino) != self.tree[self.paths.root]):
            return  # never write through a swapped root
        oldest = min((s.since for s in self.stuck.values()), default=None)
        tb_ = self.tree_backoff
        doc = {"inbox_stuck": {"count": len(self.stuck), "oldest_since_ms": int(oldest * 1000) if oldest else None},
               "tree": {"verified": tb_ is None, "failures": tb_.attempts if tb_ else 0,
                        "next_retry_ms": int(tb_.next_retry * 1000) if tb_ else None},
               "updated_ms": self.now_ms()}
        try:
            atomic_write(self.paths.health, json.dumps(doc) + "\n")
        except OSError:
            pass

    def _read_entry(self, leaf: str, name: str) -> Optional[bytes]:
        """Directory-relative, no-follow read. None = vanished; OSError = transient (retain)."""
        dfd = os.open(self.paths.inbox[leaf], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            try:
                fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dfd)
            except FileNotFoundError:
                return None
            try:
                st = os.fstat(fd)
                if not stat.S_ISREG(st.st_mode):
                    raise DataError("not_regular")
                if st.st_size > schema.MAX_INBOX_BYTES:
                    raise DataError("too_large")
                chunks = []
                size = 0
                while size <= schema.MAX_INBOX_BYTES:
                    chunk = os.read(fd, 65536)
                    if not chunk:
                        break
                    chunks.append(chunk)
                    size += len(chunk)
                if size > schema.MAX_INBOX_BYTES:
                    raise DataError("too_large")
                return b"".join(chunks)
            finally:
                os.close(fd)
        finally:
            os.close(dfd)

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
        except OSError:
            self.mark_stuck(path)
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
            raw = self._read_entry(leaf, name)
        except DataError as exc:
            self.reject(leaf, path, str(exc))
            return
        except OSError:
            # A transient read failure is NOT invalid content: keep the file and back off.
            self.log("read_error_keep_file", leaf=leaf)
            self.mark_stuck(path)
            return
        if raw is None:
            self.stuck.pop(path, None)
            return
        try:
            env = schema.parse_inbox_bytes(raw)
        except schema.EnvelopeError:
            self.reject(leaf, path, "invalid_envelope")
            return
        try:
            result = broker_db.admit_watch(self.conn, env, self.now_ms(), model_enabled=self.model_enabled())
        except (sqlite3.IntegrityError, ValueError, UnicodeError, schema.EnvelopeError):
            self.reject(leaf, path, "unadmittable")
            return
        except (sqlite3.Error, OSError):
            # Disk full / DB error: keep the inbox file, back off in-process, never exit.
            self.log("db_error_keep_file", leaf=leaf)
            if self.conn.in_transaction:
                self.reopen_db()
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
        if not self.tree_intact():
            # A leaf was swapped (link / different directory): touch nothing, back off drain-wide.
            self.tree_failed()
            return 0
        if self.reload_config() is None:
            # Admission depends on the live config (backend, model): with an invalid config the
            # inbox files stay pending and nothing is admitted, decided or charged an attempt.
            self.bump("admission_held_config")
            return 0
        for leaf in LEAVES:
            key = "leaf:" + leaf
            st = self.stuck.get(key)
            if st is not None and self.now() < st.next_retry:
                continue
            try:
                names = sorted(os.listdir(self.paths.inbox[leaf]))
            except FileNotFoundError:
                continue
            except OSError:
                self.log("leaf_unreadable", leaf=leaf)
                self.mark_stuck(key)
                continue
            self.stuck.pop(key, None)
            for name in names:
                seen += 1
                try:
                    self.process_entry(leaf, os.path.join(self.paths.inbox[leaf], name))
                except (OSError, sqlite3.Error) as exc:
                    self.log("entry_error_keep_file", leaf=leaf, kind=type(exc).__name__)
                    self.mark_stuck(os.path.join(self.paths.inbox[leaf], name))
        # Reconcile: an operator may have removed a stuck file between scans.
        for key in list(self.stuck):
            if not key.startswith("leaf:") and not os.path.lexists(key):
                self.stuck.pop(key, None)
        return seen

    def unstuck_entries(self) -> bool:
        for leaf in LEAVES:
            try:
                for name in os.listdir(self.paths.inbox[leaf]):
                    if os.path.join(self.paths.inbox[leaf], name) not in self.stuck:
                        return True
            except OSError:
                pass
        return False

    # -- classification ------------------------------------------------------------------------
    def pack(self, items: List[Dict[str, Any]]) -> int:
        """Largest prefix whose observation fits the input limits without clipping trigger text
        (deterministic, lease order). At least one: a lone observation is clipped instead."""
        k = 0
        for n in range(1, len(items) + 1):
            subset = items[:n]
            try:
                dc.render_observation([i["payload"] for i in subset], sorted({m for i in subset for m in i["expected"]}), clip=False)
            except dc.ClassifierError:
                break
            k = n
        return max(k, 1)

    def isolate_unrenderable(self, items: List[Dict[str, Any]], token: str) -> List[Dict[str, Any]]:
        """Renders each observation ALONE first: one that cannot be rendered is charged its own
        retry (per observation) and dropped from the group, so it never fails valid neighbours."""
        good = []
        for item in items:
            try:
                dc.render_observation([item["payload"]], item["expected"])
            except Exception as exc:  # noqa: BLE001 - any render failure is this observation's own
                self.log("render_failed", kind=type(exc).__name__)
                self._release([item["obs_id"]], token)
                continue
            good.append(item)
        return good

    def launch_gate(self, scope: str, config: Dict[str, Any]) -> bool:
        """True only while the plugin's binding still authorizes FULL text for exactly this scope and
        broker.json is still the exact snapshot this launch was approved and built from. Checked
        after the identity check and again by the trusted forwarder immediately before it sends
        the body upstream (file reads only: safe from the forwarder thread)."""
        b = read_binding(self.paths.binding)
        if b is None or broker_db.current_scope_of(b) != scope or b.get("watch_text_mode") != "full":
            return False
        try:
            return load_config(self.paths) == config
        except SystemExit:
            return False

    def classify_ready(self, max_groups: int = 50) -> None:
        for _ in range(max_groups):
            config = self.reload_config()  # ONE effective snapshot per launch
            if not config or config.get("backend") != "dsh" or not config.get("dsh"):
                return
            scope = self.reconcile()  # before EACH lease: revocation and privacy changes apply at once
            if scope is None:
                return
            if self.blocked_until_ms is not None and self.now_ms() < self.blocked_until_ms:
                return
            h0 = broker_db.health(self.conn)
            if h0.get("status") != "green":
                return
            if h0.get("context") != self.context:
                # Approved in another launch context (e.g. the LaunchAgent): this process sends nothing
                # and leaves the work admitted for the approved context, without revoking its approval.
                self.bump("context_unapproved")
                return
            cfg, limits = config["dsh"], config["limits"]
            now = self.now_ms()
            try:
                leased = broker_db.lease_group(self.conn, now, scope)
            except broker_db.Retry:
                continue
            if leased is None:
                return
            token, ids, _scope = leased
            keep = ids
            try:
                group = broker_db.load_group(self.conn, ids)
                items = self.isolate_unrenderable(group["items"], token)
                if not items:
                    continue
                k = self.pack(items)
                keep = [i["obs_id"] for i in items[:k]]
                if k < len(items):
                    broker_db.unlease(self.conn, [i["obs_id"] for i in items[k:]], token)
                expected = sorted({m for i in items[:k] for m in i["expected"]})
                if not expected:
                    broker_db.decide(self.conn, keep, token, [], now, scope, group["epoch"])
                    continue
                text = dc.render_observation([i["payload"] for i in items[:k]], expected)
                # Immediately before the launch, before any content leaves: fresh approval check
                # from the same config snapshot the classifier will be built from.
                rubric = self.rubric()
                fp, _ = self.approval_identity(rubric, config)
                h = broker_db.health(self.conn)
                if h.get("status") != "green" or h.get("fingerprint") != fp or h.get("context") != self.context:
                    broker_db.hold_leased(self.conn, keep, token)
                    self.set_red("fingerprint_mismatch")
                    self.log("health_red", reason="fingerprint_mismatch")
                    return
                # The identity check takes seconds: re-read the live binding and configuration.
                if not self.launch_gate(scope, config):
                    broker_db.unlease(self.conn, keep, token)
                    self.bump("withdrawn_before_launch")
                    self.log("withdrawn_before_launch")
                    continue  # the next iteration reconciles before any new lease
                slot_now = self.now_ms()  # fresh clock for the reservation
                ok, next_slot = broker_db.reserve_launch(self.conn, slot_now, limits["hourly_launch_cap"],
                                                         limits["daily_launch_cap"])
                if not ok:
                    broker_db.unlease(self.conn, keep, token)
                    self.blocked_until_ms = next_slot
                    self.log("launch_cap_reached", next_slot_in_s=int(((next_slot or slot_now) - slot_now) / 1000))
                    return
                self.blocked_until_ms = None
                classifier = self.classifier_factory(cfg, rubric)
                if hasattr(classifier, "preflight"):
                    classifier.preflight = lambda: self.launch_gate(scope, config)
                key = self.key_loader(cfg)
                try:
                    decisions = classifier.classify(text, expected, key)
                finally:
                    del key
                broker_db.decide(self.conn, keep, token, decisions, self.now_ms(), scope, group["epoch"])
                self.bump("decided_groups")
                self.log("decided", triggers=len(decisions))
            except dc.ClassifierError as exc:
                self.log("classify_failed", kind=exc.kind)
                if exc.kind == "binding_withdrawn":
                    # The forwarder refused to send: nothing left the machine. No attempt is charged;
                    # the next iteration reconciles the withdrawn work locally.
                    broker_db.unlease(self.conn, keep, token)
                    self.bump("withdrawn_at_forwarder")
                    continue
                if exc.kind in dc.HEALTH_KINDS:
                    broker_db.hold_leased(self.conn, keep, token)
                    self.set_red(exc.kind)
                    return
                self._release(keep, token)
            except broker_db.Retry:
                self.log("lease_lost")
            except sqlite3.Error as exc:
                self.log("db_error", kind=type(exc).__name__)
                if self.conn.in_transaction:
                    self.reopen_db()
                return
            except Exception as exc:  # never let one group crash the drain; per-observation retry
                self.log("classify_failed", kind="internal_" + type(exc).__name__)
                self._release(keep, token)

    def _release(self, ids: List[str], token: str) -> None:
        try:
            outcome = broker_db.release_failed(self.conn, ids, token, self.now_ms())
            self.bump("classify_" + outcome)
        except broker_db.Retry:
            self.log("lease_lost")

    # -- maintenance ---------------------------------------------------------------------------
    def maintenance(self) -> None:
        if not self.tree_intact():
            return  # never touch the filesystem through a tree that failed verification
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
        scope = self.reconcile()
        if self.model_enabled() and self.config.get("dsh"):
            h = broker_db.health(self.conn)
            due = now >= int(h.get("next_probe_ms", 0))  # never checked, red backoff elapsed, or 7-day re-validation
            # Only the LaunchAgent re-accepts on a context mismatch (an interactive approval never
            # authorizes it); an interactive drain just holds, so the two never re-probe each other.
            foreign = h.get("status") == "green" and h.get("context") != self.context and self.context == "launchagent"
            if self.auto_probe and (due or foreign):
                self.health_check()  # releases valid held work itself when green
            held = self.conn.execute("SELECT COUNT(*) FROM observation WHERE status='held_health'").fetchone()[0]
            if held and self.approved_now():
                released, exp = broker_db.release_held(self.conn, now, scope)
                if released or exp:
                    self.log("held_released", released=released, expired=exp)

    def _open_verified_dir(self, name: str, parent_fd: int, expected: Tuple[int, int]) -> int:
        """openat(parent, name, O_DIRECTORY|O_NOFOLLOW) whose (st_dev, st_ino) is the recorded one."""
        fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
        st = os.fstat(fd)
        if (st.st_dev, st.st_ino) != expected or st.st_uid != os.getuid():
            os.close(fd)
            raise OSError(errno.EXDEV, "quarantine directory identity changed")
        return fd

    def prune_rejected(self, now_ms: int) -> None:
        """Removes quarantined entries older than 7 days ONLY through descriptors of the verified
        quarantine directories (never a path-based walk that a swapped directory could redirect),
        and only names this Broker produced."""
        if self.tree is None:
            return
        cutoff = now_ms / 1000 - 7 * 86400
        try:
            root_fd = os.open(self.paths.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError:
            return
        try:
            st = os.fstat(root_fd)
            if (st.st_dev, st.st_ino) != self.tree[self.paths.root]:
                return
            rej_fd = self._open_verified_dir("rejected", root_fd, self.tree[self.paths.rejected])
            try:
                for leaf in LEAVES:
                    leaf_fd = self._open_verified_dir(leaf, rej_fd, self.tree[os.path.join(self.paths.rejected, leaf)])
                    try:
                        for name in os.listdir(leaf_fd):
                            if not QUARANTINE_NAME_RE.match(name):
                                continue
                            try:
                                est = os.stat(name, dir_fd=leaf_fd, follow_symlinks=False)
                                if est.st_mtime < cutoff:
                                    _remove_at(leaf_fd, name, est)
                            except OSError:
                                pass
                    finally:
                        os.close(leaf_fd)
            finally:
                os.close(rej_fd)
        except OSError as exc:
            self.log("prune_skipped", kind=type(exc).__name__)
        finally:
            os.close(root_fd)

    def next_wake_s(self) -> Optional[float]:
        """Seconds until there is something to do, or None (exit; launchd wakes us later)."""
        now = self.now()
        wakes: List[float] = []
        if self.stuck:
            wakes.append(min(s.next_retry for s in self.stuck.values()))
        h = broker_db.health(self.conn)
        # Model work wakes this process only when it is the approved context (it could not act otherwise).
        if self.config_ok and self.model_enabled() and h.get("status") == "green" and h.get("context") == self.context:
            row = self.conn.execute("SELECT MIN(not_before_ms) FROM observation WHERE status='admitted'").fetchone()
            lease = self.conn.execute("SELECT MIN(lease_until_ms) FROM observation WHERE status='leased'").fetchone()
            due = [v for v in (row[0], lease[0]) if v is not None]
            if due and read_binding(self.paths.binding) is not None:
                at = min(due)
                if self.blocked_until_ms is not None:
                    at = max(at, self.blocked_until_ms)  # sleep until the next launch slot, never poll
                wakes.append(at / 1000.0)
        if not wakes:
            return None
        wait = max(min(wakes) - now, 0.05)
        if wait > IDLE_EXIT_S and not self.stuck:
            return None
        return min(wait, BACKOFF_MAX_S)

    # -- drain ---------------------------------------------------------------------------------
    def tree_failed(self) -> float:
        """Drain-wide backoff for a tree that failed verification (including at startup): nothing
        is traversed and no maintenance runs until the scheduled retry. Returns the wait."""
        now = self.now()
        if self.tree_backoff is None:
            self.tree_backoff = Stuck(now)
            self.log("tree_changed")
        delay = self.tree_backoff.bump(now)
        self.write_health_file()
        return delay

    def tree_ok(self) -> None:
        if self.conn is None:
            self.conn = broker_db.connect(self.paths.db)
        if self.tree_backoff is not None:
            self.tree_backoff = None
            self.log("tree_verified")
            self.write_health_file()
        if not self.recovered:
            self.recover()

    def drain(self, once: bool = False, max_loops: int = 1_000_000) -> Dict[str, int]:
        for _ in range(max_loops):
            if not self.tree_intact():
                wait = self.tree_failed()
                if once:
                    break
                self.sleeps.append(wait)
                self.sleep(wait)
                continue
            self.tree_ok()
            self.reload_config()
            self.scan()
            self.maintenance()
            self.classify_ready()
            if once:
                break
            # Invalid config: pending inbox work waits for the fix (launchd's QueueDirectories
            # relaunches, throttled), never a 50 ms spin.
            wait = 0.05 if self.config_ok and self.unstuck_entries() else self.next_wake_s()
            if wait is None:
                break
            self.sleeps.append(wait)
            self.sleep(wait)
        return dict(self.stats)

    # -- health-check --------------------------------------------------------------------------
    PROBES = (
        ("om_probe_positive", "User 1", "@王主人 合同终稿今天下班前需要你审批，财务在等你签字。", "needs_you"),
        ("om_probe_negative", "User 2", "@王主人 中午大家去吃火锅吗？纯闲聊，不用回。", "ignore"),
    )

    def health_check(self) -> Dict[str, Any]:
        """Synthetic acceptance for the CURRENT installation, policy, route and context: Seatbelt
        denial probe, then a positive and a negative classification whose wire request the trusted
        forwarder accepted exactly once with upstream 200. Only then is the approval recorded."""
        self.require_tree()  # before the database, the probe or any scratch file
        if not self.recovered:
            self.recover()
        config = self.reload_config()
        if not config or not config.get("dsh"):
            raise SystemExit("run configure-dsh first (broker.json missing or invalid)")
        cfg = config["dsh"]
        result: Dict[str, Any] = {"status": "failed"}
        try:
            rubric = self.rubric()
            dc.validate_rubric(rubric)
            fp, snap = self.approval_identity(rubric, config)
            node, dsh_root = cfg.get("node", dc.DEFAULT_NODE), cfg.get("dsh_root", dc.DEFAULT_DSH_ROOT)
            # The full content digest (minutes on a 1.3 GB install) is keyed by the INSTALLATION
            # identity alone: a rubric- or route-only change reuses it, yet still needs these probes.
            content_key = hashlib.sha256(json.dumps([snap["node"], snap["dsh_root"], snap["metadata_sha256"],
                                                     snap["native_addons"]]).encode()).hexdigest()
            prev = broker_db.health(self.conn)
            content = prev.get("content_sha256") if prev.get("content_key") == content_key else None
            if not content:
                content = dc.install_content_sha256(node, dsh_root)
            self.require_tree()  # the install digest takes minutes: verify again right before scratch
            probe = dc.seatbelt_probe(self.paths.run, self.deny_paths(), {
                "outside": self.paths.config, "orca_dir": os.path.join(os.path.expanduser("~"), ".orca"),
                "db": self.paths.db, "write_outside": os.path.join(self.paths.root, "probe-should-not-exist")},
                node_path=node, dsh_root=dsh_root, parent_id=self.run_id())
            if not dc.probe_ok(probe):
                raise dc.ClassifierError("policy_denied", "seatbelt probe did not match the expected denials")
            classifier = self.classifier_factory(cfg, rubric)
            if hasattr(classifier, "preflight"):
                classifier.preflight = lambda: self._config_unchanged(config)
            key = self.key_loader(cfg)
            try:
                for mid, label, text, expected in self.PROBES:
                    probe_now = self.now_ms()  # fresh clock for every reservation
                    body = {"chat_name": "合成探测群", "triggers": [{"message_id": mid, "create_time_ms": probe_now,
                                                                 "sender_label": label, "msg_type": "text", "text": text,
                                                                 "broadcast_also": False}], "context": []}
                    ok, _slot = broker_db.reserve_launch(self.conn, probe_now, config["limits"]["hourly_launch_cap"],
                                                        config["limits"]["daily_launch_cap"])
                    if not ok:
                        raise dc.ClassifierError("launch_cap")
                    decisions = classifier.classify(dc.render_observation([body], [mid]), [mid], key)
                    report = getattr(classifier, "last_report", None)
                    audit = [tuple(a[:3]) for a in (report.proxy_audit if report is not None else [])]
                    if audit != [("allow", "approved", 200)]:
                        raise dc.ClassifierError("policy_violation", "wire acceptance")
                    if decisions[0]["class"] != expected:
                        raise dc.ClassifierError("probe_misclassified", mid)
            finally:
                del key
            if self.approval_identity(rubric, config)[0] != fp or not self._config_unchanged(config):
                raise dc.ClassifierError("fingerprint_mismatch", "changed during acceptance")
            done = self.now_ms()
            result = {"status": "green", "fingerprint": fp, "content_sha256": content, "content_key": content_key,
                      "context": self.context, "checked_ms": done, "mode": "dsh", "probe_failures": 0,
                      "next_probe_ms": done + 7 * broker_db.DAY_MS}
            broker_db.set_health(self.conn, result)
            scope = self.reconcile()
            released, expired = broker_db.release_held(self.conn, done, scope)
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

    def _config_unchanged(self, config: Dict[str, Any]) -> bool:
        try:
            return load_config(self.paths) == config
        except SystemExit:
            return False

    def close(self) -> None:
        if self.conn is not None:
            self.conn.close()


# ---------------------------------------------------------------------------------------------
# Lock, status, doctor, selftest
# ---------------------------------------------------------------------------------------------

class InstanceLock:
    def __init__(self, path: str) -> None:
        self.path = path
        self.fd: Optional[int] = None

    def acquire(self) -> bool:
        self.fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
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
        try:
            ok = stat.S_IMODE(_real_dir(d).st_mode) == 0o700
        except (OSError, SystemExit):
            ok = False
        checks.append(("dir_0700:%s" % os.path.relpath(d, paths.root), ok))
    for f in (paths.config, paths.rubric, paths.db):
        ok = os.path.isfile(f) and not os.path.islink(f) and stat.S_IMODE(os.lstat(f).st_mode) == 0o600
        checks.append(("file_0600:%s" % os.path.basename(f), ok))
    checks.append(("binding_record_valid", read_binding(paths.binding) is not None))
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
            cl = dc.DshClassifier(d["base_url"], d["model"], d["effort"], rubric, paths.run,
                                  node_path=d.get("node", dc.DEFAULT_NODE), dsh_root=d.get("dsh_root", dc.DEFAULT_DSH_ROOT))
            cl.check_install()
            dc.verify_composition(cl.dsh_root, dc.render_patch(d["base_url"], d["model"], d["effort"], rubric))
            checks.append(("dsh_installed_and_composition", True))
            dc.validate_keychain_ids(d["keychain_service"], d["keychain_account"])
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
                print(json.dumps({k: v for k, v in res.items() if k in ("status", "reason", "context", "released")}))
                return 0 if res.get("status") == "green" else 1
            if args.cmd == "drain":
                print(json.dumps({"ok": True, "stats": broker.drain(once=args.once)}))
                return 0
            if args.cmd in ("status", "shadow-report"):
                broker.require_tree()
                print(json.dumps(broker_db.status_counts(broker.conn), sort_keys=True))
                return 0
        finally:
            broker.close()
    finally:
        lock.release()
    return 2


if __name__ == "__main__":
    sys.exit(main())
