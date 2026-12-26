"""One outbox item, one recipient, one commit per part. No Windows imports here."""
import time
from collections import Counter
from dataclasses import dataclass


class Stop(Exception):
    """A precondition failed. Leave the user's desktop alone."""


class Busy(Stop):
    """No draft was written. It's safe to wait for another idle period."""


@dataclass(frozen=True)
class Target:
    name: str
    username: str


def resolve(db, chat, chat_id=""):
    """Use the incoming username for receipts. Reject ambiguous display names before typing."""
    if not chat or not chat.strip():
        raise Stop("缺少目标会话")
    if chat_id == "filehelper" or (not chat_id and chat in ("filehelper", "文件传输助手")):
        chat_id, chat = "filehelper", "文件传输助手"
    elif chat in ("filehelper", "文件传输助手"):
        raise Stop("联系人名称与文件传输助手冲突")
    if not chat_id and (chat.startswith("wxid_") or chat.endswith("@chatroom")):
        chat_id = chat
    if chat_id and chat_id != "filehelper":
        name = (db.group_id_to_name(chat_id) if chat_id.endswith("@chatroom")
                else db.get_nickname(chat_id))
        if not name or (name == chat_id and chat != name):
            raise Stop("无法确认收件人显示名")
        if chat not in (name, chat_id):
            raise Stop("会话名称发生变化，请确认备注")
        chat = name
    conn = db._contact_conn()
    if conn is None:
        raise Stop("无法核对收件人")
    try:
        rows = conn.execute(
            "SELECT username FROM contact WHERE "
            "replace(coalesce(nullif(remark,''), nick_name), ' ', '')=?",
            (chat.replace(" ", ""),)
        ).fetchall()
    finally:
        conn.close()
    ids = {row["username"] for row in rows}
    if chat_id == "filehelper":
        ids.add(chat_id)
    group = db.group_name_to_id(chat)
    if group:
        ids.add(group)
    if len(ids) != 1 or (chat_id and chat_id not in ids):
        raise Stop("收件人重名、改名或没有唯一匹配，已停止")
    return Target(chat, ids.pop())


def normalize(text):
    return str(text or "").replace("\r\n", "\n").replace("\r", "\n").strip()


def split_text(text, limit=1500):
    """Keep ordinary replies intact, prefer a paragraph boundary for long ones."""
    if limit < 1:
        raise ValueError("limit must be positive")
    text = normalize(text)
    while len(text) > limit:
        boundary = text.rfind("\n", limit // 2, limit + 1)
        end = boundary if boundary > 0 else limit
        part, text = text[:end].strip(), text[end:].lstrip()
        if part:
            yield part
    if text:
        yield text


def matches(rows, me, kind, content):
    # Same-second messages and different DB shards are common. Never count
    # an incoming echo, a substring, or another contact's receipt.
    return Counter(
        (r.get("shard"), r.get("local_id"), r.get("create_time"))
        for r in rows
        if me and r.get("sender_username") == me and r.get("type") == kind
        and (kind == "图片" or normalize(r.get("content")) == normalize(content))
    )


def confirmed(db, target, me, kind, content, before, since, timeout=9):
    until = time.monotonic() + timeout
    delay = .15
    while True:
        try:
            after = matches(db.get_messages(target.username, limit=32), me, kind, content)
            if any(float(key[2] or 0) >= since for key in (after - before)):
                return True
        except Exception:
            pass  # Only retry an observation, never the send.
        remaining = until - time.monotonic()
        if remaining <= 0:
            return False
        time.sleep(min(remaining, delay))
        delay = min(1, delay * 1.5)


def deliver(db, me, target, parts, desktop, permitted, remember, progress, stage_changed=None):
    """desktop.prepare returns a final guarded click/key action. No automatic replay after it."""
    if not me:
        raise Stop("不能确认当前账号")
    if not parts:
        raise Stop("没有可提交的内容")
    count = 0
    attempted = False
    stage = "准备"
    try:
        with desktop:
            for kind, value in parts:
                attempted = False
                stage = "定位"
                if stage_changed:
                    stage_changed("定位会话")
                if not permitted():
                    raise Stop("发送已取消或试运行已开启")
                action = desktop.prepare(kind, value)
                stage = "核对草稿"
                before = matches(db.get_messages(target.username, limit=32), me, kind, value)
                if stage_changed:
                    stage_changed("准备提交")
                if not permitted():
                    raise Stop("发送已取消，未提交当前草稿")
                stage = "提交"
                since = time.time() - 3
                attempted = True
                remember(kind, value)
                problem = None
                try:
                    action()
                except Exception as exc:
                    problem = str(exc) if isinstance(exc, Stop) else type(exc).__name__
                stage = "确认"
                if not confirmed(db, target, me, kind, value, before, since):
                    raise Stop((problem or "未查到本账号的新消息") + "，请检查微信，未自动重发")
                count += 1
                attempted = False
                progress(count, len(parts))
        return {"ok": True, "sent": count}
    except Exception as exc:
        why = str(exc) if isinstance(exc, Stop) else type(exc).__name__
        return {"ok": False, "sent": count, "uncertain": attempted,
                "defer": isinstance(exc, Busy) and not attempted and not count,
                "说": f"{stage} · 已确认 {count}/{len(parts)} · {why}"}
