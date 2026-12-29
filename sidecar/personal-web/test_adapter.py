"""The production adapter, with offline stand-ins for the verified package and socket."""
import asyncio
import threading
import time
import unittest
from collections import OrderedDict
from types import SimpleNamespace
from unittest.mock import Mock, call, patch

from adapter import LarkXAdapter, SendError, live_message


class AdapterTests(unittest.TestCase):
    def setUp(self):
        self.owner = "123"
        self.message = dict(
            from_id=self.owner, chat_id="23", chat_type=2, msg_id="456",
            msg_type_name="TEXT", create_time=1700000000, at_me=True,
            content="@Owner check", content_data={},
        )
        self.proto = Mock()
        self.proto.Packet.FromString.return_value = SimpleNamespace(status=0, payload=b"")
        self.adapter = object.__new__(LarkXAdapter)
        self.adapter.closing = False
        self.adapter.client = self.adapter.loop = self.adapter.task = None
        self.adapter.on_state = Mock()
        self.adapter.proto = self.proto
        self.adapter.names = OrderedDict()

    def event(self, **overrides):
        return live_message(dict(self.message, **overrides), self.owner, 1699999999000, self.proto)

    def history_client(self):
        client = self.adapter.client = Mock()
        self.adapter.decoders = Mock()
        self.adapter.decoders.MSG_TYPE_NAMES = {1: "IMAGE", 2: "CARD", 4: "TEXT"}
        self.adapter.decoders.enum_to_int.side_effect = int
        self.adapter.decoders.decode_message_content.side_effect = lambda kind, content: (content.decode(), {})
        client.api.side_effect = lambda method, params: {"messages": {
            str(p): dict(chatId="23", id=str(p), type=4, position=p, fromId=self.owner, content=b"x" * 401)
            for p in reversed(params["positions"])
        }}
        self.addCleanup(client.pull_history.assert_not_called)
        client.get_user_name.return_value = "Ada"
        self.addCleanup(client.mark_read.assert_not_called)
        return client

    def test_history_batches_cursor_truncation_and_cache(self):
        client = self.history_client()
        sleep = Mock()
        page = self.adapter.chat_history("23", max_position=115, limit=101, sleep=sleep)
        self.assertEqual(client.api.call_args_list, [
            call("messages.PullMessagesByPositionsRequest", {"chatId": "23", "positions": list(positions)})
            for positions in (range(65, 115), range(15, 65), [14])
        ])
        self.assertEqual(sleep.call_args_list, [call(0.2), call(0.2)])
        self.assertEqual([m["position"] for m in page["messages"]], list(range(14, 115)))
        self.assertTrue(all(m["content"] == "x" * 399 + "…" for m in page["messages"]))
        self.assertTrue(page["has_more"])
        self.assertEqual(page["scanned_positions"], 101)
        self.assertEqual(page["next_before_position"], 14)
        last = self.adapter.chat_history("23", before_position=14, max_position=115)
        self.assertFalse(last["has_more"])
        self.assertIsNone(last["next_before_position"])
        self.assertEqual(last["scanned_positions"], 13)
        self.assertEqual(last["messages"][0]["sender"], "Ada")
        client.get_user_name.assert_called_once_with(self.owner, "23")
        self.assertTrue(all(m["chat_id"] == "23" and "chat_name" not in m for m in page["messages"]))
        client.get_chat_info.assert_not_called()

    def test_raw_chat_evidence_is_required_before_decoding(self):
        client = self.history_client()
        client.api.side_effect = None
        client.api.return_value = {"messages": {
            "1": dict(id="missing", position=1, type=4, content=b"missing"),
            "2": dict(id="foreign", position=2, channelId="other", type=4, content=b"foreign"),
            "3": dict(id="conflict", position=3, chatId="23", channelId="other", type=4, content=b"foreign"),
            "4": dict(id="valid", channelId="23", type=4, content=b"same chat"),
        }}
        page = self.adapter.chat_history("23", max_position=5)
        self.assertEqual([(m["chat_id"], m["position"], m["content"]) for m in page["messages"]],
                         [("23", 4, "same chat")])
        self.assertTrue(page["foreign_chat"])
        self.adapter.decoders.decode_message_content.assert_called_once_with(4, b"same chat")

    def test_removed_messages_and_quotes_are_never_decoded(self):
        client = self.history_client()
        def row(p, **flags):
            return dict(chatId="23", id=str(p), type=4, position=p, content=b"visible", **flags)
        client.api.side_effect = [
            {"messages": {"2": row(2, status=2), "3": row(3, isRemoved=True),
                          "4": row(4, status="DELETED"), "5": row(5, status=3)}},
            {"messages": {"1": row(1, isRemoved=True)}},
        ]
        page = self.adapter.chat_history("23", max_position=6, limit=4, light=True, parent_id="1")
        self.assertEqual([m["position"] for m in page["messages"]], [5])
        self.assertNotIn("quoted", page)
        self.adapter.decoders.decode_message_content.assert_called_once_with(4, b"visible")

    def test_history_holes_empty_page_and_fallback(self):
        client = self.history_client()
        client.get_chat_info.return_value = {"lastMessagePosition": 207}
        client.api.side_effect = None
        client.api.return_value = {"messages": {}}
        page = self.adapter.chat_history("23", limit=500, sleep=Mock())
        self.assertEqual(page, dict(messages=[], scanned_positions=200, next_before_position=8, has_more=True))
        client.get_chat_info.assert_called_once_with("23")
        client.api.return_value = {"messages": {
            "2": dict(chatId="23", id="m2", position=2, deleted=True),
            "8": dict(chatId="23", id="m8", position=8),
            "5": dict(chatId="23", id="m5", position=5, type=1),
            "6": dict(chatId="23", id="m6", position=6, type=2),
        }}
        self.adapter.decoders.decode_message_content.side_effect = [
            ("private image key", {}),
            ("Title\nbody {private}", {"cardHeader": {"title": "Title"}, "cardDesc": "body", "jsonCard": "{private}"})
        ]
        page = self.adapter.chat_history("23", before_position=99, max_position=8)
        self.assertEqual([m["content"] for m in page["messages"]], ["[IMAGE]", "[卡片] Title body"])
        self.assertFalse(page["has_more"])
        self.assertEqual(self.adapter.chat_history("23", before_position=1)["scanned_positions"], 0)

    def test_history_lookup_cap_lru_and_anonymous_label(self):
        client = self.history_client()
        self.adapter.names.update((("23", str(i)), "Cached") for i in range(500))
        client.api.side_effect = lambda method, params: {"messages": {
            p: dict(chatId="23", id=str(p), position=p, type=4, fromId=str(p)) for p in params["positions"]
        }}
        client.get_user_name.side_effect = [ValueError("private")] + ["Name"] * 24
        page = self.adapter.chat_history("23", before_position=526, limit=27)
        self.assertEqual(len(self.adapter.names), 500)
        self.assertNotIn(("23", "0"), self.adapter.names)
        self.assertEqual(client.get_user_name.call_count, 25)
        self.assertEqual(page["messages"][0]["sender"], "Cached")
        for i in (1, -1):
            self.assertRegex(page["messages"][i]["sender"], r"^User [0-9a-f]{8}$")
            self.assertNotIn("from_id", page["messages"][i])

    def test_live_anchor_and_older_quote_must_match_chat_and_precede_trigger(self):
        client = self.history_client()
        event = self.event(position=42, parent_id="m1")
        self.assertEqual((event["position"], event["parent_id"]), (42, "m1"))
        raw = dict(chatId="23", id="m1", position=2, type=4, content=b"wire")
        positions = client.api.side_effect

        def api(method, params):
            if method == "messages.PullMessagesByIdsRequest":
                if raw is None:
                    raise TimeoutError()
                return {"messages": {"m1": raw}}
            return positions(method, params)

        client.api.side_effect = api
        raw["content"] = b"earlier quote"
        def read():
            return self.adapter.chat_history("23", max_position=42, limit=15, light=True, parent_id="m1")
        self.assertEqual(read()["quoted"]["content"], "earlier quote")
        client.api.assert_called_with("messages.PullMessagesByIdsRequest", {"messageIds": ["m1"]})
        raw["chatId"] = "other"
        self.assertNotIn("quoted", read())
        raw.update(chatId="23", position=42)
        self.assertNotIn("quoted", read())
        raw = None
        self.assertEqual(len(read()["messages"]), 15)
        client.get_user_name.assert_not_called()

    def test_history_deadline_stops_before_next_pull_and_errors_are_isolated(self):
        client = self.history_client()
        with self.assertRaises(TimeoutError):
            self.adapter.chat_history("23", before_position=200, limit=100, sleep=Mock(),
                                      clock=Mock(side_effect=[0, 0, 21]))
        self.assertEqual(client.api.call_count, 1)
        client.api.side_effect = RuntimeError("private")
        with self.assertRaises(RuntimeError):
            self.adapter.chat_history("23", before_position=10)
        self.assertFalse(self.adapter.closing)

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
        with self.assertRaises(SendError) as caught:
            self.adapter.send_reply("chat", "answer [AI回复]", "root", "parent")
        self.assertEqual(caught.exception.code, "HTTP_TIMEOUT")
        request = self.proto.PutMessageRequest.FromString.return_value
        self.assertEqual((request.rootId, request.parentId), ("root", "parent"))
        self.assertIs(request.isReplyInThread, True)
        client._gateway_post.assert_called_once()
        client.mark_read.assert_not_called()
        client.send_msg.assert_not_called()

    def failed_send(self, **setup):
        client = self.adapter.client = Mock()
        client.is_thread_chat.return_value = False
        self.adapter.builders, self.adapter.ids = Mock(), Mock()
        client.is_thread_chat.side_effect = setup.get("lookup")
        client._gateway_post.side_effect = setup.get("post")
        decode = self.adapter.builders.decode_put_message_response
        decode.side_effect, decode.return_value = setup.get("decode"), setup.get("message_id", "")
        self.proto.Packet.FromString.return_value = SimpleNamespace(
            status=setup.get("status", 0), payload=b"private body")
        with self.assertRaises(SendError) as caught:
            self.adapter.send_reply("chat", "private body [AI回复]", "root", "parent")
        error = caught.exception
        self.assertNotRegex(str(error.as_dict()), "private|cookie")
        self.assertIsNone(error.__cause__)
        return error, client._gateway_post

    def test_failures_before_the_post_never_dispatch(self):
        error, post = self.failed_send(lookup=ValueError("private cookie"))
        self.assertEqual(error.as_dict(), {"code": "PRE_SEND_FAILED", "message": "ValueError"})
        post.assert_not_called()

    def test_failures_from_the_post_on_are_distinct_and_never_pre_send(self):
        # Same shape as requests: Timeout is an IOError, and an error response is falsy.
        class Timeout(IOError):
            pass

        class ReadTimeout(Timeout):
            pass

        class Response:
            status_code = 502

            def __bool__(self):
                return False

        class HTTPError(IOError):
            response = Response()

        for setup, code, message in [
            (dict(post=ReadTimeout("private cookie")), "HTTP_TIMEOUT", "ReadTimeout"),
            (dict(post=ConnectionResetError("private")), "HTTP_FAILED", "ConnectionResetError"),
            (dict(post=HTTPError("private cookie")), "HTTP_ERROR", "HTTP 502"),
            (dict(decode=ValueError("private")), "DECODE_FAILED", "ValueError"),
            (dict(), "EMPTY_MESSAGE_ID", "gateway status 0, payload 12 bytes"),
            (dict(message_id="-1"), "EMPTY_MESSAGE_ID", "gateway status 0, payload 12 bytes"),
            (dict(status=403), "GATEWAY_REJECTED", "gateway status 403, payload 12 bytes"),
            (dict(status=403, message_id="789"), "GATEWAY_REJECTED", "gateway status 403, payload 12 bytes"),
            (dict(status=403, decode=ValueError("private")), "GATEWAY_REJECTED", "gateway status 403, payload 12 bytes"),
        ]:
            with self.subTest(code=code, setup=setup):
                error, post = self.failed_send(**setup)
                self.assertEqual(error.as_dict(), {"code": code, "message": message})
                post.assert_called_once()
