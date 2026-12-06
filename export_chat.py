# -*- coding: utf-8 -*-
"""
导出 DSH 会话内容 → POST 到网站 /api/chat-upload

用法：
  python export_chat.py                  # 自动找最新会话，增量上传到本地 8770
  python export_chat.py --full           # 强制全量
  python export_chat.py --url https://bl.gber.cc.cd
  python export_chat.py --out chat.json  # 只生成本地文件，不上传
  python export_chat.py --session <id>   # 指定会话 id

规则：
  - 只取 user/message（source.kind == "user"）和 assistant/message 里的 text 块
  - reasoning / tool-call / tool-result 全部丢弃
  - 轮数 = assistant 消息里的最大 turn
  - 服务端已有 lastSeq 时只传新增（delta）；服务端为空或不连续时全量
"""
import argparse
import io
import json
import os
import sys
import time
import urllib.request
import urllib.error

try:
    import zstandard as zstd
except ImportError:
    sys.stderr.write("需要 zstandard：pip install zstandard\n")
    sys.exit(2)

SESS_ROOT = r"C:\Users\gangbeng\.dsh\sessions"
DEFAULT_OUT = r"D:\Desktop\py\chat_export.json"
DEFAULT_TOKEN = os.environ.get("COL_CHAT_TOKEN", "col-chat-2026")
MAX_TEXT = 1500          # 单条消息截断长度
MAX_MESSAGES = 3000      # 最多保留多少条（正常不会触发）


def newest_session(root=SESS_ROOT):
    best = None
    for dirpath, dirs, files in os.walk(root):
        if "session.v4.jsonl.zstd" in files:
            p = os.path.join(dirpath, "session.v4.jsonl.zstd")
            m = os.path.getmtime(p)
            if best is None or m > best[0]:
                best = (m, p)
    return best[1] if best else None


def find_session_by_id(sid, root=SESS_ROOT):
    for dirpath, dirs, files in os.walk(root):
        if os.path.basename(dirpath) == sid and "session.v4.jsonl.zstd" in files:
            return os.path.join(dirpath, "session.v4.jsonl.zstd")
    return None


def extract(path):
    """返回 (messages, turns, session_id, seq_last)"""
    dctx = zstd.ZstdDecompressor()
    messages = []
    turns = 0
    sid = ""
    seq_last = 0
    with io.open(path, "rb") as f:
        with dctx.stream_reader(f) as r:
            for raw in io.TextIOWrapper(r, encoding="utf-8"):
                raw = raw.strip()
                if not raw:
                    continue
                try:
                    o = json.loads(raw)
                except Exception:
                    continue
                t = o.get("type")
                seq = o.get("seq") or 0
                if t == "session":
                    sid = o.get("id") or ""
                    continue
                if t == "user/message":
                    d = o.get("data") or {}
                    src = (d.get("source") or {}).get("kind")
                    if src != "user":
                        continue
                    parts = [b.get("text", "") for b in (d.get("content") or [])
                             if b.get("type") == "text"]
                    text = "\n".join(x for x in parts if x).strip()
                    if not text:
                        continue
                    messages.append({
                        "seq": seq,
                        "role": "user",
                        "turn": turns + 1,
                        "time": o.get("time") or 0,
                        "text": text[:MAX_TEXT],
                    })
                    seq_last = max(seq_last, seq)
                elif t == "assistant/message":
                    d = o.get("data") or {}
                    msg = d.get("message") or {}
                    tn = d.get("turn") or 0
                    parts = [b.get("text", "") for b in (msg.get("content") or [])
                             if b.get("type") == "text"]
                    text = "\n".join(x for x in parts if x).strip()
                    if tn > turns:
                        turns = tn
                    if not text:
                        seq_last = max(seq_last, seq)
                        continue
                    messages.append({
                        "seq": seq,
                        "role": "assistant",
                        "turn": tn,
                        "time": o.get("time") or 0,
                        "text": text[:MAX_TEXT],
                    })
                    seq_last = max(seq_last, seq)
    if len(messages) > MAX_MESSAGES:
        messages = messages[-MAX_MESSAGES:]
    if not turns:
        turns = sum(1 for m in messages if m["role"] == "user")
    if not turns:
        turns = sum(1 for m in messages if m["role"] == "user")
    return messages, turns, sid, seq_last


def http_json(url, payload=None, method="GET", timeout=20):
    data = None
    headers = {"User-Agent": "col-chat-export/1.0"}
    if payload is not None:
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        headers["Content-Type"] = "application/json; charset=utf-8"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--session", help="会话 id 或 zstd 文件路径")
    ap.add_argument("--out", default=DEFAULT_OUT, help="本地导出文件")
    ap.add_argument("--url", default=os.environ.get("COL_SITE", "http://127.0.0.1:8770"))
    ap.add_argument("--token", default=DEFAULT_TOKEN)
    ap.add_argument("--full", action="store_true", help="强制全量上传")
    ap.add_argument("--no-upload", action="store_true", help="只生成本地文件")
    args = ap.parse_args()

    if args.session:
        p = args.session
        if not p.endswith(".zstd"):
            p = find_session_by_id(args.session)
            if not p:
                sys.stderr.write("找不到会话：%s\n" % args.session)
                return 1
    else:
        p = newest_session()
        if not p:
            sys.stderr.write("找不到任何会话文件\n")
            return 1

    print("会话文件:", p)
    messages, turns, sid, seq_last = extract(p)
    doc = {
        "session": sid,
        "turns": turns,
        "messages": messages,
        "count": len(messages),
        "lastSeq": seq_last,
        "updated": int(time.time()),
    }
    with io.open(args.out, "w", encoding="utf-8", newline="\n") as f:
        json.dump(doc, f, ensure_ascii=False, indent=1)
    print("导出 %d 条消息 / %d 轮 / lastSeq=%d -> %s"
          % (len(messages), turns, seq_last, args.out))

    if args.no_upload:
        return 0

    base = args.url.rstrip("/")
    try:
        meta = http_json(base + "/api/chat?meta=1", timeout=15)
    except Exception as e:
        sys.stderr.write("取服务端状态失败（%s），跳过上传\n" % e)
        return 0
    srv_seq = int(meta.get("lastSeq") or 0)
    if (not args.full) and srv_seq and srv_seq >= seq_last:
        print("服务端已是最新（lastSeq=%d），无需上传" % srv_seq)
        return 0

    if args.full or not srv_seq:
        payload = {"mode": "full", "session": sid, "turns": turns,
                   "lastSeq": seq_last, "messages": messages}
        print("全量上传 %d 条" % len(messages))
    else:
        delta = [m for m in messages if m["seq"] > srv_seq]
        if not delta:
            print("没有新增消息（srv=%d local=%d）" % (srv_seq, seq_last))
            return 0
        payload = {"mode": "delta", "session": sid, "turns": turns,
                   "lastSeq": seq_last, "messages": delta}
        print("增量上传 %d 条（自 seq>%d）" % (len(delta), srv_seq))

    payload["token"] = args.token
    try:
        res = http_json(base + "/api/chat-upload", payload, method="POST", timeout=60)
        print("上传结果:", json.dumps(res, ensure_ascii=False))
    except urllib.error.HTTPError as e:
        sys.stderr.write("上传失败 HTTP %s: %s\n" % (e.code, e.read()[:300]))
        return 1
    except Exception as e:
        sys.stderr.write("上传失败: %s\n" % e)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
