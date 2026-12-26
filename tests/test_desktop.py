"""No real clipboard, desktop, OCR or WeChat access."""
from pathlib import Path
import sys
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "bridge"))
from delivery import Busy, Stop
from wechat_desktop import WeChatDesktop, editor_state, split_panes
from windows_input import Session


class ActivationTest(unittest.TestCase):
    def setUp(self):
        s = self.s = Session.__new__(Session)
        s.g, s.api, s.native = Mock(), Mock(), Mock()
        s.active = s.changed = s.minimized = False
        s.hwnd, s.pid, s.original = 2, 8, 3
        s.last, s.idle, s.end = 300, 4, float("inf")
        s.g.GetCursorPos.return_value = s.mouse = (5, 6)
        s.api.GetLastInputInfo.return_value = s.last
        s.api.GetTickCount.return_value = 8000
        s.api.GetAsyncKeyState.return_value = 0
        s.g.IsIconic.return_value = False
        s.bounds = Mock(return_value=(0, 0, 880, 690))
        self.process = Mock()
        self.process.GetWindowThreadProcessId.return_value = 7, s.pid
        for p in (patch.dict(sys.modules, win32process=self.process),
                  patch("windows_input.time.sleep")):
            p.start()
            self.addCleanup(p.stop)

    def test_wait_for_delayed_foreground_and_stable_size(self):
        s = self.s
        s.minimized = True
        s.g.GetForegroundWindow.side_effect = [3, 3, 0, 3, 2, 2, 2, 2]
        s.bounds.side_effect = [(0, 0, 10, 10)] + [(0, 0, 880, 690)] * 3
        s.activate()
        self.assertTrue(s.active)
        self.assertEqual(s.rect, (0, 0, 880, 690))
        s.g.ShowWindow.assert_called_once_with(2, 9)
        s.g.SetForegroundWindow.assert_called_once_with(2)
        s.native.SendInput.assert_not_called()

    def test_denied_foreground_does_not_inject_or_loop_forever(self):
        s = self.s
        s.g.GetForegroundWindow.return_value = 3
        s.g.SetForegroundWindow.side_effect = OSError()
        with self.assertRaisesRegex(Stop, "请先把微信"):
            s.activate()
        s.g.SetForegroundWindow.assert_called_once_with(2)
        s.native.SendInput.assert_not_called()

    def test_foreground_loss_is_terminal(self):
        s = self.s
        s.g.GetForegroundWindow.side_effect = [3, 3, 2, 3, 2]
        with self.assertRaisesRegex(Stop, "失去前台"):
            s.activate()
        s.g.SetForegroundWindow.assert_called_once_with(2)
        s.native.SendInput.assert_not_called()

    def test_input_during_wait_stops_activation(self):
        s = self.s
        s.api.GetLastInputInfo.side_effect = [300, 300, 300, 400]
        s.g.GetForegroundWindow.side_effect = [3, 3, 2]
        with self.assertRaisesRegex(Stop, "人工操作"):
            s.activate()
        s.native.SendInput.assert_not_called()

    def test_busy_does_not_switch_windows(self):
        s = self.s
        s.api.GetTickCount.return_value = 3400
        with self.assertRaises(Busy):
            s.activate()
        s.g.SetForegroundWindow.assert_not_called()

    def test_stop_during_clipboard_write_prevents_paste(self):
        s = self.s
        s.g.GetForegroundWindow.return_value = 3
        s.permitted = Mock(side_effect=[True, False])
        s.clip = Mock()
        with self.assertRaisesRegex(Stop, "暂停"):
            s.paste("草稿")
        s.native.SendInput.assert_not_called()

    def test_input_during_permission_check_prevents_clipboard_write(self):
        s = self.s
        s.clip = Mock()
        s.permitted = lambda: setattr(s.api.GetLastInputInfo, "return_value", 301) or True
        with self.assertRaisesRegex(Stop, "人工操作"):
            s.paste("草稿")
        s.clip.put.assert_not_called()

    def test_only_dsh_small_windows_above_wechat_count(self):
        s = self.s
        s.rect = (-1000, 10, -120, 700)
        s.g.GetWindow.side_effect = [1, 4, 5, 6, 0]
        s.g.GetWindowRect.side_effect = [
            (-1000, 10, -120, 700), (-460, 390, -410, 410),
            (-460, 590, -410, 610), (-260, 590, -210, 610)]
        psutil = Mock()
        psutil.Process.return_value.name.side_effect = ["other.exe", "DeepSeek Harness.exe"]
        with patch.dict(sys.modules, psutil=psutil, pywintypes=Mock()):
            self.assertEqual(s.dsh_overlay((320, 520, 860, 640), 1.5), (740, 580, 790, 600))


class AutomationTest(unittest.TestCase):
    def setUp(self):
        s = self.s = WeChatDesktop.__new__(WeChatDesktop)
        s.mode = "auto"
        s.active = False
        s.g, s.hwnd, s.target = Mock(), 42, Mock()
        s.check = Mock()
        s.log = Mock()

    def test_qt_auto_never_enters_uia(self):
        s = self.s
        s.g.GetClassName.return_value = "Qt51514QWindowIcon"
        com = Mock()
        with patch.dict(sys.modules, pythoncom=com), patch("wechat_desktop.passive_controls") as probe:
            self.assertIsNone(s.controls())
            probe.assert_not_called()
            com.CoInitializeEx.assert_not_called()

    def test_com_lives_through_background_commit(self):
        s = self.s
        com = Mock()
        field, button = Mock(Value=""), Mock()
        with (patch.dict(sys.modules, pythoncom=com),
              patch("wechat_desktop.passive_controls", return_value=(field, button)),
              patch.object(Session, "close")):
            submit = s.prepare("文本", "好")
            field.Value = "好"
            submit()
            button.Invoke.assert_called_once()
            com.CoInitializeEx.assert_called_once()
            com.CoUninitialize.assert_not_called()
            s.close()
            com.CoUninitialize.assert_called_once()

    def test_cancel_after_uia_probe_or_before_invoke(self):
        s = self.s
        field, button = Mock(Value=""), Mock()
        s.controls = Mock(return_value=(field, button))
        s.permitted = Mock(side_effect=[False, True, False])
        with self.assertRaises(Stop):
            s.prepare("文本", "好")
        field.SetValue.assert_not_called()
        submit = s.prepare("文本", "好")
        field.Value = "好"
        with self.assertRaises(Stop):
            submit()
        button.Invoke.assert_not_called()

    def test_focus_loss_during_observation_never_starts_search(self):
        s = self.s
        s.activate, s.search = Mock(), Mock()
        s.native = Mock()
        s.native.GetDpiForWindow.return_value = 144
        s.observed = Mock(side_effect=Stop("微信失去前台"))
        with self.assertRaisesRegex(Stop, "前台"):
            s.locate()
        s.search.assert_not_called()

    def prepare_foreground(self, states):
        s = self.s
        s.mode, s.scale, s.send_keys = "foreground", 1, (13,)
        s.rect = (0, 0, 900, 700)
        s.screenshot, s.clip = Mock(), Mock()
        s.key, s.click, s.paste, s.check_text = Mock(), Mock(), Mock(), Mock()
        s.locate = s.observed = Mock(return_value=(None, (300, 80, 500)))
        s.inspect_editor = Mock(side_effect=states)
        with patch("wechat_desktop.time.sleep"):
            return s.prepare("文本", "好")

    def test_static_vertical_stroke_cannot_authorize_paste(self):
        with self.assertRaisesRegex(Stop, "闪烁"):
            self.prepare_foreground(["caret"] * 17)
        self.s.paste.assert_not_called()

    def test_cancel_after_ocr_prevents_enter(self):
        s = self.s
        submit = self.prepare_foreground(["blank", "caret", "blank", "blank", "draft", "draft"])
        s.permitted = Mock(return_value=False)
        with self.assertRaisesRegex(Stop, "暂停"):
            submit()
        s.key.assert_not_called()


try:
    from PIL import Image, ImageDraw
    import numpy
except ImportError:
    Image = None


@unittest.skipUnless(Image, "需要 Pillow 与 numpy")
class OverlayTest(unittest.TestCase):
    def setUp(self):
        s = self.s = WeChatDesktop.__new__(WeChatDesktop)
        s.scale = 1.5
        self.client = Image.new("RGB", (1320, 1050), "#fafafa")
        draw = ImageDraw.Draw(self.client)
        draw.line((450, 0, 450, 1050), fill="#ddd", width=2)
        for y in (118, 780):
            draw.line((450, y, 1320, y), fill="#ddd", width=2)
        self.layout = split_panes(self.client, s.scale)
        self.screen = self.client.copy()
        badge = ImageDraw.Draw(self.screen)
        badge.rectangle((1120, 820, 1219, 864), fill="#ff8410")
        badge.rectangle((1140, 835, 1190, 850), fill="white")
        s.dsh_overlay = Mock(return_value=(1120, 820, 1220, 865))
        s.client_image = Mock(return_value=self.client)

    def test_verified_dsh_badge_and_visible_caret(self):
        self.assertEqual(editor_state(self.screen, self.layout, 1.5), "draft")
        self.assertEqual(self.s.inspect_editor(self.screen, self.layout), "blank")
        for image in (self.screen, self.client):
            ImageDraw.Draw(image).line((480, 824, 480, 850), fill="black", width=2)
        self.assertEqual(self.s.inspect_editor(self.screen, self.layout), "caret")

    def test_orange_draft_without_dsh_window_is_kept(self):
        self.s.dsh_overlay.return_value = None
        self.assertEqual(self.s.inspect_editor(self.screen, self.layout), "draft")
        self.s.client_image.assert_not_called()

    def test_real_draft_behind_badge_is_protected(self):
        ImageDraw.Draw(self.client).rectangle((1130, 830, 1140, 840), fill="black")
        with self.assertRaisesRegex(Stop, "浮窗"):
            self.s.inspect_editor(self.screen, self.layout)

    def test_invalid_client_or_opaque_overlay_is_not_proof(self):
        for frame in (None, self.screen, Image.new("RGB", self.screen.size)):
            self.s.client_image.return_value = frame
            with self.assertRaisesRegex(Stop, "浮窗"):
                self.s.inspect_editor(self.screen, self.layout)

    def test_draft_outside_badge_is_kept(self):
        ImageDraw.Draw(self.screen).rectangle((480, 820, 520, 860), fill="black")
        self.assertEqual(self.s.inspect_editor(self.screen, self.layout), "draft")
        self.s.client_image.assert_not_called()
