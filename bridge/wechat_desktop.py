"""Observe, act, re-observe. Only the final callback may submit a message."""
import io
import re
import time

from delivery import Stop, normalize
from windows_input import Session


class LayoutMismatch(Stop):
    """The expected chat is not visible yet. Only observation can be retried."""


def bitmap(path):
    from PIL import Image
    with Image.open(path) as im:
        im = im.convert("RGB")
        im.thumbnail((1280, 1280))
        buf = io.BytesIO()
        im.save(buf, format="BMP")
        return buf.getvalue()[14:]


def passive_controls(hwnd, target):
    """Only UIA patterns bound to this exact window. Never wake or patch a process."""
    import uiautomation as ui
    win = ui.ControlFromHandle(hwnd)
    if not win or win.ClassName != "mmui::MainWindow":
        return None
    edits, buttons = [], []
    for index, (ctrl, _) in enumerate(ui.WalkControl(win, maxDepth=35)):
        if index > 1800:
            return None
        if ctrl.ControlTypeName == "EditControl" and ctrl.AutomationId.split(".")[-1] == "chat_input_field":
            name = re.sub(r"(?:(?:长按|按住)鼠标\s*)?语音输入(?:文字)?$", "", ctrl.Name).strip()
            if name == target.name:
                edits.append(ctrl)
        if ctrl.ControlTypeName == "ButtonControl" and ctrl.Name in ("发送", "发送(S)", "发送(&S)", "Send"):
            buttons.append(ctrl)
    if len(edits) == len(buttons) == 1:
        field = edits[0].GetValuePattern()
        button = buttons[0].GetInvokePattern()
        if field and not field.IsReadOnly and button:
            return field, button
    return None


def read_lines(image):
    """Windows OCR on cropped regions only. No screenshots on disk or network."""
    import asyncio
    try:
        from winsdk.windows.globalization import Language
        from winsdk.windows.graphics.imaging import BitmapPixelFormat, SoftwareBitmap
        from winsdk.windows.media.ocr import OcrEngine
        from winsdk.windows.storage.streams import DataWriter
    except ImportError:
        try:
            from winrt.windows.globalization import Language
            from winrt.windows.graphics.imaging import BitmapPixelFormat, SoftwareBitmap
            from winrt.windows.media.ocr import OcrEngine
            from winrt.windows.storage.streams import DataWriter
        except ImportError as exc:
            raise Stop("缺少 Windows OCR 组件，请使用带 winsdk 的运行环境或重新装依赖") from exc

    async def read():
        engine = OcrEngine.try_create_from_language(Language("zh-Hans-CN"))
        if not engine:
            raise Stop("Windows 未安装简体中文 OCR")
        scale = 2 if max(image.size) <= 1700 else 1
        im = image.convert("RGBA").resize((image.width * scale, image.height * scale))
        with DataWriter() as writer:
            writer.write_bytes(im.tobytes("raw", "BGRA"))
            bitmap = SoftwareBitmap.create_copy_from_buffer(
                writer.detach_buffer(), BitmapPixelFormat.BGRA8, im.width, im.height)
        with bitmap:
            result = await engine.recognize_async(bitmap)
        lines = []
        for line in result.lines:
            if not line.words:
                continue
            rect = line.words[0].bounding_rect
            lines.append((line.text.replace(" ", ""), int((rect.x + rect.width/2)/scale),
                          int((rect.y + rect.height/2)/scale)))
        return lines
    return asyncio.run(read())


def split_panes(image, scale, sidebar_only=False):
    """Find structural vertical/horizontal dividers in the current client area."""
    import numpy as np
    w, h = image.size
    px = np.asarray(image.convert("L"), dtype=np.int16)
    if w < 530 * scale or h < 400 * scale:
        raise LayoutMismatch("请展开微信主窗口的聊天列表")
    def boundary(area, lo, hi, label):
        scores = (np.abs(np.diff(area, axis=0)) > 3).mean(axis=1)
        peaks = [i + 1 for i in np.flatnonzero(scores > .78) if lo <= i+1 <= hi]
        if not peaks or peaks[-1]-peaks[0] > 6*scale:
            raise LayoutMismatch("无法唯一定位" + label)
        return int(peaks[-1])
    split = boundary(px[int(h*.12):int(h*.89)].T, 175*scale, min(w*.65, w-260*scale), "聊天分栏")
    if sidebar_only:
        return split
    body = px[:, split+int(16*scale):w-int(18*scale)]
    header = boundary(body, 44*scale, 98*scale, "聊天标题")
    editor = boundary(body, max(h*.46, h-450*scale), h-98*scale, "聊天输入区")
    return split, header, editor


def same_title(title, target):
    import re
    if target.username.endswith("@chatroom"):
        title = re.sub(r"[（(]\d+[)）]$", "", title)
    return title == target.name.replace(" ", "")


def find_row(lines, name):
    rows = [(x, y) for text, x, y in lines if text == name.replace(" ", "")]
    if len(rows) > 1:
        raise Stop("列表里有多个同名结果，未选择")
    return rows[0] if rows else None


def zoom(image, factor):
    return image.resize((image.width * factor, image.height * factor))


def title_ok(image, target, scale, split, header):
    w = min(image.width - split - int(52*scale), max(300, int((len(target.name)*20+85)*scale)))
    if w <= 0:
        return False
    title = image.crop((split+4, max(0, header-round(46*scale)), split+4+w, header-2))
    for factor in (2, 1, 3):
        if title.width * factor > 3400:
            continue
        rows = read_lines(zoom(title, factor))
        if rows and rows[0][1] < 55*scale*factor and same_title(rows[0][0], target):
            return True
    return False


def session_row(image, target, scale, split):
    """Read the visible list, then re-read candidate name lines at higher resolution."""
    left = round(61*scale)
    rows = []
    name = target.name.replace(" ", "")
    for top in range(round(87*scale), image.height-20, round(405*scale)):
        box = (left, top, split-1, min(image.height-8, top+round(453*scale)))
        strip = image.crop(box)
        for text, x, y in read_lines(strip):
            if not 46*scale < x < 96*scale:
                continue
            # A partially recognised string can only nominate a crop, never a click.
            if text != name and not (len(text) == len(name) and set(text) & set(name)):
                continue
            cy = y + top
            row = image.crop((left+round(45*scale), cy-round(16*scale),
                              split-2, cy+round(14*scale)))
            if text != name and not find_row(read_lines(zoom(row, 2)), name):
                continue
            if not any(abs(cy-old_y) < 10*scale for _, old_y in rows):
                rows.append((left+x, cy))
    if len(rows) > 1:
        raise Stop("列表中匹配到多个会话，请设置唯一备注")
    return rows[0] if rows else None


def search_caret(before, after, scale, split):
    """A blinking insertion caret at the start of WeChat's search edit."""
    import numpy as np
    box = (round(93*scale), round(43*scale), split-round(55*scale), round(66*scale))
    a, b = (np.asarray(im.crop(box).convert("L"), dtype=np.int16) for im in (before, after))
    change = np.abs(a-b) > 45
    cols = np.flatnonzero(change.any(axis=0))
    return (0 < len(cols) <= 3*scale and cols[-1] < 14*scale
            and 10*scale <= change.any(axis=1).sum() <= 24*scale)


def editor_box(image, layout, scale):
    x, _, y = layout
    return (x+round(9*scale), y+round(8*scale),
            image.width-round(18*scale), image.height-round(55*scale))


def editor_state(image, layout, scale, *, visible_outside=None):
    """Distinguish the caret in a blank edit area from a nonempty draft."""
    import numpy as np
    box = editor_box(image, layout, scale)
    area = image.crop(box)
    a = np.asarray(area.convert("RGB"), dtype=np.int16)
    if min(a.shape[:2]) < 15:
        raise Stop("无法确认输入区域")
    ink = (np.abs(a - np.median(a, axis=(0, 1))) > 40).any(axis=2)
    if visible_outside:
        l, t, r, b = visible_outside
        ink[t-box[1]:b-box[1], l-box[0]:r-box[0]] = False
    cols = np.flatnonzero(ink.any(axis=0))
    if not len(cols):
        return "blank"
    if (cols[-1] < 24*scale and cols[-1]-cols[0] <= 2*scale
            and 10*scale <= ink.any(axis=1).sum() <= 32*scale):
        return "caret"
    return "draft"


class WeChatDesktop(Session):
    def __init__(self, target, mode="auto", idle=4, key="enter", log=print):
        super().__init__(max(2, min(60, idle)))
        self.target = target
        self.mode = mode
        self.send_keys = (17, 13) if key == "ctrl-enter" else (13,)
        self.log = log

    def controls(self):
        try:
            # WeChat 4.2's cold Qt shell only exposes the root. Preserve the
            # explicit quiet-mode probe in case accessibility is already on.
            if self.mode == "auto" and self.g.GetClassName(self.hwnd) == "Qt51514QWindowIcon":
                return None
            # Patterns returned by UIA must stay in a live apartment until
            # Invoke completes, including the second lookup before submission.
            if not getattr(self, "_com", None):
                import pythoncom
                pythoncom.CoInitializeEx(pythoncom.COINIT_APARTMENTTHREADED)
                self._com = pythoncom
            return passive_controls(self.hwnd, self.target)
        except Exception:
            return None

    def close(self):
        try:
            super().close()
        finally:
            if getattr(self, "_com", None):
                self._com.CoUninitialize()
                self._com = None

    def background(self, field, text):
        self.authorize()
        if field.Value != "":
            raise Stop("有草稿或无法读取输入框")
        self.log("使用当前会话的后台控件")
        self.check()
        field.SetValue(text)

        def submit():
            self.check()
            controls = self.controls()
            self.authorize()
            if not controls or normalize(controls[0].Value) != normalize(text):
                raise Stop("后台会话或草稿有变化")
            self.check()
            controls[1].Invoke()
        return submit

    def observed(self):
        image = self.screenshot()
        layout = split_panes(image, self.scale)
        if not title_ok(image, self.target, self.scale, *layout[:2]):
            raise LayoutMismatch("聊天标题不匹配")
        self.check()
        return image, layout

    def search(self, split):
        # Never press Enter on a guessed search result. A blinking caret, a
        # unique exact row and an independent title read are all required.
        scale = self.scale
        self.authorize()
        self.key(17, 70)
        time.sleep(.22)
        before = self.screenshot()
        for _ in range(12):
            time.sleep(.09)
            if search_caret(before, self.screenshot(), scale, split):
                break
        else:
            raise Stop("未确认微信搜索光标")
        self.paste(self.target.name)
        box = (round(61*scale), round(75*scale), split-1,
               min(round(410*scale), self.rect[3]-self.rect[1]-8))
        previous = None
        for _ in range(4):
            time.sleep(.28)
            crop = self.screenshot().crop(box)
            lines = read_lines(crop)
            pos = find_row([(t, x, y) for t, x, y in lines
                            if 48*scale < x < 100*scale and y > 32*scale], self.target.name)
            if pos and previous and abs(pos[1] - previous[1]) < 3*scale:
                return (box[0]+pos[0], box[1]+pos[1])
            previous = pos
        self.key(27)
        raise Stop("搜索结果未稳定或名称不匹配")

    def locate(self):
        self.activate()
        self.scale = (self.native.GetDpiForWindow(self.hwnd) or 96)/96
        try:
            return self.observed()
        except LayoutMismatch:
            if getattr(self, "located", False):
                raise
        self.check()
        image = self.screenshot()
        split = split_panes(image, self.scale, sidebar_only=True)
        pos = session_row(image, self.target, self.scale, split)
        searching = pos is None
        if searching:
            pos = self.search(split)
        self.authorize()
        self.click(self.rect[0]+pos[0], self.rect[1]+pos[1], popup=searching)
        for pause in (.25, .35, .55):
            time.sleep(pause)
            try:
                return self.observed()
            except LayoutMismatch:
                self.check()
        raise Stop("切换后无法确认收件人，未输入")

    def inspect_editor(self, image, layout):
        """A floating DSH badge is not a draft. Verify what's behind it, too."""
        state = editor_state(image, layout, self.scale)
        if state != "draft":
            return state
        box = editor_box(image, layout, self.scale)
        overlay = self.dsh_overlay(box, self.scale)
        if not overlay:
            return state
        visible = editor_state(image, layout, self.scale, visible_outside=overlay)
        if visible == "draft":
            return visible
        # Never discard orange pixels by color. A real draft (including an
        # orange emoji) may be hidden behind the badge. Require an independent
        # client frame with the same geometry, heading and a clean editor.
        client = self.client_image()
        error = "DSH 浮窗遮住输入框，无法排除草稿，请把浮窗移开"
        if client is None or client.size != image.size:
            raise Stop(error)
        try:
            client_layout = split_panes(client, self.scale)
        except LayoutMismatch:
            raise Stop(error) from None
        left, header, _ = layout
        title = (left, 0, image.width, header)
        underlying = editor_state(client, layout, self.scale)
        if (client_layout != layout or image.crop(title).tobytes() != client.crop(title).tobytes()
                or underlying == "draft"):
            raise Stop(error)
        if underlying != visible:
            return "transition"  # Caret blinked between the two captures.
        outside = image.crop(box)
        outside.paste(client.crop(overlay), (overlay[0]-box[0], overlay[1]-box[1]))
        if outside.tobytes() != client.crop(box).tobytes():
            raise Stop(error)
        return visible

    def check_text(self, text):
        # Verify clipboard round-trip. Never send if Ctrl+C did not actually copy.
        cb = self.clip.cb
        self.clip.check()
        self.key(17, 65)
        time.sleep(.06)
        self.clip.check()
        self.key(17, 67)
        for _ in range(12):
            time.sleep(.05)
            self.check()
            if cb.GetClipboardSequenceNumber() != self.clip.seq:
                cb.OpenClipboard()
                try:
                    if normalize(cb.GetClipboardData(13)) != normalize(text):
                        raise Stop("粘贴内容与待发文字不一致")
                    self.clip.seq = cb.GetClipboardSequenceNumber()
                finally:
                    cb.CloseClipboard()
                self.key(39)
                return
        raise Stop("没有取得输入框回读内容")

    def prepare(self, kind, value):
        if self.mode not in ("auto", "quiet", "foreground"):
            raise Stop("无效操作模式")
        if kind == "文本" and self.mode != "foreground" and not self.active:
            controls = self.controls()
            if controls:
                return self.background(controls[0], value)
        if self.mode == "quiet":
            raise Stop("仅后台模式没有可用的当前聊天控件，微信 4.2 可改用 auto 并展开主窗口")
        data = bitmap(value) if kind == "图片" else value
        image, layout = self.locate()
        self.located = True
        left, _, top = layout
        if self.inspect_editor(image, layout) == "draft":
            raise Stop("输入框已有草稿，未清空")
        self.authorize()
        self.click(self.rect[0]+left+75*self.scale, self.rect[1]+top+46*self.scale)
        # A static vertical stroke in a user's draft must not pass as a caret.
        seen = set()
        for _ in range(16):
            image = self.screenshot()
            state = self.inspect_editor(image, layout)
            if state == "draft":
                raise Stop("输入框非空")
            if state != "transition":
                seen.add(state)
            if seen == {"blank", "caret"}:
                break
            time.sleep(.09)
        else:
            raise Stop("未确认输入光标闪烁，请检查草稿或移开浮窗")
        image, layout = self.observed()
        if self.inspect_editor(image, layout) == "draft":
            raise Stop("检测到草稿变化")
        self.paste(data)
        if kind == "图片":
            time.sleep(.4)
        image, layout = self.observed()
        if self.inspect_editor(image, layout) != "draft":
            raise Stop("未看到粘贴结果")
        if kind == "文本":
            self.check_text(value)

        def submit():
            self.clip.check()
            image, layout = self.observed()
            if self.inspect_editor(image, layout) != "draft":
                raise Stop("草稿消失")
            self.authorize()
            self.clip.check()
            self.key(*self.send_keys)
        return submit
