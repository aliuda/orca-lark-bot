#!/usr/bin/env python3
"""Private NDJSON sidecar for the Orca personal Lark web integration.

stdout carries protocol JSON only.  stderr carries static, redacted log event
names.  Credentials are accepted only through the upstream login adapter and
are persisted in a private atomic ``0600`` JSON session file; they are never
included in responses, events, or logs.

Python 3.9+; the IPC and session/unit-test paths use only the standard library.
"""
from __future__ import annotations

import asyncio
import hashlib
import importlib
import io
import json
import os
import re
import stat
import sys
import tempfile
import threading
import time
import traceback
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional

if __package__:
    from .installer import (
        InstallError,
        ensure_data_dir,
        ensure_venv,
        install_dependencies,
        install_upstream,
        verify_installed,
    )
else:
    from installer import (
        InstallError,
        ensure_data_dir,
        ensure_venv,
        install_dependencies,
        install_upstream,
        verify_installed,
    )

PROTOCOL_VERSION = 1
SESSION_FILENAME = "session.json"
UPSTREAM_DIRECTORY = "upstream"
CREDENTIAL_KEYS = (
    "region",
    "cookies",
    "saved_at",
    "device_id",
    "app_key",
    "user_id",
    "csrf_token",
    "web_app_id",
)
MESSAGE_FIELDS = (
    "message_id",
    "chat_id",
    "chat_type",
    "sender_id",
    "self_user_id",
    "create_time_ms",
    "is_backfill",
    "text",
    "mentions",
    "at_self",
    "root_id",
    "parent_id",
    "thread_id",
)
SENSITIVE_PATTERN = re.compile(
    r"(?i)\b(cookie|cookies|token|csrf_token|session|password|secret|authorization)\b"
    r"(\s*[:=]\s*)([^\s,;\"'}]+)"
)


class SidecarError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message

    def as_dict(self) -> Dict[str, str]:
        return {"code": self.code, "message": self.message}


def redact_log_text(value: str) -> str:
    """Defense in depth for accidentally included key/value secrets."""

    return SENSITIVE_PATTERN.sub(lambda m: m.group(1) + m.group(2) + "<redacted>", value)


def _safe_id(value: Any) -> Any:
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return None


def _as_text(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    if isinstance(value, dict):
        for key in ("id", "open_id", "user_id", "chat_id"):
            if key in value:
                return _as_text(value[key])
    return None


def normalize_message(raw: Mapping[str, Any], self_user_id: Optional[str] = None) -> Dict[str, Any]:
    """Whitelist and normalize an upstream/live message for the Node host."""

    def first(*keys: str) -> Any:
        for key in keys:
            if key in raw and raw[key] is not None:
                return raw[key]
        return None

    sender = first("sender_id", "from_id", "sender")
    sender_id = _as_text(sender)
    mentions = first("mentions", "at_list") or []
    if not isinstance(mentions, list):
        mentions = []
    at_self = bool(first("at_self", "at_me"))
    if self_user_id and not at_self:
        for mention in mentions:
            if isinstance(mention, Mapping) and _as_text(mention) == self_user_id:
                at_self = True
                break
    create_time = first("create_time_ms", "create_time", "at", "timestamp")
    create_time_ms: Optional[int]
    if isinstance(create_time, (int, float)) and not isinstance(create_time, bool):
        # Blueprint accepts both seconds and milliseconds; >1e12 is milliseconds.
        create_time_ms = int(create_time if create_time > 1e12 else create_time * 1000)
    else:
        create_time_ms = None
    text = first("text", "content")
    if not isinstance(text, str):
        text = "" if text is None else str(text)
    normalized: Dict[str, Any] = {
        "message_id": _as_text(first("message_id", "msg_id", "id")),
        "chat_id": _as_text(first("chat_id", "chatId", "chat")),
        "chat_type": first("chat_type", "chatType"),
        "sender_id": sender_id,
        "self_user_id": _as_text(first("self_user_id", "account_id")) or self_user_id,
        "create_time_ms": create_time_ms,
        "is_backfill": bool(first("is_backfill", "backfill")),
        "text": text,
        "mentions": mentions,
        "at_self": at_self,
        "root_id": _as_text(first("root_id", "root")),
        "parent_id": _as_text(first("parent_id", "parent", "quote_id")),
        "thread_id": _as_text(first("thread_id", "topic_id")),
    }
    return {key: normalized.get(key) for key in MESSAGE_FIELDS}


class LarkXAdapter:
    """Thin, synchronous facade over the verified upstream LarkX modules.

    Network behavior is entirely upstream and is never exercised by the unit
    tests.  ``send_reply`` deliberately exposes no read-receipt operation.
    """

    def __init__(
        self,
        upstream_dir: str,
        data_dir: str,
        on_message: Callable[[Dict[str, Any]], None],
        on_session: Callable[[Dict[str, Any]], None],
    ):
        self.upstream_dir = upstream_dir
        self.data_dir = data_dir
        self.on_message = on_message
        self.on_session = on_session
        self.auth_module = importlib.import_module("larkx.auth")
        self.client_module = importlib.import_module("larkx.client")
        self.region_module = importlib.import_module("larkx.region")
        self.auth: Any = None
        self.client: Any = None
        self.qr: Any = None
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self.thread: Optional[threading.Thread] = None
        self.future: Any = None
        self.closing = False
        self.user_id: Optional[str] = None

    def _region(self, name: Optional[str]) -> Any:
        getter = getattr(self.region_module, "get_region")
        return getter(name or "feishu")

    def _new_auth(self, session: Optional[Mapping[str, Any]] = None) -> Any:
        # Give upstream a private path even though refreshes are persisted by us.
        auth_dir = os.path.join(self.data_dir, "larkx")
        os.makedirs(auth_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(auth_dir, 0o700)
        except OSError:
            pass
        auth_path = os.path.join(auth_dir, "upstream-auth.json")
        auth = self.auth_module.LarkAuth(path=Path(auth_path))
        if session:
            for key in CREDENTIAL_KEYS:
                if key in session:
                    setattr(auth, key, session[key])
            self.user_id = _as_text(session.get("user_id"))
        # Upstream credential refreshes call save(); capture them instead of
        # allowing a second, differently protected credentials file.
        auth.save = self._auth_did_refresh
        return auth

    def _auth_did_refresh(self) -> None:
        if self.auth is None:
            return
        session = self._session_from_auth(self.auth)
        self.on_session(session)

    @staticmethod
    def _session_from_auth(auth: Any) -> Dict[str, Any]:
        session: Dict[str, Any] = {}
        for key in CREDENTIAL_KEYS:
            if hasattr(auth, key):
                value = getattr(auth, key)
                # Never persist unrelated object graphs accidentally.
                if isinstance(value, (str, int, float, bool, dict, list)) or value is None:
                    session[key] = value
        session["saved_at"] = time.time()
        return session

    def login_start(self) -> Dict[str, Any]:
        self.qr = self.auth_module.QrLogin(self._region(None))
        url = getattr(self.qr, "qr_content", None)
        if not isinstance(url, str) or not url:
            raise SidecarError("QR_UNAVAILABLE", "upstream did not return a QR payload")
        ascii_qr: Optional[str] = None
        try:
            import qrcode  # type: ignore

            code = qrcode.QRCode()
            code.add_data(url)
            code.make(fit=True)
            buffer = io.StringIO()
            code.print_ascii(out=buffer)
            ascii_qr = buffer.getvalue()
        except Exception:
            ascii_qr = None
        return {"qr_url": url, "ascii_qr": ascii_qr, "poll_state": "waiting"}

    def login_poll(self) -> Dict[str, Any]:
        if self.qr is None:
            return {"poll_state": "expired"}
        finished = False
        try:
            self.qr.wait(timeout=0.01, interval=0)
            finished = bool(getattr(self.qr, "finished", False))
        except Exception:
            # The reference state machine treats a transient poll error as wait.
            return {"poll_state": "waiting"}
        if not finished:
            data = getattr(self.qr, "data", None)
            return {"poll_state": "expired" if data is not None else "waiting"}

        auth = self._new_auth()
        user = self.qr.finish(auth)
        self.auth = auth
        self.user_id = _as_text(user) or _as_text(getattr(auth, "user_id", None))
        session = self._session_from_auth(auth)
        if self.user_id:
            session["user_id"] = self.user_id
        self.on_session(session)
        return {"poll_state": "done", "user_id": self.user_id, "session": session}

    def connect(self, session: Optional[Mapping[str, Any]] = None) -> Dict[str, Any]:
        if self.client is not None and self.thread and self.thread.is_alive():
            return {"state": "connected", "user_id": self.user_id}
        self.closing = False
        self.auth = self._new_auth(session)
        self.client = self.client_module.LarkClient(self.auth)
        self.loop = asyncio.new_event_loop()

        def run_loop() -> None:
            asyncio.set_event_loop(self.loop)
            try:
                self.loop.run_forever()
            finally:
                pending = asyncio.all_tasks(self.loop)
                for task in pending:
                    task.cancel()
                try:
                    self.loop.run_until_complete(asyncio.gather(*pending, return_exceptions=True))
                except Exception:
                    pass
                self.loop.close()

        self.thread = threading.Thread(target=run_loop, name="larkx-websocket", daemon=True)
        self.thread.start()
        self.future = asyncio.run_coroutine_threadsafe(
            self.client.connect_websocket(self._raw_message), self.loop
        )
        return {"state": "connecting", "user_id": self.user_id}

    def _raw_message(self, raw: Any, *args: Any) -> None:
        if isinstance(raw, Mapping):
            message = normalize_message(raw, self.user_id)
            if not message["self_user_id"]:
                message["self_user_id"] = self.user_id
            self.on_message(message)

    def send_reply(
        self,
        chat_id: str,
        text: str,
        root_id: Optional[str] = None,
        parent_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        if self.client is None:
            raise SidecarError("NOT_CONNECTED", "connect before sending a reply")
        result = self.client.send_msg(text, chat_id, root_id=root_id, quote_id=parent_id)
        if isinstance(result, int) and result < 0:
            raise SidecarError("SEND_REJECTED", "upstream rejected the reply")
        return {"message_id": result}

    def disconnect(self) -> None:
        self.closing = True
        client, loop, future = self.client, self.loop, self.future
        self.client = None
        self.future = None
        try:
            if client is not None and hasattr(client, "close"):
                client.close()
        except Exception:
            pass
        try:
            if future is not None:
                future.cancel()
        except Exception:
            pass
        if loop is not None and loop.is_running():
            loop.call_soon_threadsafe(loop.stop)
        if self.thread is not None:
            self.thread.join(timeout=1.0)
        self.thread = None
        self.loop = None


def load_verified_adapter(
    upstream_dir: str,
    data_dir: str,
    on_message: Callable[[Dict[str, Any]], None],
    on_session: Callable[[Dict[str, Any]], None],
) -> LarkXAdapter:
    """Import upstream only after the caller has verified the complete tree."""

    sys.dont_write_bytecode = True
    if upstream_dir not in sys.path:
        sys.path.insert(0, upstream_dir)
    try:
        return LarkXAdapter(upstream_dir, data_dir, on_message, on_session)
    except ImportError:
        raise SidecarError(
            "PYTHON_DEPENDENCY_MISSING",
            "upstream Python dependencies are missing; install pythonDeps in the private venv",
        ) from None
    except SidecarError:
        raise
    except Exception:
        raise SidecarError("ADAPTER_LOAD_FAILED", "verified upstream adapter could not be loaded") from None


class Sidecar:
    def __init__(
        self,
        data_dir: os.PathLike,
        manifest_path: Optional[os.PathLike] = None,
        upstream_dir: Optional[os.PathLike] = None,
        fetcher: Optional[Callable[..., bytes]] = None,
        adapter: Optional[Any] = None,
        adapter_factory: Optional[Callable[[], Any]] = None,
        input_stream: Any = None,
        output_stream: Any = None,
        log_stream: Any = None,
    ):
        self.data_dir = ensure_data_dir(data_dir)
        self.manifest_path = os.path.abspath(
            os.fspath(manifest_path or Path(__file__).with_name("upstream.json"))
        )
        self.upstream_dir = os.path.abspath(
            os.fspath(upstream_dir or os.path.join(self.data_dir, UPSTREAM_DIRECTORY))
        )
        self.session_path = os.path.join(self.data_dir, SESSION_FILENAME)
        self.fetcher = fetcher
        self.adapter = adapter
        self.adapter_factory = adapter_factory
        self.input = input_stream or sys.stdin
        self.output = output_stream or sys.stdout
        self.log_output = log_stream or sys.stderr
        self.connected = False
        self.login_state = "logged_out"
        self.user_id: Optional[str] = None
        self.session: Optional[Dict[str, Any]] = None
        self.should_stop = False
        self.write_lock = threading.Lock()

    # ---------- output and logs ----------

    def log(self, event: str, level: str = "info") -> None:
        try:
            line = json.dumps(
                {"type": "log", "level": level, "event": redact_log_text(event)},
                separators=(",", ":"),
                ensure_ascii=False,
            )
            self.log_output.write(line + "\n")
            self.log_output.flush()
        except Exception:
            pass

    def emit(self, event: str, **fields: Any) -> None:
        message: Dict[str, Any] = {"type": event, "event": event}
        for key, value in fields.items():
            if key not in ("type", "event"):
                message[key] = value
        self._write_json(message)

    def _write_json(self, message: Mapping[str, Any]) -> None:
        line = json.dumps(message, separators=(",", ":"), ensure_ascii=False)
        with self.write_lock:
            self.output.write(line + "\n")
            self.output.flush()

    def emit_message(self, message: Mapping[str, Any]) -> None:
        normalized = normalize_message(message, self.user_id)
        if not normalized["self_user_id"]:
            normalized["self_user_id"] = self.user_id
        if normalized["sender_id"] == self.user_id and self.user_id:
            # Live own messages are still delivered; Node owns trigger gates.
            pass
        self.emit("message", **normalized)

    # ---------- private session storage ----------

    def save_session(self, session: Mapping[str, Any]) -> Dict[str, Any]:
        if not isinstance(session, Mapping) or not session.get("cookies"):
            raise SidecarError("SESSION_INVALID", "login did not produce a usable cookie session")
        clean = {key: session[key] for key in CREDENTIAL_KEYS if key in session}
        clean["cookies"] = session["cookies"]
        clean["saved_at"] = time.time()
        try:
            encoded = json.dumps(clean, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        except (TypeError, ValueError):
            raise SidecarError("SESSION_INVALID", "session contains non-JSON values") from None
        ensure_data_dir(self.data_dir)
        fd, temp_path = tempfile.mkstemp(prefix=".session-", suffix=".tmp", dir=self.data_dir)
        try:
            os.fchmod(fd, 0o600)
            with os.fdopen(fd, "wb") as handle:
                handle.write(encoded)
                handle.flush()
                os.fsync(handle.fileno())
            os.chmod(temp_path, 0o600)
            os.replace(temp_path, self.session_path)
            os.chmod(self.session_path, 0o600)
            self._fsync_directory(self.data_dir)
        except Exception:
            try:
                os.unlink(temp_path)
            except OSError:
                pass
            raise SidecarError("SESSION_WRITE_FAILED", "private session could not be saved") from None
        self.session = dict(clean)
        self.user_id = _as_text(clean.get("user_id"))
        self.login_state = "logged_in"
        return {"saved": True}

    @staticmethod
    def _fsync_directory(path: str) -> None:
        try:
            fd = os.open(path, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        except OSError:
            pass

    def load_session(self) -> Optional[Dict[str, Any]]:
        try:
            st = os.lstat(self.session_path)
        except FileNotFoundError:
            return None
        except OSError:
            raise SidecarError("SESSION_READ_FAILED", "session file cannot be inspected") from None
        if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
            raise SidecarError("SESSION_UNSAFE", "session file must be a regular file")
        if stat.S_IMODE(st.st_mode) != 0o600:
            raise SidecarError("SESSION_PERMISSIONS", "session file must have mode 0600")
        try:
            with open(self.session_path, "rb") as handle:
                raw = handle.read()
            value = json.loads(raw.decode("utf-8"))
        except (OSError, UnicodeError, json.JSONDecodeError):
            raise SidecarError("SESSION_INVALID", "session file is unreadable or invalid") from None
        if not isinstance(value, dict) or not value.get("cookies"):
            raise SidecarError("SESSION_INVALID", "session file is missing required login state")
        self.session = value
        self.user_id = _as_text(value.get("user_id"))
        self.login_state = "logged_in"
        return value

    def wipe_session(self) -> None:
        try:
            st = os.lstat(self.session_path)
        except FileNotFoundError:
            st = None
        except OSError:
            raise SidecarError("SESSION_WIPE_FAILED", "session file cannot be inspected") from None
        if st is not None:
            try:
                # unlink is atomic and also removes a symlink itself, never its target.
                os.unlink(self.session_path)
                self._fsync_directory(self.data_dir)
            except OSError:
                raise SidecarError("SESSION_WIPE_FAILED", "session file could not be removed") from None
        self.session = None
        self.user_id = None
        self.login_state = "logged_out"

    # ---------- adapter lifecycle ----------

    def _installed(self) -> Dict[str, Any]:
        return verify_installed(self.manifest_path, self.upstream_dir)

    def _get_adapter(self) -> Any:
        if self.adapter is not None:
            return self.adapter
        if self.adapter_factory is not None:
            self.adapter = self.adapter_factory()
        else:
            # Verification is intentionally immediately before import.
            self._installed()
            self.adapter = load_verified_adapter(
                self.upstream_dir,
                self.data_dir,
                self.emit_message,
                self.save_session,
            )
        if self.adapter is None:
            raise SidecarError("ADAPTER_UNAVAILABLE", "adapter factory returned no client")
        try:
            self.adapter.on_message = self.emit_message
            self.adapter.on_session = self.save_session
        except Exception:
            pass
        return self.adapter

    def _disconnect_adapter(self) -> None:
        adapter, self.adapter = self.adapter, None
        self.connected = False
        if adapter is not None:
            try:
                adapter.disconnect()
            except Exception:
                # Cleanup must continue even when the network loop is unhealthy.
                pass

    # ---------- commands ----------

    def _status(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        installed = False
        install_error: Optional[Dict[str, str]] = None
        files: Optional[int] = None
        try:
            result = self._installed()
            installed = True
            files = result.get("files")
        except InstallError as error:
            install_error = error.as_dict()
        session_present = os.path.isfile(self.session_path) and not os.path.islink(self.session_path)
        return {
            "protocol": PROTOCOL_VERSION,
            "installed": installed,
            "files": files,
            "install_error": install_error,
            "connected": self.connected,
            "logged_in": self.session is not None or session_present,
            "session_present": session_present,
            "login_state": self.login_state,
            "user_id": self.user_id,
            "python": sys.version.split()[0],
            "upstream_dir": self.upstream_dir,
        }

    def _install(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        ensure_data_dir(self.data_dir)
        self._disconnect_adapter()
        result = install_upstream(self.manifest_path, self.upstream_dir, fetcher=self.fetcher)
        response: Dict[str, Any] = {
            "installed": True,
            "files": result.get("files"),
            "commit": result.get("commit"),
        }
        if params.get("install_deps"):
            response["dependencies"] = install_dependencies(self.manifest_path, self.data_dir)
        elif params.get("create_venv"):
            response["venv"] = ensure_venv(self.data_dir)
        return response

    def _login_start(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        adapter = self._get_adapter()
        result = adapter.login_start()
        self.login_state = "waiting"
        safe = {
            "qr_url": result.get("qr_url") or result.get("url") or result.get("qr_content"),
            "ascii_qr": result.get("ascii_qr"),
            "poll_state": result.get("poll_state", "waiting"),
        }
        if not safe["qr_url"]:
            raise SidecarError("QR_UNAVAILABLE", "adapter did not return a QR URL")
        self.emit("qr", **safe)
        return safe

    def _login_poll(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        adapter = self._get_adapter()
        result = adapter.login_poll() or {}
        state = result.get("poll_state") or result.get("state") or "waiting"
        if state == "done":
            session = result.get("session")
            if session is not None:
                self.save_session(session)
            elif self.session is None:
                # A fake/adapter may already have persisted through callback.
                self.load_session()
            self.login_state = "logged_in"
            safe = {"poll_state": "done", "user_id": self.user_id or result.get("user_id")}
            self.emit("login_complete", **safe)
            return safe
        if state == "expired":
            self.login_state = "expired"
        else:
            self.login_state = "waiting"
        return {"poll_state": state}

    def _connect(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        adapter = self._get_adapter()
        try:
            session = self.session or self.load_session()
        except SidecarError:
            raise
        result = adapter.connect(session) or {}
        self.connected = True
        self.login_state = "connected" if session else self.login_state
        response = {"connected": True, "state": result.get("state", "connected"), "user_id": self.user_id}
        self.emit("status", connected=True, state=response["state"], login_state=self.login_state)
        return response

    def _disconnect(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        self._disconnect_adapter()
        self.emit("disconnected", reason="requested")
        return {"connected": False}

    def _send_reply(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        chat_id = params.get("chat_id")
        text = params.get("text")
        if not isinstance(chat_id, str) or not chat_id:
            raise SidecarError("INVALID_PARAMS", "chat_id is required")
        if not isinstance(text, str):
            raise SidecarError("INVALID_PARAMS", "text must be a string")
        root_id = params.get("root_id")
        parent_id = params.get("parent_id")
        if root_id is not None and not isinstance(root_id, str):
            raise SidecarError("INVALID_PARAMS", "root_id must be a string or null")
        if parent_id is not None and not isinstance(parent_id, str):
            raise SidecarError("INVALID_PARAMS", "parent_id must be a string or null")
        adapter = self._get_adapter()
        # Exactly one outbound API operation.  There is intentionally no
        # mark_read parameter, fallback, or read-receipt method invocation.
        result = adapter.send_reply(chat_id, text, root_id=root_id, parent_id=parent_id) or {}
        if not isinstance(result, dict):
            result = {"message_id": result}
        return {"sent": True, "message_id": result.get("message_id")}

    def _logout(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        self._disconnect_adapter()
        try:
            self.wipe_session()
        finally:
            self.session = None
            self.user_id = None
            self.login_state = "logged_out"
        self.emit("disconnected", reason="logout")
        return {"logged_out": True, "session_present": False}

    def _shutdown(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        self._disconnect_adapter()
        self.should_stop = True
        return {"shutdown": True}

    def _ping(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        return {"pong": True, "protocol": PROTOCOL_VERSION}

    def dispatch(self, request: Any) -> Dict[str, Any]:
        request_id = _safe_id(request.get("id")) if isinstance(request, dict) else None
        if not isinstance(request, dict):
            return {
                "type": "response",
                "id": None,
                "ok": False,
                "error": {"code": "INVALID_REQUEST", "message": "request must be a JSON object"},
            }
        command = request.get("command") or request.get("cmd") or request.get("method")
        params = request.get("params")
        if params is None:
            params = request
        if not isinstance(params, dict):
            return self._error_response(request_id, SidecarError("INVALID_PARAMS", "params must be an object"))
        handlers: Dict[str, Callable[[Mapping[str, Any]], Dict[str, Any]]] = {
            "ping": self._ping,
            "status": self._status,
            "install": self._install,
            "login_start": self._login_start,
            "login_poll": self._login_poll,
            "connect": self._connect,
            "disconnect": self._disconnect,
            "send_reply": self._send_reply,
            "logout": self._logout,
            "shutdown": self._shutdown,
        }
        if not isinstance(command, str) or command not in handlers:
            return self._error_response(request_id, SidecarError("UNKNOWN_COMMAND", "unknown sidecar command"))
        try:
            result = handlers[command](params)
            response: Dict[str, Any] = {"type": "response", "id": request_id, "ok": True, "result": result}
            # Also expose common result fields at the top level for simple hosts.
            for key, value in result.items():
                if key not in response:
                    response[key] = value
            return response
        except InstallError as error:
            return self._error_response(request_id, error)
        except SidecarError as error:
            return self._error_response(request_id, error)
        except Exception:
            # Never include third-party exception text: it could contain cookies,
            # tokens, request headers, or message/session payloads.
            self.log("command_failed:" + command, level="error")
            return self._error_response(
                request_id,
                SidecarError("INTERNAL_ERROR", "command failed without exposing sensitive details"),
            )

    @staticmethod
    def _error_response(request_id: Any, error: Any) -> Dict[str, Any]:
        if isinstance(error, InstallError):
            payload = error.as_dict()
        else:
            payload = error.as_dict()
        response = {"type": "response", "id": request_id, "ok": False, "error": payload}
        response["code"] = payload.get("code")
        return response

    def run(self) -> int:
        self.emit("ready", protocol=PROTOCOL_VERSION)
        try:
            for line in self.input:
                try:
                    request = json.loads(line)
                except (json.JSONDecodeError, UnicodeError):
                    self.emit(
                        "error",
                        error={"code": "MALFORMED_JSON", "message": "input line is not valid JSON"},
                    )
                    continue
                response = self.dispatch(request)
                self._write_json(response)
                if self.should_stop:
                    break
        finally:
            self._disconnect_adapter()
        return 0


def main(argv: Optional[List[str]] = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--data-dir",
        default=os.environ.get("ORCA_LARKX_DATA_DIR") or os.path.join(str(Path.home()), ".orca-larkx-personal"),
    )
    parser.add_argument("--manifest", default=str(Path(__file__).with_name("upstream.json")))
    parser.add_argument("--upstream-dir", default=None)
    args = parser.parse_args(argv)
    try:
        sidecar = Sidecar(
            data_dir=args.data_dir,
            manifest_path=args.manifest,
            upstream_dir=args.upstream_dir,
        )
    except Exception:
        # stdout must remain NDJSON; a startup failure is a structured stderr log.
        print(
            json.dumps(
                {"type": "error", "error": {"code": "STARTUP_FAILED", "message": "private data directory unavailable"}}
            ),
            file=sys.stderr,
        )
        return 1
    return sidecar.run()


if __name__ == "__main__":
    sys.exit(main())
