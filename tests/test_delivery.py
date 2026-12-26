"""Regression tests for the outbound protocol. No WeChat, HTTP, or real input."""
from pathlib import Path
from unittest import TestCase, mock
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
from delivery import Busy, Stop, Target, deliver, matches, resolve, split_text
from wechat_desktop import WeChatDesktop, find_row, same_title
from windows_input import Session, Clipboard, key_events


def row(num, content="好", who="self", kind="文本", shard="a"):
    return dict(shard=shard, local_id=num, type=kind, content=content,
                create_time=123, sender_username=who)


class DeliveryTest(TestCase):
    def setUp(self):
        self.target = Target("甲", "wxid_a")
        self.rows = [row(1)]
        self.db = mock.Mock()
        self.db.get_messages.side_effect = lambda username, limit: list(self.rows)
        self.submit = mock.Mock()
        self.desktop = mock.MagicMock()
        self.desktop.prepare.return_value = self.submit
        self.progress = mock.Mock()

    def send(self, parts=(("文本", "好"),), permitted=lambda: True):
        with (mock.patch("delivery.time.sleep"), mock.patch("delivery.time.time", return_value=123),
              mock.patch("delivery.time.monotonic", side_effect=range(0, 200, 2))):
            return deliver(self.db, "self", self.target, parts, self.desktop,
                           permitted, lambda *_: None, self.progress)

    def test_repeated_reply_same_second_new_row(self):
        self.submit.side_effect = lambda: self.rows.append(row(2))
        self.assertTrue(self.send()["ok"])
        self.submit.assert_called_once()
        self.db.get_messages.assert_called_with("wxid_a", limit=32)

    def test_wrong_author_and_substrings_do_not_confirm(self):
        self.submit.side_effect = lambda: self.rows.extend([row(2, "好的"), row(3, who="someone"), row(4, who="")])
        result = self.send()
        self.assertTrue(result["uncertain"])
        self.assertFalse(result["defer"])
        self.submit.assert_called_once()

    def test_incoming_rose_is_neither_a_skip_nor_a_receipt(self):
        self.rows = [row(1, "[玫瑰]", who="friend")]
        reply = "[玫瑰] 收下了，今晚见"
        self.submit.side_effect = lambda: self.rows.append(row(2, reply))
        self.assertTrue(self.send([("文本", reply)])["ok"])
        self.submit.assert_called_once()

    def test_multiline_is_one_submission_and_long_messages_are_bounded(self):
        reply = ("多行。\n第二段！" * 100).strip()
        self.assertEqual(list(split_text(reply)), [reply])
        self.assertEqual(list(split_text("甲" * 1490 + "\n" + "乙" * 30)), ["甲" * 1490, "乙" * 30])
        self.assertEqual([len(t) for t in split_text("甲" * 3001)], [1500, 1500, 1])
        self.assertEqual(list(split_text("  \n  ")), [])

    def test_empty_parts_cannot_report_success(self):
        with self.assertRaises(Stop):
            self.send([])
        self.submit.assert_not_called()

    def test_old_row_after_empty_observation_is_not_a_receipt(self):
        self.db.get_messages.side_effect = [[], [dict(row(2), create_time=90)]]
        self.assertTrue(self.send()["uncertain"])
        self.submit.assert_called_once()

    def test_shard_and_image_ownership(self):
        rows = [row(1, kind="图片"), row(1, kind="图片", shard="b"), row(2, who="other", kind="图片")]
        self.assertEqual(len(matches(rows, "self", "图片", "")), 2)

    def test_late_ack_after_exception_no_replay(self):
        self.submit.side_effect = TimeoutError()
        self.db.get_messages.side_effect = [[], [], OSError(), [row(2)]]
        self.assertTrue(self.send()["ok"])
        self.submit.assert_called_once()

    def test_busy_only_before_first_part(self):
        self.desktop.prepare.side_effect = Busy("用户操作")
        self.assertTrue(self.send()["defer"])
        self.submit.assert_not_called()

    def test_partial_failure_does_not_retry_previous_parts(self):
        self.submit.side_effect = lambda: self.rows.append(row(2))
        self.desktop.prepare.side_effect = [self.submit, Busy("人工操作")]
        result = self.send([("文本", "好"), ("图片", "test")])
        self.assertFalse(result["ok"])
        self.assertFalse(result["defer"])
        self.assertEqual(result["sent"], 1)
        self.submit.assert_called_once()

    def test_cancel_between_paste_and_commit(self):
        self.assertFalse(self.send(permitted=mock.Mock(side_effect=[True, False]))["ok"])
        self.submit.assert_not_called()

    def test_target_changed_before_commit(self):
        self.desktop.prepare.side_effect = Stop("切换失败")
        self.assertFalse(self.send()["ok"])
        self.submit.assert_not_called()

    def test_same_name_and_renamed_contact(self):
        self.db.get_nickname.return_value = "甲"
        self.db.group_name_to_id.return_value = ""
        cursor = self.db._contact_conn.return_value.execute.return_value
        cursor.fetchall.return_value = [{"username": "wxid_a"}, {"username": "wxid_b"}]
        with self.assertRaises(Stop):
            resolve(self.db, "甲", "wxid_a")
        with self.assertRaises(Stop):
            resolve(self.db, "乙", "wxid_a")

    def test_no_fuzzy_target(self):
        self.assertIsNone(find_row([("甲乙", 1, 2)], "甲"))
        with self.assertRaises(Stop):
            find_row([("甲", 1, 2), ("甲", 2, 3)], "甲")
        self.assertFalse(same_title("甲(2)", self.target))
        self.assertTrue(same_title("甲(2)", Target("甲", "a@chatroom")))


class InputTest(TestCase):
    def setUp(self):
        self.s = WeChatDesktop.__new__(WeChatDesktop)
        self.s.active = False
        self.s.mode = "auto"
        self.s.log = mock.Mock()
        self.s.controls = mock.Mock()
        self.s.check = mock.Mock()
        self.s.locate = mock.Mock()
        self.field = mock.Mock(Value="")
        self.button = mock.Mock()
        self.s.controls.return_value = (self.field, self.button)

    def test_background_rechecks_exact_value(self):
        submit = self.s.prepare("文本", "你好")
        self.field.SetValue.assert_called_once_with("你好")
        self.field.Value = "你好"
        submit()
        self.button.Invoke.assert_called_once()
        self.s.locate.assert_not_called()

    def test_never_erase_draft(self):
        self.field.Value = "user draft"
        with self.assertRaises(Stop):
            self.s.prepare("文本", "机器人")
        self.field.SetValue.assert_not_called()
        self.s.locate.assert_not_called()

    def test_background_target_disappears(self):
        submit = self.s.prepare("文本", "你好")
        self.s.controls.return_value = None
        with self.assertRaises(Stop):
            submit()
        self.button.Invoke.assert_not_called()

    def test_quiet_never_falls_back(self):
        self.s.mode = "quiet"
        self.s.controls.return_value = None
        for kind in ("文本", "图片"):
            with self.assertRaises(Stop):
                self.s.prepare(kind, "data")
        self.s.locate.assert_not_called()

    def test_no_paste_after_input_or_focus_change(self):
        s = mock.Mock(active=True, hwnd=2, last=100, mouse=(10, 10), pid=15, end=float("inf"))
        s.stamp.return_value = 100
        s.api.GetAsyncKeyState.return_value = 0
        s.g.GetCursorPos.return_value = s.mouse
        s.g.GetForegroundWindow.return_value = 7
        module = mock.Mock()
        module.GetWindowThreadProcessId.return_value = (5, 15)
        with mock.patch.dict(sys.modules, win32process=module):
            with self.assertRaisesRegex(Stop, "前台"):
                Session.check(s)
            s.g.GetForegroundWindow.return_value = 2
            s.stamp.return_value = 101
            with self.assertRaisesRegex(Stop, "人工"):
                Session.check(s)

    def test_changed_clipboard_kept(self):
        clip = Clipboard.__new__(Clipboard)
        clip.cb = mock.Mock()
        clip.seq = 200
        clip.cb.GetClipboardSequenceNumber.return_value = 201
        with self.assertRaises(Stop):
            clip.check()
        clip.restore()
        clip.cb.EmptyClipboard.assert_not_called()

    def test_single_chord(self):
        self.assertEqual([(i.payload.key.vk, i.payload.key.flags) for i in key_events(17, 13)],
                         [(17, 0), (13, 0), (13, 2), (17, 2)])


try:
    from PIL import Image, ImageDraw
    import numpy
except ImportError:
    Image = None


@unittest.skipUnless(Image, "需要 Pillow 与 numpy")
class VisualTest(TestCase):
    def image(self, scale):
        image = Image.new("RGB", (880*scale, 885*scale), "#fafafa")
        draw = ImageDraw.Draw(image)
        draw.line((300*scale, 0, 300*scale, 880*scale), fill="#dddddd", width=scale)
        for y in (79, 742):
            draw.line((300*scale, y*scale, 880*scale, y*scale), fill="#dedede", width=scale)
        return image

    def test_editor_at_two_scales(self):
        from wechat_desktop import split_panes, editor_state
        for scale in (1, 2):
            image = self.image(scale)
            layout = split_panes(image, scale)
            self.assertEqual(editor_state(image, layout, scale), "blank")
            draw = ImageDraw.Draw(image)
            draw.line((320*scale, 772*scale, 320*scale, 791*scale), fill="#666666", width=scale)
            self.assertEqual(editor_state(image, layout, scale), "caret")
            draw.rectangle((330*scale, 775*scale, 360*scale, 790*scale), fill="#000000")
            self.assertEqual(editor_state(image, layout, scale), "draft")

    def test_missing_layout_never_guesses(self):
        from wechat_desktop import split_panes
        with self.assertRaises(Stop):
            split_panes(Image.new("RGB", (900, 700)), 1)

    def test_search_requires_blink(self):
        from wechat_desktop import search_caret
        before = self.image(1)
        after = before.copy()
        self.assertFalse(search_caret(before, after, 1, 301))
        ImageDraw.Draw(after).line((98, 47, 98, 62), fill="#666666", width=2)
        self.assertTrue(search_caret(before, after, 1, 301))


if __name__ == "__main__":
    unittest.main()
