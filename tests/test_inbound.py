"""Offline listener regressions. Only synthetic messages and fake services."""
import sys
import sqlite3
from pathlib import Path
from types import SimpleNamespace
from unittest import TestCase, mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
import wechat_bridge as bridge
from inbound import (FileHelperEchoes, RecentMessages, card_text, clean_text, lookup_owners,
                     mentioned, message_type, precedes, sticker_source, trusted_sticker_url)


def row(i, text="hi", **fields):
    return dict(dict(username="test@chatroom", sender_username="alice", shard="a",
                     local_id=i, sort_seq=100 + i, create_time=100,
                     content=text, type="文本"), **fields)


class InboundTest(TestCase):
    def test_owner_names_resolve_both_columns_and_ignore_group_names(self):
        db = mock.Mock(wxid="wxid_self")
        db.get_self_info.return_value = {"nick_name": "本人"}
        conn = sqlite3.connect(":memory:")
        conn.row_factory = sqlite3.Row
        conn.execute("CREATE TABLE contact(username TEXT, nick_name TEXT, remark TEXT)")
        conn.executemany("INSERT INTO contact VALUES (?, ?, ?)", [
            ("wxid_a", "阿月🌙", "朋友 A"), ("wxid_b", "同名", "小明"),
            ("wxid_c", "小明", "同名"), ("123@chatroom", "阿月🌙", "测试群"),
            ("old_user", "O'Neil", None), ("wxid_d", "小杨", "小杨"),
        ])
        db._contact_conn.return_value = conn
        names = ["阿月🌙", "朋友 A", "同名", "小明", "测试群", "小杨", "O'Neil", "old_user", "本人", "阿月"]
        results = {r["name"]: r for r in lookup_owners(db, names)}
        for name, expected in [("阿月🌙", "wxid_a"), ("朋友 A", "wxid_a"), ("小杨", "wxid_d"),
                               ("O'Neil", "old_user"), ("old_user", "old_user"), ("本人", "wxid_self")]:
            self.assertEqual(results[name]["id"], expected)
        for name in ("同名", "小明"):
            self.assertEqual(results[name], {"name": name, "status": "ambiguous"})
        for name in ("测试群", "阿月"):
            self.assertEqual(results[name]["status"], "missing")
        with self.assertRaises(sqlite3.ProgrammingError):
            conn.execute("SELECT 1")

    def test_unavailable_contacts_never_grant_by_sender_name(self):
        db = mock.Mock()
        db._contact_conn.return_value = None
        self.assertEqual(lookup_owners(db, ["小明"]), [{"name": "小明", "status": "unavailable"}])

    def test_preserve_standalone_mention_email_code_and_long_messages(self):
        body = "@小钟\u2005\nalice@example.org\n  print('wxid_a')\n" + "文字" * 5000
        self.assertEqual(clean_text("alice:\r\n" + body, "alice"), body)
        self.assertEqual(clean_text("谁说的：@小钟"), "谁说的：@小钟")

    def test_only_complete_mentions_or_legacy_wake_words(self):
        names = ["小钟", "wxid_me", "Alice + Bob", "小.猫"]
        for text in ("@小钟", "有人＠小钟\u2005吗", "@wxid_me：嗯", "@Alice + Bob 你好", "@小.猫!"):
            self.assertTrue(mentioned(text, names, []), text)
        for text in ("小钟", "@小钟表", "@小", "abc@小钟", "@小a猫", "test@wxid_me.com"):
            self.assertFalse(mentioned(text, names, []), text)
        self.assertTrue(mentioned("叫我鲸鱼", names, ["鲸鱼"]))
        self.assertTrue(mentioned("@鲸鱼\u2005你好", names, ["鲸鱼"]))
        self.assertFalse(mentioned("@鲸鱼同学\u2005你好", names, ["鲸鱼"]))

    def test_card_type_and_quoted_wake_words(self):
        self.assertEqual(message_type({"type": (57 << 32) | 49}), "文件/链接/卡片")
        xml = ("<msg><appmsg><title><![CDATA[a < b]]></title>"
               "<refermsg><content>@小钟 &amp; 朋友</content></refermsg></appmsg></msg>")
        self.assertEqual(card_text(xml), ("（引用：@小钟 & 朋友）a < b", "a < b"))
        self.assertEqual(card_text("<appmsg><title>鲸鱼</title></appmsg>"), ("鲸鱼", ""))

    def test_forwarded_records_and_limits(self):
        item = ("<dataitem datatype='1'><sourcename>甲</sourcename>"
                "<datadesc>@小钟\n收到 &amp; 阅读</datadesc></dataitem>")
        record = ("<recordinfo><datalist count='53'><data_item datatype='2'/>"
                  + item * 52 + "</datalist></recordinfo>")
        for payload in (record, "<recorditem><![CDATA[" + record + "]]></recorditem>"):
            body, wake = card_text("<appmsg>" + payload + "</appmsg>")
            self.assertEqual(wake, "")
            self.assertIn("共 53 条", body)
            self.assertIn("[图片]", body)
            self.assertIn("仅展示前 50 条", body)
            self.assertEqual(body.count("甲：@小钟 收到 & 阅读"), 49)

    def test_malformed_or_oversized_xml_is_discarded(self):
        for xml in ("<msg>", "<msg>" + "x" * 1_048_576 + "</msg>",
                    '<!DOCTYPE msg [<!ENTITY a "test">]><msg><title>&a;</title></msg>'):
            self.assertEqual(card_text(xml), ("", ""))

    def test_sticker_cache_key_and_redirect_hosts(self):
        raw = ('<emoji md5="../not-a-hash" cdnurl="http://localhost/x" '
               'thumburl = "https://emoji.qpic.cn/x?a=1&amp;b=2"/>')
        url, key = sticker_source(raw)
        self.assertEqual(url, "https://emoji.qpic.cn/x?a=1&b=2")
        self.assertRegex(key, r"^[a-f0-9]{64}$")
        self.assertTrue(trusted_sticker_url("https://wx.qq.com/ok"))
        for url in ("https://emoji.qpic.cn.localhost/", "http://127.0.0.1/",
                    "http://localhost@wx.qq.com/", "file:///test", "http://["):
            self.assertFalse(trusted_sticker_url(url))
            self.assertIsNone(sticker_source(f'<emoji cdnurl="{url}"/>'))

    def test_same_second_same_body_and_different_shards(self):
        seen = RecentMessages(limit=3)
        for msg in (row(1), row(2), row(1, shard="b"), row(1, username="another")):
            self.assertFalse(seen.duplicate(msg))
        self.assertTrue(seen.duplicate(row(2)))
        self.assertFalse(seen.duplicate(row(1)))

    def test_no_ids_full_text_disambiguates_common_prefix(self):
        seen = RecentMessages()
        for suffix in ("甲", "乙"):
            msg = row(1, "a" * 100 + suffix, local_id=None, sort_seq=None)
            self.assertFalse(seen.duplicate(msg))
            self.assertTrue(seen.duplicate(msg))

    def test_context_excludes_newer_messages_and_current_row(self):
        self.assertTrue(precedes(row(1), row(2)))
        self.assertFalse(precedes(row(2), row(2)))
        self.assertFalse(precedes(row(3), row(2)))
        self.assertFalse(precedes(row(1, sort_seq=None, shard="b"), row(2)))

    @mock.patch("inbound.time.time", return_value=100.1)
    def test_filehelper_consumes_one_echo_only(self, clock):
        echoes = FileHelperEchoes()
        echoes.remember("文本", "好的\r\n收到")
        self.assertFalse(echoes.consume("文本", "我的下一条", 101))
        self.assertFalse(echoes.consume("文本", "好的\n收到", 90))
        self.assertTrue(echoes.consume("文本", "好的\n收到", 101))
        self.assertFalse(echoes.consume("文本", "好的\n收到", 102))
        echoes.remember("图片", "test.png")
        self.assertFalse(echoes.consume("文本", "看图", 102))
        self.assertTrue(echoes.consume("图片", "", 102))
        self.assertFalse(echoes.consume("图片", "", 103))
        echoes.remember("图片", "test2.png")
        self.assertFalse(echoes.consume("图片", "", 125))
        echoes.remember("文本", "重复")
        clock.return_value = 230
        self.assertFalse(echoes.consume("文本", "重复", 230))


class ListenerTest(TestCase):
    def test_unsupported_picture_uses_cached_thumbnail_without_opening_chat(self):
        from tempfile import TemporaryDirectory
        from pathlib import Path
        with TemporaryDirectory() as folder:
            original = Path(folder) / "original.wxgf"
            thumbnail = Path(folder) / "thumb.dat"
            original.write_bytes(b"wxgf")
            thumbnail.write_bytes(b"\xff\xd8\xfftest")
            api = mock.Mock()
            api.download_image.side_effect = [original, thumbnail]
            self.assertEqual(bridge.readable_image(api, "test", 5, folder, "a"), thumbnail)
            self.assertEqual([call.kwargs["tier"] for call in api.download_image.call_args_list],
                             ["best", "thumb"])
            api.download_image_original.assert_not_called()

    def test_listener_routes_only_valid_messages_and_hides_content_in_logs(self):
        db = mock.Mock(wxid="me")
        db.get_self_info.return_value = {"nick_name": "小钟"}
        db.group_id_to_name.return_value = "群名"
        db.get_nickname.side_effect = lambda sender: "昵称-" + sender
        db.get_messages.return_value = [
            row(4, "future"), row(3, "@小钟"), row(2, "blocked", sender_username="bad"),
            row(1, "past")]
        listener = mock.Mock()
        modules = {
            "wechatauto": SimpleNamespace(WeChatDB=lambda: db),
            "wechatauto.db": SimpleNamespace(Listener=lambda *a, **kw: listener),
        }
        config = dict(bridge.CFG, 屏蔽=["bad"], 主人=["master"], 主人待查=["小林"],
                      日记=False, 点名别名=["闹钟"], 活跃群=[])
        api = mock.Mock(side_effect=lambda path, *args: (
            {"ok": True, "主人": ["master", "wxid_lin"]} if path.endswith("/bridge/owners")
            else {"ok": True, "配置": config, "版本": "1.4.3"}))
        with (mock.patch.dict(sys.modules, modules),
              mock.patch.multiple(bridge, ALIASES=[], UIA_COMPAT=False, CFG={}, CFG_TS=0,
                                  ARGS=None, HOST_VERSION=(1, 2, 0), http_json=api),
              mock.patch.object(bridge, "parse_args", return_value=SimpleNamespace(test_image="")),
              mock.patch.object(bridge, "log") as log, mock.patch("glob.glob", return_value=[]),
              mock.patch("threading.Thread"), mock.patch("time.time", return_value=100),
              mock.patch("time.sleep", side_effect=KeyboardInterrupt)):
            self.assertEqual(bridge.main(), 0)
            self.assertEqual(bridge.CFG["点名别名"], ["闹钟"])
            callback = listener.add_all.call_args.args[0]
            api.reset_mock()
            for msg in (row(2, "@小钟", sender_username="bad"), row(3, "@小钟"), row(3, "@小钟"),
                        row(4, "@小钟表"), row(5, "@闹钟 你好"), row(6, "@小钟", sender_username="me"),
                        row(7, "alice@example.org", username="alice"),
                        row(8, "免点名", sender_username="master"),
                        row(9, "昵称绑定也免点名", sender_username="wxid_lin")):
                callback(msg, listener)
            payloads = [call.args[1] for call in api.call_args_list]
            self.assertEqual([p["atMe"] for p in payloads], [True, True, False, False, False])
            self.assertEqual(payloads[4]["senderId"], "wxid_lin")
            self.assertIn("past", payloads[0]["text"])
            self.assertNotIn("blocked", payloads[0]["text"])
            self.assertNotIn("future", payloads[0]["text"])
            self.assertEqual(payloads[0]["text"].count("@小钟"), 1)
            self.assertEqual(payloads[2]["text"], "alice@example.org")
            self.assertEqual(payloads[3]["senderId"], "master")
            self.assertNotIn("alice@example.org", str(log.mock_calls))
