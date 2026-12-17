"""The production adapter, with offline stand-ins for the verified package and socket."""
import asyncio
import threading
import time
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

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
        self.adapter.on_state = Mock()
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
                await self.heartbeat_loop(SimpleNamespace())
            async def heartbeat_loop(self, ws):
                await asyncio.sleep(10)
        self.adapter.api = SimpleNamespace(LarkClient=Client)
        self.adapter._auth = lambda session: SimpleNamespace(user_id=self.owner)
        self.assertEqual(self.adapter.connect({"user_id": self.owner})["state"], "connected")
        self.assertLessEqual(self.adapter.since_ms, time.time_ns() // 1_000_000)
        self.adapter.disconnect()
        self.assertFalse(self.adapter.thread.is_alive())
        self.adapter.on_state.assert_called_once_with("connected")

    def test_reconnect_preserves_http_client_and_resets_live_cutoff(self):
        adapter = self.adapter
        adapter.builders, adapter.ids, adapter.on_message = Mock(), Mock(), Mock()
        adapter.builders.decode_put_message_response.return_value = "posted"
        waiting, received = threading.Event(), threading.Event()
        delays = []
        resume = None

        async def backoff(seconds):
            nonlocal resume
            delays.append(seconds)
            if len(delays) == 1:
                resume = asyncio.Event()
                waiting.set()
                await resume.wait()

        class Client:
            def __init__(self, auth):
                self.loop, self._gateway_post = Mock(), Mock()
                self.is_thread_chat = Mock(return_value=False)
                self.opens = 0

            async def connect_websocket(self, callback):
                self.opens += 1
                if self.opens == 1:
                    await self.heartbeat_loop(SimpleNamespace())
                    return  # normal close
                if self.opens < 8:
                    raise TimeoutError()
                await self.heartbeat_loop(SimpleNamespace())
                await callback(dict(message, create_time=1700000001000))
                await callback(dict(message, create_time=1700000003000))
                received.set()
                await asyncio.Future()

            async def heartbeat_loop(self, ws):
                assert ws.ping_timeout == 90

        message = self.message
        adapter.api = SimpleNamespace(LarkClient=Client, AuthExpired=PermissionError)
        adapter._auth = lambda session: SimpleNamespace(user_id=self.owner)
        with patch("adapter.asyncio.sleep", backoff), patch(
            "adapter.time.time_ns", side_effect=[1700000000000000000, 1700000002000000000]
        ):
            adapter.connect({"user_id": self.owner})
            try:
                self.assertTrue(waiting.wait(2))
                client = adapter.client
                self.assertEqual(adapter.send_reply("chat", "text [AI回复]", "root", "parent"),
                                 {"message_id": "posted"})
                client._gateway_post.assert_called_once()
                adapter.loop.call_soon_threadsafe(resume.set)
                self.assertTrue(received.wait(2))
                self.assertIs(adapter.client, client)
                self.assertEqual(delays, [1, 2, 5, 10, 30, 30, 30])
                self.assertEqual(adapter.since_ms, 1700000002000)
                adapter.on_message.assert_called_once()
                self.assertEqual(adapter.on_message.call_args.args[0]["create_time_ms"], 1700000003000)
                self.assertEqual(adapter.on_state.call_args_list,
                                 [call("connected"), call("reconnecting"), call("connected")])
            finally:
                adapter.disconnect()
        self.assertFalse(adapter.thread.is_alive())

    def test_initial_socket_failure_can_be_stopped_during_backoff(self):
        class Client:
            def __init__(self, auth):
                self.loop = Mock()

            async def connect_websocket(self, callback):
                raise TimeoutError()

        self.adapter.api = SimpleNamespace(LarkClient=Client, AuthExpired=PermissionError)
        self.adapter._auth = lambda session: SimpleNamespace(user_id=self.owner)
        self.assertEqual(self.adapter.connect({"user_id": self.owner})["state"], "reconnecting")
        self.adapter.disconnect()
        self.assertFalse(self.adapter.thread.is_alive())
        self.adapter.on_state.assert_called_once_with("reconnecting")

    def test_invalid_auth_is_fatal_without_retries(self):
        class Client:
            def __init__(self, auth):
                self.loop = Mock()

            async def connect_websocket(self, callback):
                raise PermissionError()

        self.adapter.api = SimpleNamespace(LarkClient=Client, AuthExpired=PermissionError)
        self.adapter._auth = lambda session: SimpleNamespace(user_id=self.owner)
        with self.assertRaises(RuntimeError):
            self.adapter.connect({"user_id": self.owner})
        self.adapter.on_state.assert_called_once_with("disconnected")

    def check_reply(self, chat_type, root, parent, topic=False):
        event = self.event(chat_type=chat_type, msg_id=parent, root_id=root)
        self.assertEqual(event["chat_type"], "p2p" if chat_type == 1 else "group")
        client = self.adapter.client = Mock()
        client.is_thread_chat.return_value = topic
        self.adapter.builders, self.adapter.ids = Mock(), Mock()
        self.adapter.builders.decode_put_message_response.return_value = "789"
        result = self.adapter.send_reply(event["chat_id"], "answer [AI回复]",
                                         event["root_id"] or parent, event["message_id"])
        self.assertEqual(result, {"message_id": "789"})
        client.is_thread_chat.assert_called_once_with("23")
        request = self.proto.PutMessageRequest.FromString.return_value
        self.assertEqual((request.rootId, request.parentId), (root or parent, parent))
        if topic:
            request.ClearField.assert_called_once_with("isReplyInThread")
        else:
            self.assertIs(request.isReplyInThread, True)
            request.ClearField.assert_not_called()
        packet = self.adapter.builders.build_send_message_packet.return_value
        self.assertIs(packet.payload, request.SerializeToString.return_value)
        client._gateway_post.assert_called_once_with(packet)
        client.mark_read.assert_not_called()

    def test_regular_group_starts_thread(self):
        self.check_reply(2, "", "456")

    def test_regular_group_quotes_child_in_existing_thread(self):
        self.check_reply(2, "123", "456")

    def test_p2p_starts_thread(self):
        self.check_reply(1, "", "456")

    def test_topic_group_uses_native_reply_without_thread_flag(self):
        self.check_reply(2, "123", "456", topic=True)

    def test_legacy_topic_group_uses_native_reply(self):
        self.check_reply(3, "", "456", topic=True)

    def test_exact_parent_no_read_and_no_fallback_on_timeout(self):
        client = self.adapter.client = Mock()
        client.is_thread_chat.return_value = False
        self.adapter.builders, self.adapter.ids = Mock(), Mock()
        client._gateway_post.side_effect = TimeoutError()
        with self.assertRaises(TimeoutError):
            self.adapter.send_reply("chat", "answer [AI回复]", "root", "parent")
        request = self.proto.PutMessageRequest.FromString.return_value
        self.assertEqual((request.rootId, request.parentId), ("root", "parent"))
        self.assertIs(request.isReplyInThread, True)
        client._gateway_post.assert_called_once()
        client.mark_read.assert_not_called()
        client.send_msg.assert_not_called()
