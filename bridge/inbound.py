"""Pure message handling for the listener. No WeChat or platform imports."""
from collections import OrderedDict, deque
import hashlib
import html
import re
import threading
import time
from urllib.parse import urlsplit
import xml.etree.ElementTree as ET


def lookup_owners(db, names):
    """Resolve only configured names, never a nickname supplied by a message."""
    names = list(dict.fromkeys(names))
    if not names:
        return []
    conn = None
    try:
        me = getattr(db, "wxid", "")
        own_names = set()
        if isinstance(me, str) and me:
            own_names.add(me)
            try:
                info = db.get_self_info() or {}
                own_names.update(str(info.get(k) or "").strip() for k in ("nick_name", "remark"))
            except Exception:
                pass
        conn = db._contact_conn()
        if conn is None:
            raise RuntimeError("contact database unavailable")
        results = []
        for name in names:
            # Search both columns. get_nickname() may return only the remark.
            rows = conn.execute(
                "SELECT DISTINCT username FROM contact WHERE username = ? "
                "OR trim(nick_name) = ? COLLATE BINARY OR trim(remark) = ? COLLATE BINARY",
                (name, name, name),
            ).fetchall()
            ids = {row["username"] for row in rows if row["username"]
                   and "@" not in row["username"] and row["username"] != "filehelper"}
            if name in own_names:
                ids.add(me)
            if len(ids) == 1:
                results.append({"name": name, "status": "unique", "id": ids.pop()})
            else:
                results.append({"name": name, "status": "ambiguous" if ids else "missing"})
        return results
    except Exception:
        return [{"name": name, "status": "unavailable"} for name in names]
    finally:
        if conn is not None:
            conn.close()


def message_type(msg):
    kind = msg.get("type")
    if isinstance(kind, str) and kind and not kind.isdecimal():
        return kind
    try:
        # WeChat 4.x may store the card sub-type in the high 32 bits.
        base = int(kind or msg.get("local_type") or msg.get("type_code") or 0) & 0xffffffff
    except (ValueError, TypeError):
        return ""
    return {1: "文本", 3: "图片", 47: "动画表情", 11000: "动画表情", 49: "文件/链接/卡片"}.get(base, "")


def clean_text(raw, sender=""):
    # Only strip a known group-message envelope. Keep @mentions, email addresses,
    # literal wxids, code indentation and line breaks in the actual text.
    text = str(raw or "").replace("\r\n", "\n").replace("\r", "\n")
    if sender:
        text = text.removeprefix(f"{sender}:\n")
    return text.strip()


def mentioned(text, names, aliases):
    """Configured names need an exact @ token. Keep --aliases as wake words."""
    if not text:
        return False
    if "@" not in text and "＠" not in text:
        return any(word and word in text for word in aliases)
    for name in (*names, *aliases):
        name = str(name or "").strip().lstrip("@＠").strip()
        if name and re.search(r"(?<![a-zA-Z0-9_.+%-])[@＠][ \t]*" + re.escape(name)
                              + r"(?=$|[\s,，。：:、；;！!？?])", text):
            return True
    # Don't turn @鲸鱼同学 into a call for the legacy wake word 鲸鱼.
    plain = re.sub(r"[@＠][ \t]*[^\s@＠,，。：:、；;！!？?]+", "", text)
    return any(word and word in plain for word in aliases)


def trusted_sticker_url(url):
    """Apply the same origin checks to the initial URL and each redirect."""
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        return (parts.scheme in ("https", "http") and parts.port in (None, 80, 443)
                and parts.username is None and bool(re.fullmatch(r"[a-z0-9.-]+", host))
                and host.endswith((".qpic.cn", ".qq.com", ".qlogo.cn", ".wechat.com", ".wechatapp.com")))
    except ValueError:
        return False


def sticker_source(raw):
    # XML may contain a group prefix or unescaped & in the URL.
    for attr in ("cdnurl", "thumburl"):
        match = re.search(r'\b%s\s*=\s*["\']([^"\']+)["\']' % attr, raw)
        if not match:
            continue
        url = html.unescape(match.group(1).strip())
        if trusted_sticker_url(url):
            # Never use a file name or path supplied by the sender.
            return url, hashlib.sha256(url.encode("utf-8")).hexdigest()
    return None


def _xml(text):
    # Never expand entity definitions from untrusted cards or embedded records.
    if not text or len(text) > 1_048_576 or "<!DOCTYPE" in text.upper():
        return None
    try:
        return ET.fromstring(text)
    except (ET.ParseError, ValueError, LookupError):
        return None


def _record_lines(record):
    items = [el for el in record.iter() if el.tag in ("dataitem", "data_item")]
    if not items:
        return []
    listing = record.find("datalist")
    count = listing.get("count", "") if listing is not None else ""
    total = max(len(items), int(count)) if re.fullmatch(r"[0-9]{1,8}", count) else len(items)
    lines = [f"（合并转发，共 {total} 条）"]
    labels = {"2": "图片", "3": "语音", "4": "视频", "5": "链接", "8": "文件"}
    for item in items[:50]:
        sender = " ".join((item.findtext("sourcename") or "某人").split())[:80]
        body = " ".join((item.findtext("datadesc") or item.findtext("datatitle") or "").split())
        if not body:
            body = "[" + labels.get(item.get("datatype"), "非文本") + "]"
        lines.append(f"{sender}：{body[:1000]}" + ("…" if len(body) > 1000 else ""))
    if total > len(lines) - 1:
        lines.append(f"（仅展示前 {len(lines) - 1} 条）")
    return lines


def card_text(raw):
    """Return (rendered text, live text eligible for wake words)."""
    root = _xml(raw)
    if root is None:
        return "", ""
    app = root if root.tag == "appmsg" else root.find(".//appmsg")
    if app is None:
        app = root
    title = clean_text(app.findtext("title"))
    quoted = clean_text(app.findtext("refermsg/content"))
    if quoted:
        return f"（引用：{quoted}）{title}", title
    record = app.find(".//recordinfo")
    if record is None:
        record = _xml((app.findtext("recorditem") or "").strip())
    if record is not None and record.tag == "recordinfo":
        return "\n".join(filter(None, [title, *_record_lines(record)])), ""
    # The title of a shared link/file is not a message addressed to the bot.
    return title, title if app.find("refermsg") is not None else ""


def precedes(row, current):
    """Exclude the current message and newer rows that arrived in the same poll."""
    if row.get("sort_seq") and current.get("sort_seq"):
        return int(row["sort_seq"]) < int(current["sort_seq"])
    t, now = float(row.get("create_time") or 0), float(current.get("create_time") or 0)
    if t and t != now:
        return t < now
    return (row.get("shard") == current.get("shard") and bool(row.get("local_id"))
            and int(row["local_id"]) < int(current.get("local_id") or 0))


class RecentMessages:
    """Listener callbacks run concurrently, one worker per conversation."""
    def __init__(self, limit=2000):
        self.limit = limit
        self._seen = OrderedDict()
        self._lock = threading.Lock()

    def duplicate(self, msg):
        user = msg["username"]
        if msg.get("local_id"):
            key = (user, msg.get("shard"), msg["local_id"])
        elif msg.get("server_id"):
            key = (user, msg["server_id"])
        else:
            body = str(msg.get("content") or "").encode("utf-8")
            key = (user, msg.get("sender_username"), msg.get("create_time"),
                   msg.get("sort_seq"), message_type(msg), hashlib.sha256(body).digest())
        with self._lock:
            if key in self._seen:
                return True
            self._seen[key] = None
            if len(self._seen) > self.limit:
                self._seen.popitem(last=False)
            return False


class FileHelperEchoes:
    """Consume at most one listener echo per outbound part."""
    def __init__(self):
        self._pending = deque(maxlen=100)
        self._lock = threading.Lock()

    def remember(self, kind, value):
        with self._lock:
            self._pending.append((time.time(), kind, clean_text(value) if kind == "文本" else ""))

    def consume(self, kind, text, created):
        # Image rows have no comparable text. Only suppress one image within
        # the short submission window. Never suppress unrelated follow-up text.
        lifetime = 12 if kind == "图片" else 120
        with self._lock:
            now = time.time()
            while self._pending and now - self._pending[0][0] > 120:
                self._pending.popleft()
            for item in self._pending:
                ts, sent_kind, body = item
                if (sent_kind == kind and -3 <= (created or now) - ts <= lifetime
                        and (kind == "图片" or body == text)):
                    self._pending.remove(item)
                    return True
        return False
