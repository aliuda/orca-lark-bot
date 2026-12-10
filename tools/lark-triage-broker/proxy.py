"""Trusted local allowlist forward proxy for the sandboxed DSH classifier (Python 3.9 stdlib only).

The Seatbelt policy lets the classifier child connect to exactly one place: this proxy's numeric
loopback listener. The proxy accepts only ``CONNECT <host>:<port>`` to the single host:port taken
from the approved ``baseURL``; everything else (other hosts / ports, plain HTTP, any other method,
malformed requests) is answered ``403`` and closed. After ``200``, the first TLS record must be a
ClientHello whose SNI equals the CONNECT host, otherwise the tunnel is dropped.

The proxy is opaque: it never sees plaintext, so upstream certificate validation is done by the
client (Node's trust store). The audit log keeps only ``(decision, host, port, bytes_up,
bytes_down)``; never headers, bodies or credentials.
"""

import json
import re
import select
import socket
import socketserver
import struct
import threading
import time
from typing import Dict, List, Optional, Tuple

HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
MAX_HEADER_BYTES = 8192
MAX_CLIENT_HELLO_BYTES = 16384
CONNECT_TIMEOUT_S = 10.0
IDLE_TIMEOUT_S = 120.0
SEND_TIMEOUT_S = 30.0


def parse_sni(record: bytes) -> Optional[str]:
    """Server name from a TLS ClientHello record, or None when absent / malformed."""
    try:
        if len(record) < 5 or record[0] != 0x16:
            return None
        rec_len = struct.unpack("!H", record[3:5])[0]
        body = record[5 : 5 + rec_len]
        if len(body) < 4 or body[0] != 0x01:
            return None
        p = 4 + 2 + 32  # handshake header, client_version, random
        sid_len = body[p]
        p += 1 + sid_len
        cs_len = struct.unpack("!H", body[p : p + 2])[0]
        p += 2 + cs_len
        comp_len = body[p]
        p += 1 + comp_len
        if p + 2 > len(body):
            return None
        ext_total = struct.unpack("!H", body[p : p + 2])[0]
        p += 2
        end = min(len(body), p + ext_total)
        while p + 4 <= end:
            ext_type, ext_len = struct.unpack("!HH", body[p : p + 4])
            p += 4
            if ext_type == 0:  # server_name
                q = p + 2
                while q + 3 <= p + ext_len:
                    name_type = body[q]
                    name_len = struct.unpack("!H", body[q + 1 : q + 3])[0]
                    q += 3
                    if name_type == 0:
                        return body[q : q + name_len].decode("ascii", "strict").lower()
                    q += name_len
                return None
            p += ext_len
    except (IndexError, struct.error, UnicodeDecodeError):
        return None
    return None


def _read_tls_record(sock: socket.socket, deadline: float) -> bytes:
    buf = b""
    need = 5
    while len(buf) < need:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("client hello timeout")
        sock.settimeout(remaining)
        chunk = sock.recv(need - len(buf))
        if not chunk:
            raise ConnectionError("client closed before hello")
        buf += chunk
        if len(buf) == 5 and need == 5:
            rec_len = struct.unpack("!H", buf[3:5])[0]
            if rec_len > MAX_CLIENT_HELLO_BYTES:
                raise ValueError("client hello too large")
            need = 5 + rec_len
    return buf


class AllowlistProxy:
    """One allowed ``host:port``; numeric loopback listener; in-memory audit tuples."""

    def __init__(
        self,
        allowed_host: str,
        allowed_port: int,
        listen_port: int = 0,
        resolve_override: Optional[Dict[Tuple[str, int], Tuple[str, int]]] = None,
        audit_path: Optional[str] = None,
        require_sni: bool = True,
    ) -> None:
        host = allowed_host.lower()
        if not HOST_RE.match(host) or re.match(r"^[0-9.]+$", host) or not (0 < int(allowed_port) < 65536):
            raise ValueError("invalid allowlisted host or port")
        self.allowed = (host, int(allowed_port))
        self.listen_port = int(listen_port)
        self.resolve_override = dict(resolve_override or {})
        self.audit_path = audit_path
        self.require_sni = require_sni
        self.audit: List[Tuple[str, str, int, int, int]] = []
        self._lock = threading.Lock()
        self._server: Optional[socketserver.ThreadingTCPServer] = None
        self._thread: Optional[threading.Thread] = None

    # -- audit ---------------------------------------------------------------------------------
    def _record(self, decision: str, host: str, port: int, up: int = 0, down: int = 0) -> None:
        safe_host = host if HOST_RE.match(host or "") else "<invalid>"
        entry = (decision, safe_host, int(port) if isinstance(port, int) else 0, int(up), int(down))
        with self._lock:
            self.audit.append(entry)
            if self.audit_path:
                with open(self.audit_path, "a", encoding="utf-8") as fh:
                    fh.write(json.dumps({"decision": entry[0], "host": entry[1], "port": entry[2], "bytes_up": entry[3], "bytes_down": entry[4], "at": int(time.time())}) + "\n")

    def audit_snapshot(self) -> List[Tuple[str, str, int, int, int]]:
        with self._lock:
            return list(self.audit)

    # -- lifecycle -----------------------------------------------------------------------------
    def start(self) -> Tuple[str, int]:
        proxy = self

        class Handler(socketserver.BaseRequestHandler):
            def handle(self) -> None:  # noqa: D401
                proxy._handle(self.request)

        class Server(socketserver.ThreadingTCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self._server = Server(("127.0.0.1", self.listen_port), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, name="triage-proxy", daemon=True)
        self._thread.start()
        return self._server.server_address  # type: ignore[return-value]

    @property
    def address(self) -> Tuple[str, int]:
        assert self._server is not None
        return self._server.server_address  # type: ignore[return-value]

    def stop(self) -> None:
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None

    def __enter__(self) -> "AllowlistProxy":
        self.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.stop()

    # -- request handling ----------------------------------------------------------------------
    def _deny(self, client: socket.socket, decision: str, host: str = "", port: int = 0) -> None:
        self._record(decision, host, port)
        try:
            client.sendall(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
        except OSError:
            pass

    def _handle(self, client: socket.socket) -> None:
        try:
            client.settimeout(10.0)
            head = b""
            while b"\r\n\r\n" not in head:
                chunk = client.recv(1024)
                if not chunk:
                    return
                head += chunk
                if len(head) > MAX_HEADER_BYTES:
                    return self._deny(client, "deny_header_too_large")
            request_line = head.split(b"\r\n", 1)[0].decode("latin-1")
            parts = request_line.split(" ")
            if len(parts) != 3 or parts[0] != "CONNECT" or not parts[2].startswith("HTTP/1."):
                return self._deny(client, "deny_method")
            target = parts[1]
            m = re.match(r"^\[?([A-Za-z0-9.\-:]+?)\]?:(\d{1,5})$", target)
            if not m:
                return self._deny(client, "deny_target")
            host, port = m.group(1).lower(), int(m.group(2))
            if (host, port) != self.allowed:
                return self._deny(client, "deny_host", host, port)
            # Bytes already read past the header would be the start of the TLS stream: refuse
            # pipelining so the SNI check always sees the first record.
            if head.index(b"\r\n\r\n") + 4 != len(head):
                return self._deny(client, "deny_pipelined", host, port)
            upstream_addr = self.resolve_override.get((host, port), (host, port))
            try:
                upstream = socket.create_connection(upstream_addr, timeout=CONNECT_TIMEOUT_S)
            except OSError:
                self._record("upstream_unreachable", host, port)
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                return
            with upstream:
                client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                first = b""
                if self.require_sni:
                    try:
                        first = _read_tls_record(client, time.monotonic() + 10.0)
                    except (OSError, ValueError, TimeoutError, ConnectionError):
                        self._record("deny_no_client_hello", host, port)
                        return
                    if parse_sni(first) != host:
                        self._record("deny_sni_mismatch", host, port)
                        return
                    upstream.sendall(first)
                up, down = self._relay(client, upstream)
                self._record("allow", host, port, up + len(first), down)
        except OSError:
            return

    @staticmethod
    def _relay(a: socket.socket, b: socket.socket) -> Tuple[int, int]:
        up = down = 0
        a.setblocking(False)
        b.setblocking(False)
        socks = [a, b]
        last = time.monotonic()
        while True:
            readable, _, errored = select.select(socks, [], socks, 1.0)
            if errored:
                break
            if not readable:
                if time.monotonic() - last > IDLE_TIMEOUT_S:
                    break
                continue
            last = time.monotonic()
            closed = False
            for s in readable:
                try:
                    data = s.recv(65536)
                except (BlockingIOError, InterruptedError):
                    continue
                except OSError:
                    closed = True
                    break
                if not data:
                    closed = True
                    break
                other = b if s is a else a
                # Bounded send: a peer that stops reading cannot pin this thread forever.
                other.settimeout(SEND_TIMEOUT_S)
                try:
                    other.sendall(data)
                except OSError:  # includes socket.timeout
                    closed = True
                    break
                finally:
                    other.setblocking(False)
                if s is a:
                    up += len(data)
                else:
                    down += len(data)
            if closed:
                break
        return up, down


def host_port_from_base_url(base_url: str) -> Tuple[str, int]:
    """``https://host[:port]/path`` -> ``(host, port)``; only https is accepted."""
    from urllib.parse import urlsplit

    parts = urlsplit(base_url)
    if parts.scheme != "https" or not parts.hostname:
        raise ValueError("baseURL must be an absolute https URL")
    if parts.username or parts.password or parts.query or parts.fragment:
        raise ValueError("baseURL must not carry credentials, a query or a fragment")
    host = parts.hostname.lower()
    if not HOST_RE.match(host) or re.match(r"^[0-9.]+$", host) or host == "localhost" or host.endswith(".localhost"):
        # DSH bypasses proxies for loopback origins, and IP literals defeat the host allowlist.
        raise ValueError("baseURL host must be a non-loopback DNS name")
    return host, parts.port or 443


__all__ = ["AllowlistProxy", "host_port_from_base_url", "parse_sni"]
