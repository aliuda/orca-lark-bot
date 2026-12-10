"""Trusted Messages forwarder for the sandboxed DSH classifier (Python 3.9 stdlib only).

The Seatbelt policy lets the classifier child open exactly one TCP connection target: this
forwarder's numeric loopback listener. The child is configured with
``baseURL = http://<approved-host>/<path>`` and ``HTTP(S)_PROXY = http://127.0.0.1:<port>``. DSH
(undici 8) sends a plain-HTTP absolute-form request to the proxy for an ``http:`` origin (no
tunnel). The host is non-loopback, so DSH never bypasses the proxy. This trusted process then
enforces everything a compromised client could otherwise skip:

* request authority: only ``POST http://<approved-host>[:80]<messages path> HTTP/1.1`` with one
  matching ``Host`` header, a strict header grammar, one ``Content-Length`` and no transfer coding;
* request content: one strict JSON object (no duplicate keys, no NaN) with a strict field allowlist
  at every level, no ``tools`` or ``tool_choice``, the exact model, ``system`` equal to the approved
  rubric, the approved effort and exactly one user turn of text blocks. The upstream request is then
  REBUILT from trusted values (pinned provider headers, policy model/rubric/effort/limit, the bound
  observation); the caller's bytes and headers are never forwarded;
* caller authentication: the child is given a fresh random single-use capability per launch (as
  its ``x-api-key``). It is compared in constant time BEFORE the body is read, and the request is
  bound to the exact rendered observation and output-token limit of that launch. The capability
  is consumed atomically before anything is sent upstream, so a second request (a replay, another
  local process, or a retry) is refused and never spends the provider credential;
* live authorization: an optional ``authorize`` callback (binding, privacy mode, configuration) is
  evaluated before network setup and AGAIN after TLS succeeds, immediately before the credential
  or any byte of the request is transmitted;
* credentials: inbound credential headers are dropped. The Broker injects the Keychain key here,
  so the key never enters the sandbox;
* upstream identity: the approved name is resolved here, and every non-public address (loopback,
  private, link-local, unspecified, multicast, reserved, IPv4-mapped) is refused, which defeats DNS
  rebinding to local services. TLS uses ``ssl.create_default_context()`` with hostname checking,
  CERT_REQUIRED and TLS 1.2 or later. A sandboxed client cannot weaken any of it;
* resources: capacity is taken BEFORE a worker thread exists (excess connections are refused and
  closed at once), absolute per-connection deadlines, bounded DNS resolution, bounded bodies, an
  audit ring buffer, every active socket closed and worker threads joined (bounded) on ``stop()``.
  Parse errors become fixed denial codes; no traceback with caller-controlled text is ever printed.

The audit keeps only ``(decision, label, upstream_status, bytes_up, bytes_down)`` for requests that
presented this launch's capability. Rejections of unauthenticated local clients are separate
listener diagnostics (fixed label -> count), so unrelated local traffic can never decide a run's
outcome. The label is a fixed word (``approved`` / ``other``), never a caller-controlled hostname.
No headers, bodies or credentials are ever recorded.
"""

import collections
import hmac
import http.client
import ipaddress
import json
import re
import socket
import socketserver
import ssl
import threading
import time
from typing import Any, Callable, Deque, Dict, List, Optional, Set, Tuple
from urllib.parse import urlsplit

HOST_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$")
TOKEN_RE = re.compile(rb"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$")
HEADER_VALUE_RE = re.compile(rb"^[\x20-\x7e\t]*$")
MAX_HEADER_BYTES = 16_384
MAX_HEADERS = 64
MAX_BODY_BYTES = 262_144
MAX_RESPONSE_BYTES = 4 * 1024 * 1024
MAX_CONNECTIONS = 4
AUDIT_MAX = 256
HEADER_DEADLINE_S = 10.0
CONNECTION_DEADLINE_S = 120.0
CONNECT_TIMEOUT_S = 10.0
DNS_TIMEOUT_S = 5.0
STOP_JOIN_S = 2.0

# Process-wide bound on name-resolution threads. A slot is held until the lookup itself returns
# (getaddrinfo cannot be cancelled), so stalled lookups can never accumulate threads across runs.
DNS_MAX_INFLIGHT = 4
_DNS_SLOTS = threading.BoundedSemaphore(DNS_MAX_INFLIGHT)

# The pinned provider format. The upstream request is rebuilt from trusted values: these are the
# only body fields a request may carry, and the only headers sent upstream are fixed here.
BODY_FIELDS = {"model", "system", "messages", "max_tokens", "stream", "thinking", "output_config"}
THINKING_TYPES = {"enabled", "disabled", "adaptive"}
ANTHROPIC_VERSION = "2023-06-01"
DUPLICATE_MARK = " duplicate"  # not a valid header token: cannot collide with a received name
ACCEPT_VALUES = {"text/event-stream", "application/json"}
# Response headers passed back to the child.
FORWARD_RESPONSE_HEADERS = {"content-type", "request-id", "x-request-id", "retry-after", "anthropic-ratelimit-requests-remaining"}


class ForwarderError(Exception):
    """A request the forwarder refuses. ``kind`` is a fixed, content-free label."""

    def __init__(self, kind: str, status: int = 403) -> None:
        super().__init__(kind)
        self.kind = kind
        self.status = status


def host_port_from_base_url(base_url: str) -> Tuple[str, int]:
    """``https://host[:port]/path`` -> ``(host, port)``; only https is accepted for the upstream."""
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


def messages_path(base_url: str) -> str:
    """DSH ``messagesApiRoot(baseURL) + '/messages'`` (``/v1`` appended unless already present)."""
    path = urlsplit(base_url).path.rstrip("/")
    if not re.match(r"^(/[A-Za-z0-9._~-]+)*$", path):
        raise ValueError("baseURL path must be plain path segments")
    root = path if path.endswith("/v1") else path + "/v1"
    return root + "/messages"


def child_base_url(base_url: str) -> str:
    """The ``http:`` origin the sandboxed child is given (same host and path, no port)."""
    host, _ = host_port_from_base_url(base_url)
    return "http://%s%s" % (host, urlsplit(base_url).path.rstrip("/"))


def address_is_public(addr: str) -> bool:
    ip = ipaddress.ip_address(addr)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return False
    # Globally routable only: excludes private, loopback, link-local, shared (100.64/10), benchmark,
    # documentation, NAT64, multicast and reserved space.
    return bool(ip.is_global) and not (ip.is_multicast or ip.is_reserved or ip.is_loopback or ip.is_link_local
                                       or getattr(ip, "is_site_local", False))


def _strict_json(raw: bytes) -> Any:
    def pairs(items: List[Tuple[str, Any]]) -> Dict[str, Any]:
        out: Dict[str, Any] = {}
        for k, v in items:
            if k in out:
                raise ValueError("duplicate key")
            out[k] = v
        return out

    def no_constants(name: str) -> Any:
        raise ValueError("non-standard constant")

    return json.loads(raw.decode("utf-8"), object_pairs_hook=pairs, parse_constant=no_constants)


class Policy:
    """What one approved run may send (all checked in the trusted process)."""

    def __init__(self, base_url: str, model: str, effort: str, rubric: str, expected_text: Optional[str] = None,
                 max_tokens: Optional[int] = None) -> None:
        self.base_url = base_url
        self.host, self.port = host_port_from_base_url(base_url)
        self.path = messages_path(base_url)
        self.model = model
        self.effort = effort
        self.rubric = rubric
        self.expected_text = expected_text
        self.max_tokens = max_tokens

    def bound(self, expected_text: str, max_tokens: int) -> "Policy":
        """The policy of ONE launch: the exact rendered observation and output-token limit."""
        return Policy(self.base_url, self.model, self.effort, self.rubric, expected_text, max_tokens)

    def check_body(self, body: Any) -> None:
        """Strict allowlist: every top-level, message and block field is known and validated."""
        if not isinstance(body, dict):
            raise ForwarderError("body_not_object")
        if "tools" in body or "tool_choice" in body or "mcp_servers" in body:
            raise ForwarderError("body_tools")
        if not set(body) <= BODY_FIELDS:
            raise ForwarderError("body_field")
        if body.get("model") != self.model:
            raise ForwarderError("body_model")
        if body.get("system") != self.rubric:
            raise ForwarderError("body_system")
        oc = body.get("output_config")
        if self.effort != "off":
            if not isinstance(oc, dict) or set(oc) != {"effort"} or oc.get("effort") != self.effort:
                raise ForwarderError("body_effort")
        elif oc is not None:
            raise ForwarderError("body_effort")
        if "stream" in body and not isinstance(body["stream"], bool):
            raise ForwarderError("body_field")
        if "thinking" in body:
            th = body["thinking"]
            if not (isinstance(th, dict) and set(th) == {"type"} and th["type"] in THINKING_TYPES):
                raise ForwarderError("body_field")
        msgs = body.get("messages")
        if not (isinstance(msgs, list) and len(msgs) == 1 and isinstance(msgs[0], dict) and msgs[0].get("role") == "user"):
            raise ForwarderError("body_turns")
        if set(msgs[0]) != {"role", "content"}:
            raise ForwarderError("body_field")
        content = msgs[0].get("content")
        blocks = [{"type": "text", "text": content}] if isinstance(content, str) else content
        if not isinstance(blocks, list) or not blocks or any(
                not isinstance(b, dict) or b.get("type") != "text" or not isinstance(b.get("text"), str)
                or set(b) != {"type", "text"} for b in blocks):
            raise ForwarderError("body_content")
        if self.expected_text is not None and (len(blocks) != 1 or blocks[0]["text"] != self.expected_text):
            raise ForwarderError("body_observation")
        mt = body.get("max_tokens")
        if not isinstance(mt, int) or isinstance(mt, bool) or mt <= 0 or (self.max_tokens is not None and mt != self.max_tokens):
            raise ForwarderError("body_max_tokens")

    def outbound_body(self, body: Dict[str, Any]) -> bytes:
        """The upstream request, rebuilt from trusted values (only the validated stream/thinking
        switches come from the caller); the caller's bytes are never forwarded."""
        content = body["messages"][0]["content"]
        text = content if isinstance(content, str) else content[0]["text"]
        out: Dict[str, Any] = {"model": self.model, "max_tokens": self.max_tokens if self.max_tokens is not None
                               else body["max_tokens"], "system": self.rubric,
                               "messages": [{"role": "user", "content": [{"type": "text", "text": text}]}]}
        if "stream" in body:
            out["stream"] = bool(body["stream"])
        if "thinking" in body:
            out["thinking"] = {"type": body["thinking"]["type"]}
        if self.effort != "off":
            out["output_config"] = {"effort": self.effort}
        return json.dumps(out, ensure_ascii=False, separators=(",", ":")).encode("utf-8")


class _Deadline:
    def __init__(self, seconds: float) -> None:
        self.at = time.monotonic() + seconds

    def left(self) -> float:
        remaining = self.at - time.monotonic()
        if remaining <= 0:
            raise ForwarderError("deadline", 504)
        return remaining


class TrustedForwarder:
    """Loopback TCP listener; one approved upstream; injected credentials; content-free audit."""

    def __init__(self, policy: Policy, api_key: Callable[[], str], capability: str, listen_port: int = 0,
                 max_connections: int = MAX_CONNECTIONS, connection_deadline_s: float = CONNECTION_DEADLINE_S,
                 authorize: Optional[Callable[[], bool]] = None,
                 # Test-only (never from broker.json): a resolve map, permission for non-public
                 # test addresses, and a CA file for a local mock TLS endpoint.
                 _resolve_override: Optional[Dict[Tuple[str, int], Tuple[str, int]]] = None,
                 _allow_private: bool = False, _cafile: Optional[str] = None) -> None:
        if not isinstance(capability, str) or len(capability) < 32:
            raise ValueError("a per-launch capability of at least 32 characters is required")
        self.policy = policy
        self._api_key = api_key
        self._capability = capability.encode("ascii")
        self._spent = False
        self._authorize = authorize
        self._threads: Set[threading.Thread] = set()
        self.listen_port = int(listen_port)
        self.connection_deadline_s = connection_deadline_s
        self._slots = threading.BoundedSemaphore(max_connections)
        self._resolve_override = dict(_resolve_override or {})
        self._allow_private = _allow_private
        self._cafile = _cafile
        # Authorized-run outcomes only (callers that presented this launch's capability).
        self._audit: Deque[Tuple[str, str, int, int, int]] = collections.deque(maxlen=AUDIT_MAX)
        # Unauthenticated listener noise (any local client): fixed labels -> counts, diagnostics only.
        self._listener: Dict[str, int] = {}
        self._lock = threading.Lock()
        self._active: Set[socket.socket] = set()
        self._server: Optional[socketserver.ThreadingTCPServer] = None
        self._stopped = False

    # -- audit ---------------------------------------------------------------------------------
    def _record(self, decision: str, label: str, status: int = 0, up: int = 0, down: int = 0) -> None:
        with self._lock:
            self._audit.append((decision, label, int(status), int(up), int(down)))

    def _noise(self, decision: str) -> None:
        with self._lock:
            self._listener[decision] = self._listener.get(decision, 0) + 1

    def audit_snapshot(self) -> List[Tuple[str, str, int, int, int]]:
        """Outcomes of authenticated requests only (the classifier's health derives from these)."""
        with self._lock:
            return list(self._audit)

    def listener_snapshot(self) -> Dict[str, int]:
        """Unauthenticated listener rejections (diagnostics; never a classifier verdict)."""
        with self._lock:
            return dict(self._listener)

    # -- lifecycle -----------------------------------------------------------------------------
    def start(self) -> Tuple[str, int]:
        fwd = self

        class Handler(socketserver.BaseRequestHandler):
            def handle(self) -> None:  # noqa: D401
                fwd._handle(self.request)

        class Server(socketserver.TCPServer):
            allow_reuse_address = True

            def process_request(self, request: Any, client_address: Any) -> None:
                # Capacity is taken BEFORE any worker thread exists: excess clients are refused
                # and closed on the accept thread at once.
                if fwd._stopped or not fwd._slots.acquire(blocking=False):
                    fwd._noise("deny_busy")
                    fwd._respond(request, 503)
                    self.shutdown_request(request)
                    return
                t = threading.Thread(target=self._work, args=(request, client_address), daemon=True)
                with fwd._lock:
                    fwd._threads.add(t)
                try:
                    t.start()
                except RuntimeError:
                    with fwd._lock:
                        fwd._threads.discard(t)
                    fwd._slots.release()
                    self.shutdown_request(request)

            def _work(self, request: Any, client_address: Any) -> None:
                try:
                    self.finish_request(request, client_address)
                except Exception:  # noqa: BLE001 - never print a traceback with caller-controlled text
                    fwd._noise("deny_internal")
                finally:
                    fwd._slots.release()
                    self.shutdown_request(request)
                    with fwd._lock:
                        fwd._threads.discard(threading.current_thread())

            def handle_error(self, request: Any, client_address: Any) -> None:
                return  # the default prints a traceback to stderr (LaunchAgent log): suppressed

        self._server = Server(("127.0.0.1", self.listen_port), Handler)
        threading.Thread(target=self._server.serve_forever, kwargs={"poll_interval": 0.1}, name="triage-forwarder",
                         daemon=True).start()
        return self._server.server_address  # type: ignore[return-value]

    @property
    def address(self) -> Tuple[str, int]:
        assert self._server is not None
        return self._server.server_address  # type: ignore[return-value]

    def stop(self) -> None:
        """Bounded: stops accepting, closes every live socket, joins workers for at most STOP_JOIN_S."""
        self._stopped = True
        if self._server is not None:
            self._server.shutdown()
            self._server.server_close()
            self._server = None
        with self._lock:
            active = list(self._active)
            self._active.clear()
            threads = list(self._threads)
        for s in active:
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                s.close()
            except OSError:
                pass
        until = time.monotonic() + STOP_JOIN_S
        for t in threads:
            t.join(max(0.0, until - time.monotonic()))

    def __enter__(self) -> "TrustedForwarder":
        self.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.stop()

    def _track(self, s: socket.socket) -> None:
        with self._lock:
            if self._stopped:
                raise ForwarderError("stopped", 503)
            self._active.add(s)

    def _untrack(self, s: socket.socket) -> None:
        with self._lock:
            self._active.discard(s)

    # -- request handling ----------------------------------------------------------------------
    def _respond(self, client: socket.socket, status: int) -> None:
        reason = {401: "Unauthorized", 403: "Forbidden", 400: "Bad Request", 502: "Bad Gateway", 503: "Service Unavailable",
                  504: "Gateway Timeout", 413: "Payload Too Large", 500: "Internal Error"}.get(status, "Error")
        try:
            client.settimeout(2.0)
            client.sendall(b"HTTP/1.1 %d %s\r\nContent-Length: 0\r\nConnection: close\r\n\r\n" % (status, reason.encode()))
        except OSError:
            pass

    def _check_capability(self, headers: Dict[str, str]) -> None:
        given = headers.get("x-api-key", "").encode("ascii", "replace")
        if not hmac.compare_digest(given, self._capability):
            raise ForwarderError("capability", 401)

    def _consume(self) -> None:
        """Single use, atomically, BEFORE the credential is injected or anything is sent."""
        with self._lock:
            if self._spent:
                raise ForwarderError("capability_spent")
            self._spent = True

    def _handle(self, client: socket.socket) -> None:
        authed = False

        def deny(decision: str, label: str, status: int) -> None:
            if authed:
                self._record(decision, label, status)
            else:
                self._noise(decision)  # not this launch's caller: never a classifier outcome

        try:
            self._track(client)
            deadline = _Deadline(self.connection_deadline_s)
            try:
                head, rest = self._read_head(client, deadline)
                line, headers = self._parse_head(head)
                self._check_capability(headers)  # unauthenticated callers never get their body read
                authed = True
                length = self._check_request(line, headers)
                body_raw = self._read_body(client, rest, length, deadline)
                try:
                    body = _strict_json(body_raw)
                except (ValueError, UnicodeDecodeError, RecursionError):
                    raise ForwarderError("body_json")
                self.policy.check_body(body)
                outbound = self.policy.outbound_body(body)
                del body_raw, body
                self._consume()
                if self._authorize is not None and not self._authorize():
                    raise ForwarderError("withdrawn")
                self._forward(client, headers, outbound, deadline)
            except ForwarderError as exc:
                deny("deny_" + exc.kind, "approved" if exc.kind.startswith(("body_", "upstream_", "deadline")) else "other",
                     exc.status)
                self._respond(client, exc.status)
            except socket.timeout:
                # A client that trickles bytes is cut at the absolute deadline with a definite answer.
                deny("deny_deadline", "other", 408)
                self._respond(client, 408)
            except OSError:
                deny("client_error", "other", 0)
            except Exception:  # noqa: BLE001 - fixed denial, never a traceback with request text
                deny("deny_internal", "other", 500)
                self._respond(client, 500)
        finally:
            self._untrack(client)

    def _read_head(self, client: socket.socket, deadline: _Deadline) -> Tuple[bytes, bytes]:
        buf = b""
        header_deadline = time.monotonic() + HEADER_DEADLINE_S
        while b"\r\n\r\n" not in buf:
            left = min(deadline.left(), header_deadline - time.monotonic())
            if left <= 0:
                raise ForwarderError("header_timeout", 408)
            client.settimeout(left)
            chunk = client.recv(4096)
            if not chunk:
                raise ForwarderError("closed", 400)
            buf += chunk
            if len(buf) > MAX_HEADER_BYTES:
                raise ForwarderError("header_too_large", 431)
        head, rest = buf.split(b"\r\n\r\n", 1)
        return head, rest

    def _parse_head(self, head: bytes) -> Tuple[List[bytes], Dict[str, str]]:
        """Syntax only (request line split, header grammar): enough to read the capability. A
        duplicated header is reported AFTER authentication (``_check_request``), unless it is the
        capability header itself."""
        lines = head.split(b"\r\n")
        if len(lines) - 1 > MAX_HEADERS:
            raise ForwarderError("header_count")
        headers: Dict[str, str] = {}
        duplicate = False
        for line in lines[1:]:
            name, sep, value = line.partition(b":")
            if not sep or not TOKEN_RE.match(name) or not HEADER_VALUE_RE.match(value):
                raise ForwarderError("header_syntax", 400)
            key = name.decode("ascii").lower()
            if key in headers:
                if key == "x-api-key":
                    raise ForwarderError("header_duplicate", 400)
                duplicate = True
                continue
            headers[key] = value.decode("ascii").strip()
        if duplicate:
            headers[DUPLICATE_MARK] = "1"
        return lines[0].split(b" "), headers

    def _check_request(self, parts: List[bytes], headers: Dict[str, str]) -> int:
        """The authenticated request's method, authority, framing and headers; returns the length."""
        if DUPLICATE_MARK in headers:
            raise ForwarderError("header_duplicate", 400)
        if len(parts) != 3 or parts[0] != b"POST" or parts[2] != b"HTTP/1.1":
            raise ForwarderError("method")
        target = parts[1].decode("ascii", "strict") if parts[1].isascii() else ""
        try:
            u = urlsplit(target)
            port = u.port  # raises ValueError on a malformed authority (caller text): fixed denial
            hostname = u.hostname or ""
        except ValueError:
            raise ForwarderError("target")
        if (u.scheme != "http" or hostname != self.policy.host or port not in (None, 80)
                or u.username or u.password or u.query or u.fragment or u.path != self.policy.path
                or target != "http://%s%s%s" % (self.policy.host, ":80" if port == 80 else "", self.policy.path)):
            raise ForwarderError("target")
        if headers.get("host") not in (self.policy.host, "%s:80" % self.policy.host):
            raise ForwarderError("host")
        if "transfer-encoding" in headers or "expect" in headers or "upgrade" in headers:
            raise ForwarderError("transfer_coding", 400)
        cl = headers.get("content-length", "")
        if not cl.isdigit() or len(cl) > 7:
            raise ForwarderError("content_length", 411)
        length = int(cl)
        if length > MAX_BODY_BYTES:
            raise ForwarderError("body_too_large", 413)
        if not headers.get("content-type", "").lower().startswith("application/json"):
            raise ForwarderError("content_type", 415)
        # Provider-format headers are pinned: a version or beta switch is never passed through.
        if headers.get("anthropic-version", ANTHROPIC_VERSION) != ANTHROPIC_VERSION or "anthropic-beta" in headers:
            raise ForwarderError("header_provider")
        if headers.get("accept", "text/event-stream") not in ACCEPT_VALUES:
            raise ForwarderError("header_provider")
        return length

    def _read_body(self, client: socket.socket, rest: bytes, length: int, deadline: _Deadline) -> bytes:
        body = rest
        if len(body) > length:
            raise ForwarderError("pipelined", 400)
        while len(body) < length:
            client.settimeout(deadline.left())
            chunk = client.recv(min(65536, length - len(body)))
            if not chunk:
                raise ForwarderError("closed", 400)
            body += chunk
        return body

    def _getaddrinfo(self, deadline: _Deadline) -> List[Any]:
        """Name resolution bounded by DNS_TIMEOUT_S and the connection deadline. getaddrinfo has no
        timeout, so it runs on a resolver thread that may be abandoned on expiry; it holds one of the
        process-wide DNS_MAX_INFLIGHT slots until the lookup really returns, so stalled lookups can
        never accumulate threads (no free slot: the request fails at once as a DNS failure)."""
        if not _DNS_SLOTS.acquire(blocking=False):
            raise ForwarderError("upstream_dns", 502)
        box: Dict[str, Any] = {}
        host, port = self.policy.host, self.policy.port

        def work() -> None:
            try:
                box["infos"] = socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)
            except Exception:  # noqa: BLE001 - OSError, UnicodeError (IDNA): never a thread traceback
                box["error"] = True
            finally:
                _DNS_SLOTS.release()
        t = threading.Thread(target=work, name="triage-forwarder-dns", daemon=True)
        try:
            t.start()
        except RuntimeError:
            _DNS_SLOTS.release()
            raise ForwarderError("upstream_dns", 502)
        t.join(min(DNS_TIMEOUT_S, deadline.left()))
        if t.is_alive() or "infos" not in box:
            raise ForwarderError("upstream_dns", 502)
        return box["infos"]

    def _resolve(self, deadline: _Deadline) -> Tuple[str, int]:
        target = self._resolve_override.get((self.policy.host, self.policy.port))
        if target is not None:
            addr, port = target
        else:
            infos = self._getaddrinfo(deadline)
            addrs = [i[4][0] for i in infos]
            if not addrs:
                raise ForwarderError("upstream_dns", 502)
            # Every resolved address must be public: one private answer fails the request.
            if not self._allow_private and not all(address_is_public(a) for a in addrs):
                raise ForwarderError("upstream_address", 502)
            addr, port = addrs[0], self.policy.port
        if not self._allow_private and not address_is_public(addr):
            raise ForwarderError("upstream_address", 502)
        return addr, port

    def _tls_context(self) -> ssl.SSLContext:
        ctx = ssl.create_default_context(cafile=self._cafile) if self._cafile else ssl.create_default_context()
        ctx.check_hostname = True
        ctx.verify_mode = ssl.CERT_REQUIRED
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        return ctx

    def _forward(self, client: socket.socket, headers: Dict[str, str], body: bytes, deadline: _Deadline) -> None:
        addr, port = self._resolve(deadline)
        try:
            raw = socket.create_connection((addr, port), timeout=min(CONNECT_TIMEOUT_S, deadline.left()))
        except OSError:
            raise ForwarderError("upstream_unreachable", 502)
        self._track(raw)
        try:
            try:
                upstream = self._tls_context().wrap_socket(raw, server_hostname=self.policy.host)
            except ssl.SSLError:
                raise ForwarderError("upstream_tls", 502)
            except OSError:
                raise ForwarderError("upstream_unreachable", 502)
            self._track(upstream)
            try:
                # FINAL authorization: DNS, TCP and TLS all happened since the first check. Nothing
                # (credential, headers or body) has been sent yet; a withdrawal or privacy switch
                # during network setup is honoured here.
                if self._authorize is not None and not self._authorize():
                    raise ForwarderError("withdrawn")
                authority = self.policy.host if self.policy.port == 443 else "%s:%d" % (self.policy.host, self.policy.port)
                out = ["POST %s HTTP/1.1" % self.policy.path, "Host: %s" % authority,
                       "Content-Length: %d" % len(body), "Connection: close", "Accept-Encoding: identity",
                       "content-type: application/json", "accept: %s" % headers.get("accept", "text/event-stream"),
                       "anthropic-version: %s" % ANTHROPIC_VERSION, "user-agent: lark-triage-broker"]
                out.append("x-api-key: %s" % self._api_key())
                upstream.settimeout(deadline.left())
                upstream.sendall(("\r\n".join(out) + "\r\n\r\n").encode("latin-1") + body)
                del out
                resp = http.client.HTTPResponse(upstream, method="POST")
                upstream.settimeout(deadline.left())
                try:
                    resp.begin()
                except (http.client.HTTPException, ValueError):
                    raise ForwarderError("upstream_protocol", 502)
                down = self._relay_response(client, upstream, resp, deadline)
                self._record("allow", "approved", resp.status, len(body), down)
            finally:
                self._untrack(upstream)
                try:
                    upstream.close()
                except OSError:
                    pass
        finally:
            self._untrack(raw)
            try:
                raw.close()
            except OSError:
                pass

    def _relay_response(self, client: socket.socket, upstream: socket.socket, resp: http.client.HTTPResponse,
                        deadline: _Deadline) -> int:
        lines = ["HTTP/1.1 %d %s" % (resp.status, re.sub(r"[^\x20-\x7e]", "", resp.reason or "")[:64])]
        for k, v in resp.getheaders():
            if k.lower() in FORWARD_RESPONSE_HEADERS and HEADER_VALUE_RE.match(v.encode("latin-1", "replace")):
                lines.append("%s: %s" % (k.lower(), v))
        lines += ["Transfer-Encoding: chunked", "Connection: close"]
        client.settimeout(deadline.left())
        client.sendall(("\r\n".join(lines) + "\r\n\r\n").encode("latin-1"))
        down = 0
        while True:
            upstream.settimeout(deadline.left())  # every read is bounded by the absolute deadline
            try:
                chunk = resp.read1(65536)
            except (http.client.HTTPException, ValueError):
                raise ForwarderError("upstream_protocol", 502)
            if not chunk:
                break
            down += len(chunk)
            if down > MAX_RESPONSE_BYTES:
                raise ForwarderError("upstream_too_large", 502)
            client.settimeout(deadline.left())
            client.sendall(b"%x\r\n%s\r\n" % (len(chunk), chunk))
        client.sendall(b"0\r\n\r\n")
        return down


__all__ = ["TrustedForwarder", "Policy", "ForwarderError", "host_port_from_base_url", "messages_path", "child_base_url",
           "address_is_public"]
