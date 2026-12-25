"""Test-only mock of an Anthropic-compatible Messages endpoint (TLS + SSE), Python 3.9 stdlib.

Records every request (path, selected headers, parsed JSON body). The API key header value is
never stored: only whether it equals the expected test key. Scripted responses:

* ``answer``: one text block carrying ``answer_text`` (a classification JSON).
* ``tool_call``: first a ``tool_use`` block (stop_reason ``tool_use``) whose ``bash`` command is the
  caller's ``tool_command`` (tests pass a unique, test-owned marker), then ``answer_text``.
"""

import json
import os
import ssl
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Dict, List, Optional

MOCK_MODEL = "mock-triage-model"


def make_test_cert(directory: str, hostname: str) -> Dict[str, str]:
    """Self-signed cert/key for ``hostname`` (LibreSSL ``openssl req -addext``)."""
    cert = os.path.join(directory, "mock-cert.pem")
    key = os.path.join(directory, "mock-key.pem")
    subprocess.run(
        [
            "/usr/bin/openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
            "-keyout", key, "-out", cert, "-days", "1",
            "-subj", "/CN=%s" % hostname,
            "-addext", "subjectAltName=DNS:%s" % hostname,
            "-addext", "basicConstraints=critical,CA:TRUE",
        ],
        check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30,
    )
    return {"cert": cert, "key": key}


def _sse(event: Dict[str, Any]) -> bytes:
    return ("event: %s\ndata: %s\n\n" % (event["type"], json.dumps(event))).encode("utf-8")


def _text_events(text: str, model: str) -> List[Dict[str, Any]]:
    return [
        {"type": "message_start", "message": {"id": "msg_mock", "type": "message", "role": "assistant", "model": model,
                                               "content": [], "usage": {"input_tokens": 10, "output_tokens": 0}}},
        {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}},
        {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 20}},
        {"type": "message_stop"},
    ]


def _tool_events(model: str, command: str) -> List[Dict[str, Any]]:
    return [
        {"type": "message_start", "message": {"id": "msg_mock_tool", "type": "message", "role": "assistant", "model": model,
                                               "content": [], "usage": {"input_tokens": 10, "output_tokens": 0}}},
        {"type": "content_block_start", "index": 0,
         "content_block": {"type": "tool_use", "id": "toolu_mock_1", "name": "bash", "input": {}}},
        {"type": "content_block_delta", "index": 0,
         "delta": {"type": "input_json_delta", "partial_json": json.dumps({"command": command})}},
        {"type": "content_block_stop", "index": 0},
        {"type": "message_delta", "delta": {"stop_reason": "tool_use"}, "usage": {"output_tokens": 5}},
        {"type": "message_stop"},
    ]


class MockMessagesServer:
    def __init__(self, cert: str, key: str, expected_key: str, mode: str = "answer", answer_text: str = "",
                 tool_command: str = "true") -> None:
        self.cert = cert
        self.key = key
        self.expected_key = expected_key
        self.mode = mode
        self.answer_text = answer_text
        self.tool_command = tool_command
        self.requests: List[Dict[str, Any]] = []
        self._lock = threading.Lock()
        self._server: Optional[ThreadingHTTPServer] = None

    def start(self) -> int:
        mock = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *args: Any) -> None:  # silence
                return

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("content-length") or 0)
                if self.headers.get("transfer-encoding", "").lower() == "chunked":
                    raw = b""
                    while True:
                        size = int(self.rfile.readline().strip() or b"0", 16)
                        if size == 0:
                            self.rfile.readline()
                            break
                        raw += self.rfile.read(size)
                        self.rfile.readline()
                else:
                    raw = self.rfile.read(length)
                try:
                    body = json.loads(raw.decode("utf-8"))
                except ValueError:
                    body = None
                with mock._lock:
                    index = len(mock.requests)
                    mock.requests.append({
                        "path": self.path,
                        "key_ok": self.headers.get("x-api-key") == mock.expected_key,
                        "has_authorization": "authorization" in {k.lower() for k in self.headers.keys()},
                        "anthropic_version": self.headers.get("anthropic-version"),
                        "body": body,
                    })
                model = (body or {}).get("model", "mock")
                if mock.mode == "tool_call" and index == 0:
                    events = _tool_events(model, mock.tool_command)
                else:
                    events = _text_events(mock.answer_text, model)
                payload = b"".join(_sse(e) for e in events)
                self.send_response(200)
                self.send_header("content-type", "text/event-stream")
                self.send_header("content-length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(self.cert, self.key)
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        server.daemon_threads = True
        self._server = server
        threading.Thread(target=server.serve_forever, daemon=True).start()
        return server.server_address[1]

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
