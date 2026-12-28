#!/usr/bin/env python3
"""Offline stdlib-only tests for the personal-web installer and NDJSON IPC."""
from __future__ import annotations

import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import installer  # noqa: E402
import sidecar as sidecar_module  # noqa: E402


def sha256(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


class FakeAdapter:
    def __init__(self):
        self.sent = []
        self.connect_calls = []
        self.disconnect_calls = 0
        self.mark_read_calls = 0

    def connect(self, session):
        self.connect_calls.append(session)
        return {"state": "connected"}

    def send_reply(self, chat_id, text, root_id=None, parent_id=None):
        self.sent.append(
            {"chat_id": chat_id, "text": text, "root_id": root_id, "parent_id": parent_id}
        )
        return {"message_id": "om_fake_1"}

    def mark_read(self, *args, **kwargs):
        self.mark_read_calls += 1
        raise AssertionError("mark-read must never be called")

    def disconnect(self):
        self.disconnect_calls += 1

    def login_start(self):
        return {"qr_url": "qr://offline", "ascii_qr": "ASCII", "poll_state": "waiting"}

    def login_poll(self):
        return {"poll_state": "waiting"}


class InstallerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="orca-larkx-test-")
        self.base = Path(self.temp.name)
        self.manifest_path = self.base / "upstream.json"
        self.runtime = self.base / "runtime"
        self.target = self.runtime / "upstream"
        self.files = {
            "larkx/__init__.py": b"__version__ = 'test'\n",
            "larkx/proto/cmd_map.json": b'{"offline": true}\n',
        }

    def tearDown(self):
        self.temp.cleanup()

    def write_manifest(self, files=None, digest_overrides=None):
        files = self.files if files is None else files
        digest_overrides = digest_overrides or {}
        payload = {
            "repo": "cv-cat/LarkAgentX",
            "commit": "97ad48e69e34bd8c78ee30f795b7c3759dd81659",
            "rawBaseUrl": "https://upstream.invalid",
            "files": [
                {"path": path, "sha256": digest_overrides.get(path, sha256(body))}
                for path, body in sorted(files.items())
            ],
            "pythonDeps": [],
        }
        self.manifest_path.write_text(json.dumps(payload), encoding="utf-8")
        return payload

    def fetcher(self, files=None):
        files = self.files if files is None else files

        def fetch(path):
            if path in files:
                return files[path]
            raise KeyError(path)

        return fetch

    def test_valid_install_and_verify_modes(self):
        self.write_manifest()
        result = installer.install_upstream(self.manifest_path, self.target, fetcher=self.fetcher())
        self.assertTrue(result["ok"])
        self.assertEqual(result["files"], 2)
        verified = installer.verify_installed(self.manifest_path, self.target)
        self.assertEqual(verified["files"], 2)
        self.assertEqual(stat.S_IMODE(self.target.stat().st_mode), 0o700)
        for relative, body in self.files.items():
            full = self.target / relative
            self.assertEqual(full.read_bytes(), body)
            self.assertIn(stat.S_IMODE(full.stat().st_mode), (0o600, 0o644))
            self.assertEqual(stat.S_IMODE(full.stat().st_mode), 0o600)
        for entry in self.runtime.iterdir():
            self.assertNotIn(".staging-", entry.name)

    def test_tampered_byte_and_unexpected_file_fail_closed(self):
        self.write_manifest()
        installer.install_upstream(self.manifest_path, self.target, fetcher=self.fetcher())
        victim = self.target / "larkx/__init__.py"
        victim.write_bytes(b"tampered")
        with self.assertRaises(installer.InstallError) as caught:
            installer.verify_installed(self.manifest_path, self.target)
        self.assertEqual(caught.exception.code, "DIGEST_MISMATCH")

        victim.write_bytes(self.files["larkx/__init__.py"])
        (self.target / "larkx/evil_extra.py").write_bytes(b"unexpected")
        with self.assertRaises(installer.InstallError) as caught:
            installer.verify_installed(self.manifest_path, self.target)
        self.assertEqual(caught.exception.code, "UNEXPECTED_FILE")

    def test_missing_file_or_world_readable_source_blocks_reactivation(self):
        self.write_manifest()
        installer.install_upstream(self.manifest_path, self.target, fetcher=self.fetcher())
        victim = self.target / "larkx/__init__.py"
        victim.chmod(0o644)
        with self.assertRaises(installer.InstallError):
            installer.verify_installed(self.manifest_path, self.target)
        victim.unlink()
        bridge = sidecar_module.Sidecar(self.runtime, self.manifest_path)
        with mock.patch.object(sidecar_module, "install_upstream") as fetch:
            self.assertFalse(bridge.dispatch({"id": "check", "cmd": "install"})["ok"])
            self.assertFalse(bridge.dispatch({"id": "login", "cmd": "login_start"})["ok"])
            fetch.assert_not_called()

    def test_wrong_download_digest_leaves_no_active_or_staging_files(self):
        self.write_manifest(digest_overrides={"larkx/__init__.py": "0" * 64})
        with self.assertRaises(installer.InstallError) as caught:
            installer.install_upstream(self.manifest_path, self.target, fetcher=self.fetcher())
        self.assertEqual(caught.exception.code, "DIGEST_MISMATCH")
        self.assertFalse(self.target.exists())
        self.assertEqual(list(self.runtime.glob("*.staging-*")), []) if self.runtime.exists() else None

    def test_failed_update_preserves_previous_active_bytes(self):
        self.write_manifest()
        installer.install_upstream(self.manifest_path, self.target, fetcher=self.fetcher())
        old = (self.target / "larkx/__init__.py").read_bytes()
        bad_files = dict(self.files)
        bad_files["larkx/__init__.py"] = b"new but wrong"
        self.write_manifest(files=self.files, digest_overrides={"larkx/__init__.py": sha256(b"expected other")})
        with self.assertRaises(installer.InstallError):
            installer.install_upstream(self.manifest_path, self.target, fetcher=self.fetcher(bad_files))
        self.assertEqual((self.target / "larkx/__init__.py").read_bytes(), old)

    def test_path_traversal_and_absolute_paths_are_rejected_before_fetch(self):
        bad_paths = ["../evil.py", "larkx/../../evil.py", "/tmp/orca-absolute-evil.py"]
        for bad_path in bad_paths:
            with self.subTest(path=bad_path):
                payload = {
                    "commit": "a" * 40,
                    "rawBaseUrl": "https://upstream.invalid",
                    "files": [{"path": bad_path, "sha256": "1" * 64}],
                }
                self.manifest_path.write_text(json.dumps(payload), encoding="utf-8")

                def forbidden_fetch(url):
                    raise AssertionError("fetcher must not run for unsafe paths")

                with self.assertRaises(installer.InstallError) as caught:
                    installer.install_upstream(self.manifest_path, self.target, fetcher=forbidden_fetch)
                self.assertIn(caught.exception.code, ("PATH_TRAVERSAL", "UNSAFE_PATH"))
                self.assertFalse(self.target.exists())
        self.assertFalse((self.runtime / "evil.py").exists())

    def test_symlink_is_rejected(self):
        self.write_manifest()
        installer.install_upstream(self.manifest_path, self.target, fetcher=self.fetcher())
        outside = self.base / "outside.py"
        outside.write_bytes(b"outside")
        os.symlink(outside, self.target / "larkx/link.py")
        with self.assertRaises(installer.InstallError) as caught:
            installer.verify_installed(self.manifest_path, self.target)
        self.assertEqual(caught.exception.code, "SYMLINK_REJECTED")

    def test_ensure_venv_is_inside_private_data_dir(self):
        data_dir = self.base / "data"

        def fake_create(target):
            bin_dir = Path(target) / "bin"
            bin_dir.mkdir(parents=True)
            (bin_dir / "python").write_text("#!/bin/sh\n", encoding="utf-8")

        with mock.patch.object(installer.venv, "EnvBuilder") as builder:
            builder.return_value.create.side_effect = fake_create
            result = installer.ensure_venv(data_dir)
        self.assertEqual(Path(result["path"]), data_dir / "venv")
        self.assertTrue(str(result["python"]).startswith(str(data_dir / "venv")))

    def test_real_manifest_pins_22_verified_entries(self):
        manifest = json.loads((HERE / "upstream.json").read_text(encoding="utf-8"))
        self.assertEqual(manifest["commit"], "97ad48e69e34bd8c78ee30f795b7c3759dd81659")
        self.assertEqual(len(manifest["files"]), 22)
        self.assertEqual(len({entry["path"] for entry in manifest["files"]}), 22)
        for entry in manifest["files"]:
            self.assertRegex(entry["sha256"], r"^[0-9a-f]{64}$")
            self.assertFalse(entry["path"].startswith("/"))
            self.assertNotIn("..", entry["path"].split("/"))
        self.assertIn("websockets==15.0.1", (HERE / manifest["requirements"]).read_text())


class SidecarTests(unittest.TestCase):
    SECRET_COOKIE = "cookie-SUPER-SECRET-VALUE-928374"
    SECRET_CSRF = "csrf-SUPER-SECRET-VALUE-192837"

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="orca-sidecar-test-")
        self.base = Path(self.temp.name)
        self.data_dir = self.base / "data"
        self.output = None
        self.errors = None

    def tearDown(self):
        self.temp.cleanup()

    def make_sidecar(self, adapter=None, input_text=""):
        self.output = sidecar_module.io.StringIO()
        self.errors = sidecar_module.io.StringIO()
        adapter = adapter if adapter is not None else FakeAdapter()
        sidecar = sidecar_module.Sidecar(
            data_dir=self.data_dir,
            adapter=adapter,
            input_stream=sidecar_module.io.StringIO(input_text),
            output_stream=self.output,
            log_stream=self.errors,
        )
        return sidecar, adapter

    def command(self, command, request_id, **params):
        payload = {"id": request_id, "command": command}
        payload.update(params)
        return json.dumps(payload)

    def lines(self, stream):
        return [json.loads(line) for line in stream.getvalue().splitlines() if line.strip()]

    def test_read_only_history_requires_session_and_survives_reconnect(self):
        sidecar, adapter = self.make_sidecar()
        page = dict(messages=[{"content": "private history"}], has_more=False,
                    next_before_position=None, scanned_positions=5)
        adapter.chat_history = mock.Mock(return_value=page)
        request = dict(cmd="chat_history", chat_id="23", before_position=6, max_position=8, limit=5)
        self.assertFalse(sidecar.dispatch(request)["ok"])
        sidecar.save_session({"user_id": "123", "cookies": {"session": self.SECRET_COOKIE}})
        self.assertFalse(sidecar.dispatch(request)["ok"])
        self.assertTrue(sidecar.dispatch({"cmd": "connect"})["ok"])
        sidecar._connection_changed("reconnecting")
        for bad in (0, -2, True, "7", 1.1):
            self.assertEqual(sidecar.dispatch(dict(request, before_position=bad))["code"], "INVALID_PARAMS")
        result = sidecar.dispatch(request)
        self.assertEqual(result["result"], page)
        self.assertNotIn("messages", result)  # Keep the bounded NDJSON frame to a single copy.
        adapter.chat_history.assert_called_once_with("23", before_position=6, max_position=8,
                                                     limit=5, light=False, parent_id=None)
        adapter.chat_history.side_effect = TimeoutError("private history")
        error = sidecar.dispatch(request)
        self.assertFalse(error["ok"])
        self.assertNotIn("private history", str(error) + self.errors.getvalue() + self.output.getvalue())
        self.assertTrue(sidecar.dispatch({"cmd": "ping"})["ok"])
        sidecar.dispatch({"cmd": "logout"})
        self.assertFalse(sidecar.dispatch(request)["ok"])
        self.assertEqual(adapter.mark_read_calls, 0)

    def test_session_0600_redaction_and_atomic_logout_wipe(self):
        sidecar, adapter = self.make_sidecar()
        sidecar.save_session(
            {
                "cookies": {"session": self.SECRET_COOKIE},
                "csrf_token": self.SECRET_CSRF,
                "user_id": "ou_test_self",
            }
        )
        session_path = self.data_dir / "session.json"
        self.assertEqual(stat.S_IMODE(session_path.stat().st_mode), 0o600)
        loaded = sidecar.load_session()
        self.assertEqual(loaded["csrf_token"], self.SECRET_CSRF)
        sidecar.log("status")
        sidecar._write_json(sidecar.dispatch({"id": "status", "command": "status"}))
        response = sidecar.dispatch({"id": "logout", "command": "logout"})
        self.assertTrue(response["ok"])
        self.assertFalse(session_path.exists())
        self.assertIsNone(sidecar.session)
        self.assertIsNone(sidecar.user_id)
        self.assertEqual(adapter.disconnect_calls, 1)
        leftovers = [p.name for p in self.data_dir.iterdir() if p.name.startswith(".session-")]
        self.assertEqual(leftovers, [])
        combined = self.output.getvalue() + self.errors.getvalue() + json.dumps(response)
        self.assertNotIn(self.SECRET_COOKIE, combined)
        self.assertNotIn(self.SECRET_CSRF, combined)

    def test_ndjson_roundtrip_send_reply_never_mark_read_and_recovers_after_bad_json(self):
        commands = [
            self.command("ping", "p1"),
            self.command("status", "s1"),
            self.command("connect", "c1"),
            self.command(
                "send_reply",
                "r1",
                chat_id="oc_test",
                root_id="om_root",
                parent_id="om_parent",
                text="hello offline [AI回复]",
            ),
            "this is not json " + self.SECRET_COOKIE,
            self.command("ping", "p2"),
            self.command("logout", "l1"),
            self.command("shutdown", "x1"),
        ]
        sidecar, adapter = self.make_sidecar(input_text="\n".join(commands) + "\n")
        sidecar.save_session(
            {"cookies": {"session": self.SECRET_COOKIE}, "csrf_token": self.SECRET_CSRF, "user_id": "ou_self"}
        )
        sidecar.load_session()
        code = sidecar.run()
        self.assertEqual(code, 0)
        messages = self.lines(self.output)
        self.assertEqual(messages[0]["type"], "ready")
        responses = {message["id"]: message for message in messages if message.get("type") == "response"}
        self.assertTrue(responses["p1"]["ok"])
        self.assertTrue(responses["p1"]["pong"])
        self.assertTrue(responses["s1"]["ok"])
        self.assertTrue(responses["c1"]["ok"])
        self.assertTrue(responses["r1"]["ok"])
        self.assertEqual(responses["r1"]["message_id"], "om_fake_1")
        self.assertTrue(responses["p2"]["ok"], "malformed JSON must not terminate the loop")
        self.assertTrue(responses["l1"]["ok"])
        self.assertTrue(responses["x1"]["ok"])
        self.assertEqual(
            adapter.sent,
            [
                {
                    "chat_id": "oc_test",
                    "text": "hello offline [AI回复]",
                    "root_id": "om_root",
                    "parent_id": "om_parent",
                }
            ],
        )
        self.assertEqual(adapter.mark_read_calls, 0)
        errors = [message for message in messages if message.get("type") == "error"]
        self.assertEqual(errors[0]["error"]["code"], "MALFORMED_JSON")
        combined = self.output.getvalue() + self.errors.getvalue()
        self.assertNotIn(self.SECRET_COOKIE, combined)
        self.assertNotIn(self.SECRET_CSRF, combined)
        self.assertFalse((self.data_dir / "session.json").exists())

    def test_http_reply_during_reconnect_and_state_events(self):
        bridge, adapter = self.make_sidecar()
        request = dict(id="send", cmd="send_reply", chat_id="chat", parent_id="parent",
                       root_id="root", text="answer [AI回复]")
        self.assertFalse(bridge.dispatch(request)["ok"])
        bridge.save_session({"cookies": {"session": self.SECRET_COOKIE}, "user_id": "owner"})
        self.assertTrue(bridge.dispatch({"cmd": "connect"})["connected"])
        bridge._connection_changed("reconnecting")
        self.assertFalse(bridge.dispatch({"cmd": "status"})["connected"])
        self.assertFalse(bridge.dispatch({"cmd": "connect"})["ok"])
        self.assertTrue(bridge.dispatch(request)["sent"])
        bridge._connection_changed("connected")
        self.assertTrue(bridge.dispatch({"cmd": "status"})["connected"])
        self.assertEqual([m["event"] for m in self.lines(self.output)], ["reconnecting", "connected"])
        bridge.dispatch({"cmd": "disconnect"})
        self.assertFalse(bridge.dispatch(request)["ok"])
        self.assertEqual(len(adapter.sent), 1)

    def test_unmarked_send_rejected_and_missing_receipt_never_retried(self):
        bridge, adapter = self.make_sidecar()
        adapter.send_reply = mock.Mock(return_value={"message_id": None})
        bridge.save_session({"cookies": {"session": self.SECRET_COOKIE}, "user_id": "owner"})
        self.assertTrue(bridge.dispatch({"cmd": "connect"})["connected"])
        request = dict(id="send", cmd="send_reply", chat_id="chat", parent_id="parent", root_id="root")
        self.assertFalse(bridge.dispatch(dict(request, text="untagged"))["ok"])
        adapter.send_reply.assert_not_called()
        self.assertEqual(bridge.dispatch(dict(request, text="tagged [AI回复]"))["code"], "SEND_UNCERTAIN")
        adapter.send_reply.assert_called_once_with("chat", "tagged [AI回复]", root_id="root", parent_id="parent")
        self.assertEqual(adapter.mark_read_calls, 0)

    def test_send_error_code_crosses_ipc_and_stderr_without_third_party_text(self):
        bridge, adapter = self.make_sidecar()
        bridge.save_session({"cookies": {"session": self.SECRET_COOKIE}, "user_id": "owner"})
        request = dict(id="send", cmd="send_reply", chat_id="chat", parent_id="parent", root_id="root",
                       text="private body [AI回复]")
        for raised, code, message in [
            (sidecar_module.SendError("HTTP_ERROR", "HTTP 502"), "HTTP_ERROR", "HTTP 502"),
            (ValueError("private body " + self.SECRET_COOKIE), "INTERNAL_ERROR", "ValueError"),
        ]:
            adapter.send_reply = mock.Mock(side_effect=raised)
            reply = bridge.dispatch(request)
            self.assertEqual((reply["ok"], reply["error"]["code"]), (False, code))
            self.assertEqual(self.lines(self.errors)[-1], {
                "type": "log", "level": "error", "event": "command_failed:send_reply", "code": code, "message": message})
            combined = json.dumps(reply) + self.errors.getvalue()
            self.assertNotIn(self.SECRET_COOKIE, combined)
            self.assertNotIn("private body", combined)
        self.assertEqual(reply["error"]["message"], "command failed without exposing sensitive details")

    def test_invalid_session_permissions_and_secret_bearing_exceptions(self):
        bridge, adapter = self.make_sidecar()
        bridge.save_session({"cookies": {"session": self.SECRET_COOKIE}, "user_id": "owner"})
        Path(bridge.session_path).chmod(0o644)
        with self.assertRaises(sidecar_module.SidecarError):
            bridge.load_session()
        adapter.connect = mock.Mock(side_effect=ValueError(self.SECRET_COOKIE))
        reply = bridge.dispatch({"cmd": "connect", "id": "connect"})
        self.assertFalse(reply["ok"])
        self.assertNotIn(self.SECRET_COOKIE, json.dumps(reply) + self.errors.getvalue())

    def test_message_event_has_required_normalized_fields(self):
        sidecar, _ = self.make_sidecar()
        sidecar.user_id = "ou_self"
        event = dict(message_id="om_1", chat_id="oc_1", chat_type="p2p", sender_id="ou_self",
                     self_user_id="ou_self", sender_type="user", create_time_ms=1700000000000,
                     text="@Owner hello", at_self=True, is_backfill=False, root_id="om_root")
        sidecar.emit_message(dict(event, sender_id="ou_other"))
        sidecar.emit_message(event)
        self.assertEqual(self.lines(self.output), [dict(event, type="message", event="message")])

    def test_subprocess_entrypoint_survives_malformed_line(self):
        data_dir = self.base / "subprocess-data"
        payload = "\n".join(
            [
                self.command("ping", "a"),
                "{bad json",
                self.command("status", "b"),
                self.command("shutdown", "c"),
            ]
        ) + "\n"
        completed = subprocess.run(
            [sys.executable, str(HERE / "sidecar.py"), "--data-dir", str(data_dir)],
            input=payload,
            text=True,
            capture_output=True,
            timeout=15,
            check=False,
        )
        self.assertEqual(completed.returncode, 0, completed.stderr)
        messages = [json.loads(line) for line in completed.stdout.splitlines() if line.strip()]
        responses = {m.get("id"): m for m in messages if m.get("type") == "response"}
        self.assertTrue(responses["a"]["ok"])
        self.assertTrue(responses["b"]["ok"])
        self.assertTrue(responses["c"]["ok"])
        errors = [message for message in messages if message.get("type") == "error"]
        self.assertEqual(errors[0]["error"]["code"], "MALFORMED_JSON")
        self.assertNotIn("{bad json", completed.stdout + completed.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
