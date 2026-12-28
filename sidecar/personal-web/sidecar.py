#!/usr/bin/env python3
"""Private NDJSON sidecar for the Orca personal Lark web integration.

stdout carries protocol JSON only.  stderr carries static, redacted log event
names.  Credentials are accepted only through the upstream login adapter and
are persisted in a private atomic ``0600`` JSON session file; they are never
included in responses, events, or logs.

Python 3.9+; the IPC and session/unit-test paths use only the standard library.
"""
from __future__ import annotations

import fcntl
import io
import json
import os
import stat
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional

from adapter import SendError  # Loads only the standard library; larkx waits for verification.
from installer import InstallError, ensure_data_dir, install_upstream, verify_installed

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


class SidecarError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message

    def as_dict(self) -> Dict[str, str]:
        return {"code": self.code, "message": self.message}


def _safe_id(value: Any) -> Any:
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    return None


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
        self.connection_state = "disconnected"
        self.login_state = "logged_out"
        self.user_id: Optional[str] = None
        self.session: Optional[Dict[str, Any]] = None
        self.should_stop = False
        self.write_lock = threading.Lock()
        self.history_thread: Optional[threading.Thread] = None

    # ---------- output and logs ----------

    def log(self, event: str, level: str = "info", **fields: str) -> None:
        try:
            line = json.dumps(
                {"type": "log", "level": level, "event": event, **fields},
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
        if self.user_id and message.get("sender_id") == self.user_id == message.get("self_user_id"):
            self.emit("message", **message)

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
        self.user_id = clean.get("user_id")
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
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > 1024 * 1024:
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
        self.user_id = value.get("user_id")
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
        for path in Path(self.data_dir).glob(".session-*.tmp"):
            path.unlink()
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
            sys.dont_write_bytecode = True
            sys.path.insert(0, self.upstream_dir)
            from adapter import LarkXAdapter
            self.adapter = LarkXAdapter(self.emit_message, self.save_session, self._connection_changed)
        return self.adapter

    def _connection_changed(self, state):
        self.connection_state = state
        self.emit(state)

    def _disconnect_adapter(self) -> None:
        adapter, self.adapter = self.adapter, None
        self.connection_state = "disconnected"
        if adapter is not None:
            try:
                adapter.disconnect()
            except Exception:
                # Cleanup must continue even when the network loop is unhealthy.
                pass

    # ---------- commands ----------

    def _status(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        return {
            "protocol": PROTOCOL_VERSION,
            "connected": self.connection_state == "connected",
            "logged_in": self.session is not None or os.path.lexists(self.session_path),
        }

    def _install(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        # A damaged existing install is never silently repaired or loaded.
        if os.path.lexists(self.upstream_dir):
            result = self._installed()
        else:
            result = install_upstream(self.manifest_path, self.upstream_dir, fetcher=self.fetcher)
        return {"installed": True, "files": result["files"]}

    def _login_start(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        if self.connection_state != "disconnected" or self.session is not None:
            raise SidecarError("ALREADY_LOGGED_IN", "logout before switching accounts")
        result = self._get_adapter().login_start()
        self.login_state = "waiting"
        return {"ascii_qr": result["ascii_qr"], "poll_state": "waiting"}

    def _login_poll(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        result = self._get_adapter().login_poll()
        state = result["poll_state"]
        if state == "done":
            self.save_session(result["session"])
        return {"poll_state": state}

    def _connect(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        session = self.session or self.load_session()
        if not session or not self.user_id or self.connection_state != "disconnected":
            raise SidecarError("INVALID_STATE", "a signed-in, disconnected account is required")
        self.connection_state = "connecting"
        try:
            self._get_adapter().connect(session)
        except Exception:
            self._disconnect_adapter()
            raise
        if self.connection_state == "connecting":
            self.connection_state = "connected"
        state = self.connection_state
        return {"connected": state == "connected", "reconnecting": state == "reconnecting", "user_id": self.user_id}

    def _disconnect(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        self._disconnect_adapter()
        self.emit("disconnected", reason="requested")
        return {"connected": False}

    def _chat_history(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        adapter = self.adapter
        if (adapter is None or not self.session or not self.user_id
                or self.connection_state not in ("connected", "reconnecting")):
            raise SidecarError("INVALID_STATE", "an authenticated account is required")
        chat = params.get("chat_id")
        before, maximum = params.get("before_position"), params.get("max_position")
        limit = params.get("limit", 40)
        light, parent = params.get("light") is True, params.get("parent_id")
        if (not isinstance(chat, str) or not chat.strip() or type(limit) is not int
                or any(p is not None and (type(p) is not int or p < 1) for p in (before, maximum))
                or (parent is not None and (not light or not isinstance(parent, str)))):
            raise SidecarError("INVALID_PARAMS", "invalid history parameters")

        # A single upstream HTTP operation can outlive the deadline. Bound the IPC
        # wait and never queue more work behind an abandoned network call.
        if self.history_thread and self.history_thread.is_alive():
            raise SidecarError("BUSY", "history read still in progress")
        pages = []

        def read():
            try:
                pages.append(adapter.chat_history(chat, before_position=before, max_position=maximum,
                                                  limit=limit, light=light, parent_id=parent))
            except Exception:
                pass  # Do not print third-party errors or historical content.

        self.history_thread = threading.Thread(target=read, daemon=True)
        self.history_thread.start()
        self.history_thread.join(2.2 if light else 20)
        if not pages or adapter is not self.adapter or self.connection_state == "disconnected":
            raise SidecarError("HISTORY_FAILED", "history unavailable")
        return pages[0]

    def _send_reply(self, params: Mapping[str, Any]) -> Dict[str, Any]:
        chat_id = params.get("chat_id")
        text = params.get("text")
        root_id, parent_id = params.get("root_id"), params.get("parent_id")
        if self.adapter is None or self.session is None or not all(
            isinstance(i, str) and i.strip() for i in (chat_id, root_id, parent_id)
        ):
            raise SidecarError("INVALID_PARAMS", "an authenticated account and quoted reply target are required")
        if not isinstance(text, str) or not text.rstrip().endswith("[AI回复]"):
            raise SidecarError("INVALID_PARAMS", "fixed AI marker is required")
        result = self.adapter.send_reply(chat_id, text, root_id=root_id, parent_id=parent_id)
        message_id = result.get("message_id")
        if not isinstance(message_id, str) or not message_id.strip() or message_id.startswith("-"):
            raise SidecarError("SEND_UNCERTAIN", "delivery unconfirmed, do not retry")
        return {"sent": True, "message_id": message_id}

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
            "chat_history": self._chat_history,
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
                if key not in response and command != "chat_history":
                    response[key] = value
            return response
        except (InstallError, SidecarError, SendError) as error:
            self.log("command_failed:" + command, level="error", **error.as_dict())
            return self._error_response(request_id, error)
        except Exception as error:
            # Never include third-party exception text: it could contain cookies,
            # tokens, request headers, or message/session payloads.
            self.log("command_failed:" + command, level="error", code="INTERNAL_ERROR", message=type(error).__name__)
            return self._error_response(
                request_id,
                SidecarError("INTERNAL_ERROR", "command failed without exposing sensitive details"),
            )

    @staticmethod
    def _error_response(request_id: Any, error: Any) -> Dict[str, Any]:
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
    parser.add_argument("--data-dir", required=True)
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        # One writer per runtime directory, including during overlapping worker restarts.
        data = ensure_data_dir(args.data_dir)
        fd = os.open(data, os.O_RDONLY)
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        os.environ.update(LARKX_HOME=data, LARKX_MARK_READ="false", PYTHON_DOTENV_DISABLED="1")
        sidecar = Sidecar(data_dir=data)
        # No untrusted library prints, warnings or tracebacks on either protocol stream.
        sys.stdout = sys.stderr = open(os.devnull, "w")
        return sidecar.run()
    except Exception:
        return 1


if __name__ == "__main__":
    sys.exit(main())
