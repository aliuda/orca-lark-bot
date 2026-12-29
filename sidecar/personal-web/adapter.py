"""Adapter for the pinned public LarkAgentX Python interfaces. Imported after SHA-256 verification."""
from __future__ import annotations

import asyncio
import hashlib
import threading
import time
from collections import OrderedDict
from typing import Any, Mapping, Optional

RECONNECT_DELAYS = (1, 2, 5, 10, 30)


class SendError(Exception):
    """Built only from static text, class names and numbers, never from third-party error text."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code
        self.message = message

    def as_dict(self) -> dict:
        return {"code": self.code, "message": self.message}


def _post_error(error: Exception) -> SendError:
    kind = type(error).__name__
    status = getattr(getattr(error, "response", None), "status_code", None)
    if type(status) is int:
        return SendError("HTTP_ERROR", f"HTTP {status}")
    # requests.Timeout is not a TimeoutError. Match by name, as requests is not imported here.
    if any(base.__name__ in ("Timeout", "TimeoutError") for base in type(error).__mro__):
        return SendError("HTTP_TIMEOUT", kind)
    return SendError("HTTP_FAILED", kind)


def live_message(raw: Mapping[str, Any], owner: str, since_ms: int, proto: Any) -> Optional[dict]:
    """Only the authenticated user's own live messages can trigger dispatch."""
    if not owner or raw.get("from_id") != owner or raw.get("sender_type", "user") != "user":
        return None
    # New topic groups use GROUP with a thread chatMode, older groups use TOPIC_GROUP (3).
    if raw.get("msg_type_name") not in ("TEXT", "POST") or raw.get("chat_type") not in (1, 2, 3):
        return None
    if raw.get("is_backfill") or raw.get("backfill") or raw.get("is_history"):
        return None
    created = raw.get("create_time")
    if not isinstance(created, int) or not isinstance(raw.get("content"), str):
        return None
    created_ms = created if created > 10**12 else created * 1000
    if created_ms < since_ms:
        return None

    # The summary, at_me flag, quoted messages and unreferenced elements are not proof of @self.
    rich = (raw.get("content_data") or {}).get("richText") or {}
    elements = (rich.get("elements") or {}).get("dictionary") or {}
    self_tags = []
    for key in rich.get("elementIds") or []:
        node = elements.get(key, {})
        if node.get("tag") != 5 or not node.get("property"):
            continue
        mention = proto.AtProperty.FromString(node["property"])
        if mention.userId == owner and mention.content and mention.content in raw["content"]:
            self_tags.append(mention.content)
    return {
        "message_id": raw.get("msg_id"), "chat_id": raw.get("chat_id"),
        "position": raw.get("position"), "parent_id": raw.get("parent_id"),
        "chat_type": "p2p" if raw["chat_type"] == 1 else "group",
        "sender_id": owner, "sender_type": "user", "self_user_id": owner,
        "create_time_ms": created_ms, "is_backfill": False, "text": raw["content"],
        "at_self": bool(self_tags), "self_tags": self_tags, "root_id": raw.get("root_id"),
    }


def render_qr(content: str) -> str:
    import qrcode

    code = qrcode.QRCode()
    code.add_data(content)
    matrix = code.get_matrix()
    matrix.append([False] * len(matrix[0]))
    return "\n".join(
        "".join(" ▀▄█"[int(a) + 2 * int(b)] for a, b in zip(top, bottom))
        for top, bottom in zip(matrix[::2], matrix[1::2])
    )


def _removed(raw):
    # Message.Status.DELETED = 2 in the pinned schema. Decoders may emit the enum name.
    return (raw.get("deleted") or raw.get("isDeleted") or raw.get("isRemoved")
            or raw.get("status") in (2, "2", "DELETED"))


def _summary(message):
    # The upstream media summaries include attachment keys. Only expose the media type.
    kind = message.get("msg_type_name") or "TEXT"
    text = message.get("content") if kind in ("TEXT", "POST", "CARD") else None
    if kind == "CARD" and isinstance(message.get("content_data"), dict):
        # The upstream summary can append the entire JSON card, including actions.
        card = message["content_data"]
        header = card.get("cardHeader") or {}
        title = header.get("title") or header.get("mainTitle")
        text = " ".join(s for s in ("[卡片]", title, card.get("cardDesc")) if isinstance(s, str))
    if not isinstance(text, str) or not text.strip() or "消息解析失败:" in text:
        return f"[{kind[:32]}]"
    line = " ".join("".join(c if c.isprintable() else " " for c in text).split())
    return line if len(line) <= 400 else line[:399] + "…"


class LarkXAdapter:
    """Single QR-authorized account and a single WebSocket. No read receipts."""

    def __init__(self, on_message, on_session, on_state):
        import larkx
        from larkx.proto import builders, decoders, ids, proto_pb2
        from larkx.region import get_region
        from loguru import logger

        logger.remove()
        self.api = larkx
        self.decoders = decoders
        self.names = OrderedDict()
        self.builders, self.ids, self.proto = builders, ids, proto_pb2
        self.region = get_region
        self.on_message, self.on_session = on_message, on_session
        self.on_state = on_state
        self.client = self.qr = self.thread = self.loop = self.task = None
        self.closing = False

    def _auth(self, saved=None):
        adapter = self

        class PrivateAuth(self.api.LarkAuth):
            # Never use the upstream default credential file, even for reads.
            def load(self):
                return False

            def save(self):
                if not adapter.closing and adapter.client is not None:
                    adapter.on_session(adapter._session(self))

        auth = PrivateAuth()
        if saved:
            auth.region = self.region(saved["region"])
            for field in ("cookies", "saved_at", "device_id", "app_key", "user_id", "csrf_token", "web_app_id"):
                if field in saved:
                    setattr(auth, field, saved[field])
        return auth

    @staticmethod
    def _session(auth):
        return {
            "region": auth.region.name, "cookies": auth.cookies, "saved_at": time.time(),
            "user_id": auth.user_id, "device_id": auth.device_id, "web_app_id": auth.web_app_id,
            "csrf_token": auth.csrf_token, "app_key": auth.app_key,
        }

    def login_start(self):
        self.qr = self.api.QrLogin(self.region("feishu"))
        return {"ascii_qr": render_qr(self.qr.qr_content), "poll_state": "waiting"}

    def login_poll(self):
        if self.qr is None:
            return {"poll_state": "expired"}
        finished, data = self.qr.wait(timeout=0.01, interval=0)
        if not finished:
            return {"poll_state": "waiting" if data is None else "expired"}
        auth = self._auth()
        self.qr.finish(auth)  # The return value is a diagnostic, not an account ID.
        self.qr = None
        if not auth.user_id or not auth.cookies:
            raise ValueError("missing authenticated account")
        return {"poll_state": "done", "session": self._session(auth)}

    def connect(self, session):
        ready = threading.Event()
        opened = threading.Event()
        attempt = 0
        auth = self._auth(session)
        if not auth.user_id:
            raise ValueError("missing authenticated account")
        adapter = self

        class Client(self.api.LarkClient):
            # The pinned client starts its heartbeat only inside the open WebSocket context.
            async def heartbeat_loop(self, ws, *args, **kwargs):
                nonlocal attempt
                # websockets 15 reads this on each ping. Allow three application heartbeat
                # intervals for a late pong, but still detect a half-open connection.
                ws.ping_timeout = 90
                adapter.since_ms = time.time_ns() // 1_000_000
                opened.set()
                attempt = 0
                adapter.on_state("connected")
                ready.set()
                await super().heartbeat_loop(ws, *args, **kwargs)

        self.client = Client(auth)
        if not auth.user_id or auth.user_id != session["user_id"]:
            raise ValueError("account changed")

        async def receive(raw):
            if opened.is_set() and not self.closing:
                message = live_message(raw, auth.user_id, self.since_ms, self.proto)
                if message:
                    self.on_message(message)

        async def listen():
            nonlocal attempt
            self.loop = asyncio.get_running_loop()
            self.task = asyncio.current_task()
            while not self.closing:
                try:
                    await self.client.connect_websocket(receive)
                except Exception as error:
                    if isinstance(error, self.api.AuthExpired) or getattr(
                        getattr(error, "response", None), "status_code", None
                    ) in (401, 403):
                        if not self.closing:
                            self.on_state("disconnected")
                        return
                finally:
                    opened.clear()
                if self.closing:
                    return
                # A clean server close is just as recoverable as a socket exception.
                if attempt == 0:
                    self.on_state("reconnecting")
                    ready.set()
                await asyncio.sleep(RECONNECT_DELAYS[attempt])
                attempt = min(attempt + 1, len(RECONNECT_DELAYS) - 1)

        def run():
            try:
                asyncio.run(listen())
            except asyncio.CancelledError:
                pass
            finally:
                self.closing = True
                ready.set()

        self.thread = threading.Thread(target=run, daemon=True)
        self.thread.start()
        if not ready.wait(30) or self.closing:
            self.disconnect()
            raise RuntimeError("connection failed")
        return {"state": "connected" if opened.is_set() else "reconnecting"}

    def _decode_history_row(self, raw, position):
        kind = self.decoders.enum_to_int(raw.get("type", 0))
        summary, data = self.decoders.decode_message_content(kind, raw.get("content", b""))
        return dict(chat_id=raw.get("chatId") or raw.get("channelId"), msg_id=raw["id"],
                    position=position, from_id=raw.get("fromId"), create_time=raw.get("createTime"),
                    content=summary, content_data=data, msg_type_name=self.decoders.MSG_TYPE_NAMES.get(kind, "UNKNOWN"))

    def _quoted(self, chat_id, parent_id, before):
        # Only the host's live trigger supplies this ID. Check both chat and position
        # before decoding a parent outside the recent window.
        response = self.client.api("messages.PullMessagesByIdsRequest", {"messageIds": [parent_id]})
        raw = (response.get("messages") or {}).get(parent_id)
        if not raw or (raw.get("chatId") or raw.get("channelId")) != chat_id or raw.get("id") != parent_id:
            return None
        if _removed(raw) or not 0 < raw.get("position", 0) < before:
            return None
        return self._decode_history_row(raw, raw["position"])

    def chat_history(self, chat_id, before_position=None, limit=40, max_position=None,
                     *, light=False, parent_id=None, sleep=time.sleep, clock=time.monotonic):
        deadline = clock() + (2 if light else 20)
        if not self.client or self.closing:
            raise RuntimeError("disconnected")
        before = before_position or max_position
        if before is None:
            before = int(self.client.get_chat_info(chat_id)["lastMessagePosition"]) + 1
        if max_position is not None:
            before = min(before, max_position)
        # Advance by scanned positions, even across an entirely deleted batch.
        low = max(1, before - min(200, max(1, limit)))
        high = before
        rows = {}
        foreign = False
        while high > low:
            if high != before:
                sleep(0.2)
            if clock() >= deadline or self.closing:
                raise TimeoutError()
            start = max(low, high - 50)
            # pull_history substitutes the requested ID for missing evidence. Inspect the raw
            # position map before decoding any content or resolving sender names.
            response = self.client.api("messages.PullMessagesByPositionsRequest",
                                       {"chatId": chat_id, "positions": list(range(start, high))})
            for key, raw in (response.get("messages") or {}).items():
                source = raw.get("chatId") or raw.get("channelId")
                if not source:
                    continue
                if source != chat_id or (raw.get("channelId") and raw["channelId"] != chat_id):
                    foreign = True
                    continue
                pos = raw.get("position")
                if pos is None and str(key).isdecimal():
                    pos = int(key)
                if (type(pos) is int and start <= pos < high and raw.get("id")
                        and not _removed(raw)):
                    rows[pos] = self._decode_history_row(raw, pos)
            high = start

        quoted = None
        if light and parent_id and clock() < deadline and not any(
            row["msg_id"] == parent_id for row in rows.values()
        ):
            try:
                quoted = self._quoted(chat_id, parent_id, before)
            except Exception:
                pass  # Keep the recent window if a quote is inaccessible.

        # Light context uses cached names or stable labels to avoid delaying dispatch.
        remaining = 0 if light else 25
        failed = set()

        def project(row):
            nonlocal remaining
            sender = str(row.get("from_id") or "")
            key = (chat_id, sender)
            name = self.names.get(key)
            if name:
                self.names.move_to_end(key)
            elif sender and sender not in failed and remaining and clock() < deadline and not self.closing:
                remaining -= 1
                try:
                    name = self.client.get_user_name(sender, chat_id)
                except Exception:
                    name = None
                if isinstance(name, str) and name.strip() and name.strip() != sender:
                    name = self.names[key] = " ".join(name.split())[:48]
                    if len(self.names) > 500:
                        self.names.popitem(last=False)
                else:
                    failed.add(sender)
                    name = None
            return {
                "chat_id": row["chat_id"],
                "position": row["position"], "msg_id": str(row["msg_id"])[:128],
                "sender": name or "User " + hashlib.sha256(sender.encode()).hexdigest()[:8],
                "create_time": row.get("create_time"), "content": _summary(row),
            }

        result = {"messages": [project(rows[p]) for p in sorted(rows)],
                  "next_before_position": low if low > 1 else None,
                  "has_more": low > 1, "scanned_positions": before - low}
        if foreign:
            result["foreign_chat"] = True
        if quoted:
            result["quoted"] = project(quoted)
        if clock() >= deadline or self.closing:
            raise TimeoutError()
        return result

    def send_reply(self, chat_id, text, root_id, parent_id):
        # Match LarkClient.send_msg for all chats, but quote the actual trigger even
        # when it is a child of an existing root. Never retry with a different mode.
        try:
            topic_group = self.client.is_thread_chat(chat_id)
            packet = self.builders.build_send_message_packet(text, chat_id, self.ids.generate_long_request_id())
            request = self.proto.PutMessageRequest.FromString(packet.payload)
            request.rootId = root_id
            request.parentId = parent_id
            if topic_group:
                request.ClearField("isReplyInThread")
            else:
                request.isReplyInThread = True
            packet.payload = request.SerializeToString()
        except Exception as error:
            raise SendError("PRE_SEND_FAILED", type(error).__name__) from None
        # From here on the message may have been delivered, whatever the error says.
        try:
            response = self.client._gateway_post(packet)
        except Exception as error:
            raise _post_error(error) from None
        try:
            # PutMessageResponse has no error field: the envelope status is the only gateway code.
            # Check it before the payload, which an error may leave undecodable or misleading.
            envelope = self.proto.Packet.FromString(response)
            detail = f"gateway status {envelope.status}, payload {len(envelope.payload)} bytes"
            if envelope.status:
                raise SendError("GATEWAY_REJECTED", detail)
            message_id = self.builders.decode_put_message_response(response)
            if not message_id or message_id.startswith("-"):
                raise SendError("EMPTY_MESSAGE_ID", detail)
        except SendError:
            raise
        except Exception as error:
            raise SendError("DECODE_FAILED", type(error).__name__) from None
        return {"message_id": message_id}

    def disconnect(self):
        self.closing = True
        if self.loop and self.loop.is_running() and self.task:
            self.loop.call_soon_threadsafe(self.task.cancel)
        if self.thread:
            self.thread.join(timeout=0.4)
        if self.client and self.client.loop.is_running():
            self.client.loop.call_soon_threadsafe(self.client.loop.stop)
        self.qr = self.client = None
