"""The production adapter, with offline stand-ins for the verified package and socket."""
import asyncio
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock

from adapter import LarkXAdapter, live_message


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.owner = "123"
        self.message = dict(
            from_id=self.owner, chat_id="23", chat_type=2, msg_id="456",
            msg_type_name="TEXT", create_time=1700000000, at_me=True,
            content="@Owner check", content_data={},
        )
        self.proto = Mock()
        self.adapter = object.__new__(LarkXAdapter)
        self.adapter.closing = False
        self.adapter.client = self.adapter.loop = self.adapter.task = None
        self.adapter.on_disconnect = Mock()
        self.adapter.proto = self.proto

    def event(self, **overrides):
        return live_message(dict(self.message, **overrides), self.owner, 1699999999000, self.proto)

    def test_real_mention_requires_a_referenced_tag_with_the_authenticated_id(self):
        self.assertFalse(self.event()["at_self"])  # at_me alone is not proof
        data = {"richText": {"elementIds": ["a"], "elements": {"dictionary": {
            "a": {"tag": 5, "property": b"encoded"}
        }}}}
        tag = self.proto.AtProperty.FromString.return_value
        tag.content, tag.userId = "@Owner", "someone-else"
        self.assertFalse(self.event(content_data=data)["at_self"])
        tag.userId = self.owner
        result = self.event(content_data=data)
        self.assertTrue(result["at_self"])
        self.assertEqual(result["sender_type"], "user")
        self.assertEqual(result["chat_type"], "group")
        self.assertFalse(self.event(content_data=data, content="unrelated")["at_self"])
        data["richText"]["elementIds"] = []
        self.assertFalse(self.event(content_data=data)["at_self"])

    def test_other_accounts_history_bots_and_non_text_never_cross_the_pipe(self):
        for change in [
            dict(is_backfill=True), dict(is_history=True), dict(create_time=1699999998),
            dict(from_id="other"), dict(sender_type="bot"), dict(sender_type="app"),
            dict(msg_type_name="CARD"), dict(chat_type=0), dict(create_time=None)
        ]:
            self.assertIsNone(self.event(**change), change)

    def test_qr_wait_tuple_and_profile_id_not_finish_diagnostic(self):
        qr = self.adapter.qr = Mock()
        qr.wait.side_effect = [(False, None), (True, {})]
        qr.finish.return_value = "sensitive diagnostic"
        auth = Mock()
        auth.user_id, auth.cookies = self.owner, {"session": "private"}
        self.adapter._auth = lambda: auth
        self.assertEqual(self.adapter.login_poll(), {"poll_state": "waiting"})
        result = self.adapter.login_poll()
        self.assertEqual(result["session"]["user_id"], self.owner)
        self.assertIsNone(self.adapter.qr)

    def test_connect_waits_for_open_and_uses_async_callback(self):
        class Client:
            def __init__(self, auth):
                self.loop = Mock()
            async def connect_websocket(self, callback):
                assert asyncio.iscoroutinefunction(callback)
                await self.heartbeat_loop(None)
            async def heartbeat_loop(self, ws):
                await asyncio.sleep(10)
        self.adapter.api = SimpleNamespace(LarkClient=Client)
        self.adapter._auth = lambda session: SimpleNamespace(user_id=self.owner)
        self.assertEqual(self.adapter.connect({"user_id": self.owner})["state"], "connected")
        self.assertLessEqual(self.adapter.since_ms, time.time_ns() // 1_000_000)
        self.adapter.disconnect()
        self.assertFalse(self.adapter.thread.is_alive())
        self.adapter.on_disconnect.assert_not_called()

    def test_exact_parent_no_thread_no_read_and_no_fallback_on_timeout(self):
        client = self.adapter.client = Mock()
        self.adapter.builders, self.adapter.ids = Mock(), Mock()
        client._gateway_post.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.adapter.send_reply("chat", "answer [AI回复]", "root", "parent")
        request = self.proto.PutMessageRequest.FromString.return_value
        self.assertEqual((request.rootId, request.parentId), ("root", "parent"))
        request.ClearField.assert_called_once_with("isReplyInThread")
        client._gateway_post.assert_called_once()
        client.mark_read.assert_not_called()
        client.send_msg.assert_not_called()
