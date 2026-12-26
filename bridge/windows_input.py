"""Windows input for the bridge. Every global action must pass the same foreground guard."""
import ctypes as ct
from ctypes import wintypes as wt
import time

from delivery import Busy, Stop


def main_window():
    import psutil
    import win32gui as gui
    import win32process

    windows = []

    def visit(hwnd, _):
        if not gui.IsWindowVisible(hwnd) or gui.GetWindowText(hwnd).strip() not in (
                "微信", "Weixin", "WeChat"):
            return True
        clas = gui.GetClassName(hwnd)
        if clas.startswith("Qt"):
            # Notification toasts can have the same process and title as the main window.
            children = []
            gui.EnumChildWindows(hwnd, lambda c, _: children.append(gui.GetClassName(c)) or True, None)
            if "MMUIRenderSubWindowHW" not in children and not clas.endswith("QWindowIcon"):
                return True
            if not gui.IsIconic(hwnd) and gui.GetClientRect(hwnd)[2] < 360:
                return True
        elif clas not in ("WeChatMainWndForPC", "mmui::MainWindow"):
            return True
        pid = win32process.GetWindowThreadProcessId(hwnd)[1]
        try:
            if psutil.Process(pid).name().lower() in ("weixin.exe", "wechat.exe"):
                windows.append((hwnd, pid))
        except psutil.Error:
            pass
        return True

    gui.EnumWindows(visit, None)
    if len(windows) != 1:
        raise Stop("未找到唯一微信主窗口，请从托盘打开已登录的微信")
    return windows[0]


class Mouse(ct.Structure):
    _fields_ = [("x", wt.LONG), ("y", wt.LONG), ("data", wt.DWORD),
                ("flags", wt.DWORD), ("time", wt.DWORD), ("extra", ct.c_size_t)]


class Key(ct.Structure):
    _fields_ = [("vk", wt.WORD), ("scan", wt.WORD), ("flags", wt.DWORD),
                ("time", wt.DWORD), ("extra", ct.c_size_t)]


class Payload(ct.Union):
    _fields_ = [("mouse", Mouse), ("key", Key)]


class Input(ct.Structure):
    _fields_ = [("kind", wt.DWORD), ("payload", Payload)]


def key_events(*keys):
    return [Input(1, Payload(key=Key(vk, 0, flags))) for flags, codes in
            ((0, keys), (2, reversed(keys))) for vk in codes]


class Clipboard:
    """Restore plain text or a bitmap only while we still own the last write."""
    def __init__(self):
        import win32clipboard as cb
        self.cb = cb
        self.seq = None
        self.saved = None

    def put(self, value):
        cb = self.cb
        cb.OpenClipboard()
        try:
            if self.seq is None:
                if cb.IsClipboardFormatAvailable(15):  # CF_HDROP
                    raise Stop("剪贴板有待复制的文件，已保留")
                for fmt in (8, 13):  # CF_DIB, CF_UNICODETEXT
                    if cb.IsClipboardFormatAvailable(fmt):
                        self.saved = fmt, cb.GetClipboardData(fmt)
                        break
                if self.saved is None and cb.CountClipboardFormats():
                    raise Stop("无法安全备份剪贴板")
            else:
                self.check()
            cb.EmptyClipboard()
            fmt = 8 if isinstance(value, bytes) else 13
            try:
                cb.SetClipboardData(fmt, value)
            finally:
                self.seq = cb.GetClipboardSequenceNumber()
        finally:
            cb.CloseClipboard()
        # Closing the clipboard can publish synthesized Windows formats (e.g.
        # CF_LOCALE). Adopt the new sequence only after verifying our payload.
        cb.OpenClipboard()
        try:
            if cb.GetClipboardData(fmt) != value:
                raise Stop("剪贴板写入校验失败")
            self.seq = cb.GetClipboardSequenceNumber()
        finally:
            cb.CloseClipboard()

    def check(self):
        if self.seq is not None and self.cb.GetClipboardSequenceNumber() != self.seq:
            raise Stop("剪贴板已被其他程序修改")

    def restore(self):
        if self.seq is None:
            return
        cb = self.cb
        cb.OpenClipboard()
        try:
            if cb.GetClipboardSequenceNumber() == self.seq:
                cb.EmptyClipboard()
                if self.saved:
                    cb.SetClipboardData(*self.saved)
        finally:
            cb.CloseClipboard()


class Session:
    def __init__(self, idle=3, budget=65):
        import win32gui
        import win32api
        self.g = win32gui
        self.api = win32api
        self.native = ct.WinDLL("user32", use_last_error=True)
        self.end = time.monotonic() + budget
        self.idle = idle
        self.active = False
        self.changed = False
        self.clip = Clipboard()

    def __enter__(self):
        # Thread-local DPI context, so UIA and screenshots use physical pixels.
        self.native.SetThreadDpiAwarenessContext.restype = ct.c_void_p
        self.dpi_context = self.native.SetThreadDpiAwarenessContext(ct.c_void_p(-4))
        try:
            self.hwnd, self.pid = main_window()
            self.original = self.g.GetForegroundWindow()
            self.minimized = self.g.IsIconic(self.hwnd)
            self.mouse = self.g.GetCursorPos()
            self.last = self.stamp()
            return self
        except Exception:
            self.close()
            raise

    def stamp(self):
        return self.api.GetLastInputInfo() & 0xffffffff

    def bounds(self):
        x, y = self.g.ClientToScreen(self.hwnd, (0, 0))
        _, _, width, height = self.g.GetClientRect(self.hwnd)
        return x, y, x + width, y + height

    def check(self, *, activating=False):
        import win32process
        if time.monotonic() >= self.end:
            raise Stop("操作超时")
        if not self.g.IsWindow(self.hwnd) or win32process.GetWindowThreadProcessId(self.hwnd)[1] != self.pid:
            raise Stop("微信窗口已更换")
        if self.stamp() != self.last or self.g.GetCursorPos() != self.mouse:
            raise Stop("检测到人工操作，已交还控制")
        if any(self.api.GetAsyncKeyState(k) & 0x8000 for k in (1, 2, 4, 16, 17, 18, 91, 92)):
            raise Stop("鼠标或修饰键正被按住")
        current = self.g.GetForegroundWindow()
        if self.active:
            if current != self.hwnd or self.g.IsIconic(self.hwnd):
                raise Stop("微信失去前台")
            if self.bounds() != self.rect:
                raise Stop("微信位置或缩放已变化")
        elif activating:
            # Windows may briefly report no foreground window during activation.
            if current and current not in (self.original, self.hwnd):
                raise Stop("切换窗口被打断")
        elif current != self.original:
            raise Stop("用户已切换窗口")
        return current

    def authorize(self):
        # The network request itself can take a while. Check user input again
        # after the response, immediately before touching the desktop.
        permitted = getattr(self, "permitted", None)
        if permitted is not None and not permitted():
            raise Stop("发送已暂停或任务已取消")
        self.check()

    def activate(self):
        if self.active:
            self.check()
            return
        elapsed = (self.api.GetTickCount() - self.stamp()) & 0xffffffff
        if elapsed < self.idle * 1000:
            raise Busy("正在使用键鼠，等待空闲")
        self.authorize()
        self.start_mouse = self.mouse
        self.changed = True
        if self.minimized:
            self.g.ShowWindow(self.hwnd, 9)
        # Allow restore animations and delayed foreground grants. Never send
        # Alt to the user's app or steal focus back once WeChat has lost it.
        seen = False
        previous = None
        requested = False
        for _ in range(25):
            current = self.check(activating=True)
            if current == self.hwnd:
                seen = True
                if not self.g.IsIconic(self.hwnd):
                    rect = self.bounds()
                    if rect == previous:
                        self.rect = rect
                        self.active = True
                        self.check()
                        return
                    previous = rect
            elif seen:
                raise Stop("微信失去前台，未继续操作")
            elif current and not requested:
                requested = True
                try:
                    self.g.SetForegroundWindow(self.hwnd)
                except Exception:
                    pass  # Verify via GetForegroundWindow, not the return code.
            time.sleep(.08)
        raise Stop("Windows 未将微信稳定切到前台，请先把微信主窗口放在前台")

    def inject(self, events):
        self.check()
        batch = (Input * len(events))(*events)
        sent = self.native.SendInput(len(batch), batch, ct.sizeof(Input))
        self.last = self.stamp()
        if sent != len(batch):
            raise Stop("Windows 拒绝或只执行了部分输入")

    def key(self, *keys):
        self.inject(key_events(*keys))

    def click(self, x, y, *, popup=False):
        import win32process
        self.check()
        x, y = int(x), int(y)
        l, t, r, b = self.rect
        if not (l <= x < r and t <= y < b):
            raise Stop("点击位置超出微信窗口")
        def owns():
            h = self.g.WindowFromPoint((x, y))
            return h and win32process.GetWindowThreadProcessId(h)[1] == self.pid and (
                popup or self.g.GetAncestor(h, 2) == self.hwnd)
        if not owns():
            raise Stop("控件被其他窗口遮挡")
        self.api.SetCursorPos((x, y))
        self.mouse = (x, y)
        if not owns():
            raise Stop("控件已移动")
        self.inject([Input(0, Payload(mouse=Mouse(0, 0, 0, flag))) for flag in (2, 4)])
        time.sleep(.12)

    def paste(self, value):
        self.authorize()
        self.clip.put(value)
        self.authorize()
        self.clip.check()
        self.key(17, 86)
        time.sleep(.2)
        self.check()
        self.clip.check()

    def screenshot(self):
        from PIL import ImageGrab
        self.check()
        image = ImageGrab.grab(bbox=self.rect, all_screens=True)
        self.check()
        return image

    def dsh_overlay(self, editor, scale):
        """Find a small DSH-owned window above the editor, in client coordinates."""
        import psutil
        import win32process
        import pywintypes
        x, y = self.rect[:2]
        left, top, right, bottom = editor
        hwnd = self.hwnd
        for _ in range(64):
            try:
                hwnd = self.g.GetWindow(hwnd, 3)  # GW_HWNDPREV
                if not hwnd:
                    break
                if not self.g.IsWindowVisible(hwnd) or self.g.IsIconic(hwnd):
                    continue
                l, t, r, b = self.g.GetWindowRect(hwnd)
                if not (0 < r-l <= 160*scale and 0 < b-t <= 90*scale):
                    continue
                box = max(l-x, left), max(t-y, top), min(r-x, right), min(b-y, bottom)
                if not (0 < box[2]-box[0] < (right-left)*.4
                        and 0 < box[3]-box[1] < (bottom-top)*.6):
                    continue
                pid = win32process.GetWindowThreadProcessId(hwnd)[1]
                if psutil.Process(pid).name().lower() in ("deepseek harness.exe", "dsh.exe"):
                    return box
            except (psutil.Error, pywintypes.error):
                break  # Unknown ownership must not exempt any pixels.
        return None

    def client_image(self):
        """Try an independent client-area read. A blank or stale frame is not proof."""
        from PIL import ImageGrab
        self.check()
        try:
            image = ImageGrab.grab(window=self.hwnd)
        except (OSError, TypeError):
            return None  # Older Pillow or a window without a readable DC.
        self.check()
        return image

    def close(self):
        try:
            self.clip.restore()
        except Exception:
            pass
        try:
            if self.changed and self.stamp() == self.last and self.g.GetCursorPos() == self.mouse:
                if self.g.GetForegroundWindow() == self.hwnd:
                    self.api.SetCursorPos(self.start_mouse)
                    if self.minimized:
                        self.g.ShowWindow(self.hwnd, 6)
                    if self.original != self.hwnd and self.g.IsWindow(self.original):
                        self.g.SetForegroundWindow(self.original)
        except Exception:
            pass
        finally:
            if self.dpi_context:
                self.native.SetThreadDpiAwarenessContext(ct.c_void_p(self.dpi_context))

    def __exit__(self, *args):
        self.close()
