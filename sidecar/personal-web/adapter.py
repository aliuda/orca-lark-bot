"""Adapter for the pinned public LarkAgentX Python interfaces. Imported after SHA-256 verification."""
from __future__ import annotations

import asyncio
import threading
import time
from typing import Any, Mapping, Optional

RECONNECT_DELAYS = (1, 2, 5, 10, 30)


def live_message(raw: Mapping[str, Any], owner: str, since_ms: int, proto: Any) -> Optional[dict]:
    """Only the live callback calls this. Never forward another user's content over the pipe."""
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


class LarkXAdapter:
    """Single QR-authorized account and a single WebSocket. No history pulls or read receipts."""

    def __init__(self, on_message, on_session, on_state):
        import larkx
        from larkx.proto import builders, ids, proto_pb2
        from larkx.region import get_region
        from loguru import logger

        logger.remove()
        self.api = larkx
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

    def send_reply(self, chat_id, text, root_id, parent_id):
        # Match LarkClient.send_msg for all chats, but quote the actual trigger even
        # when it is a child of an existing root. Never retry with a different mode.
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
        response = self.client._gateway_post(packet)
        message_id = self.builders.decode_put_message_response(response)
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
