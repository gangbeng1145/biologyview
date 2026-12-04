#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
server.py —— Catalogue of Life 在线分类查询服务

运行环境：Python 3.8+（只用标准库，无需 pip 安装任何东西）
默认监听 8767 端口。

用法：
    python server.py                     # 0.0.0.0:8767
    python server.py --port 8767 --host 0.0.0.0
    python server.py --db ./index/col.db

接口：
    GET /api/meta                              -> 界列表等元信息
    GET /api/children?pid=&q=&page=&size=      -> 下一级子节点（分页）
    GET /api/search?q=&kid=&page=&size=        -> 模糊搜索（必须带 kid）
    GET /api/taxon?id=                         -> 单个节点的完整路径与俗名
"""

import argparse
import json
import mimetypes
import os
import socket
import sqlite3
import sys
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs, unquote

try:
    # 保持控制台本身的编码（Windows 中文环境为 GBK），仅对无法编码的字符做替换，
    # 避免强制 UTF-8 导致 bat 窗口里中文乱码。
    sys.stdout.reconfigure(errors="replace")
    sys.stderr.reconfigure(errors="replace")
except Exception:
    pass

HERE = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(HERE, "index", "col.db")
STATIC_DIR = os.path.join(HERE, "static")
INDEX_HTML = os.path.join(HERE, "index.html")
LANDING_HTML = os.path.join(HERE, "landing.html")
CHANGELOG_HTML = os.path.join(HERE, "changelog.html")

MAX_PAGE_SIZE = 500

# ---------------------------------------------------------------- AI 介绍
# 可用环境变量覆盖：COL_AI_BASE / COL_AI_KEY / COL_AI_MODEL
AI_BASE = os.environ.get("COL_AI_BASE", "https://developer.amd.com.cn/radeon/api/v1")
AI_KEY = os.environ.get(
    "COL_AI_KEY",
    "rc-c8a25cc8ba20eb9c4879e78bfeec7f3f7c10cd2a948d2240")
AI_MODEL = os.environ.get("COL_AI_MODEL", "DeepSeek-V4-Flash")
AI_TIMEOUT = 60

# 系统提示词：点明场景（分类数据库里的物种卡片），要求简短而不失精华
AI_SYSTEM_PROMPT = (
    "你是 Catalogue of Life 分类数据库网站上的物种解说员。"
    "用户正在逐级浏览分类树（界/门/纲/目/科/属/种），点开某个分类单元的「AI 介绍」，"
    "想在一屏之内快速知道它是什么。\n"
    "请用中文写一段简短介绍，务必遵守：\n"
    "1. 2~4 句话，不超过 120 字；\n"
    "2. 第一句直接点明它是什么（俗称、大类、在生物界中的位置）；\n"
    "3. 之后只讲最有辨识度的特征、习性、分布或与人的关系，挑重点，不铺陈；\n"
    "4. 如果是不知名的类群，说明它在分类上的位置即可，绝不编造事实；\n"
    "5. 纯文本，不要标题、列表、编号、Markdown 符号；\n"
    "6. 不要复述用户已经看到的学名全称和完整分类路径。"
)

_ai_cache = {}
_ai_lock = threading.Lock()
AI_CACHE_MAX = 3000

RANK_ZH_AI = {
    "kingdom": "界", "phylum": "门", "class": "纲", "order": "目",
    "family": "科", "genus": "属", "species": "种",
    "subspecies": "亚种", "variety": "变种", "form": "变型",
    "unranked": "未分级",
}


def _ai_prepare(node_id):
    """返回 (row, user_msg)；节点不存在返回 (None, None)"""
    conn = get_db()
    row = conn.execute(
        "SELECT id, name, rank, st FROM node WHERE id = ?", (node_id,)).fetchone()
    if row is None:
        return None, None

    path = _ancestors(conn, node_id)
    rank_zh = RANK_ZH_AI.get(row["rank"], row["rank"])
    user_msg = "分类单元：%s\n等级：%s\n分类路径：%s" % (
        row["name"], rank_zh,
        " > ".join(p["name"] for p in path))
    return row, user_msg


def q_ai(node_id):
    """查节点信息并调用大模型生成介绍，结果带内存缓存"""
    key = str(node_id)
    with _ai_lock:
        hit = _ai_cache.get(key)
    if hit is not None:
        return hit

    row, user_msg = _ai_prepare(node_id)
    if row is None:
        return None

    payload = json.dumps({
        "model": AI_MODEL,
        "messages": [
            {"role": "system", "content": AI_SYSTEM_PROMPT},
            {"role": "user", "content": user_msg},
        ],
        "max_tokens": 400,
        "temperature": 0.6,
    }).encode("utf-8")

    req = urllib.request.Request(AI_BASE + "/chat/completions",
                                 data=payload, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", "Bearer " + AI_KEY)

    t0 = time.time()
    with urllib.request.urlopen(req, timeout=AI_TIMEOUT) as r:
        data = json.loads(r.read().decode("utf-8", "replace"))
    elapsed = time.time() - t0

    text = ""
    try:
        text = data["choices"][0]["message"]["content"].strip()
    except Exception:
        text = ""

    res = {
        "text": text,
        "model": data.get("model", AI_MODEL),
        "elapsed": round(elapsed, 1),
        "name": row["name"],
        "rank": row["rank"],
    }

    with _ai_lock:
        if len(_ai_cache) >= AI_CACHE_MAX:
            _ai_cache.clear()
        _ai_cache[key] = res
    return res


def q_ai_stream(node_id):
    """流式生成介绍，逐块 yield 文本"""
    key = str(node_id)
    with _ai_lock:
        hit = _ai_cache.get(key)
    if hit is not None:
        yield hit["text"]
        return

    row, user_msg = _ai_prepare(node_id)
    if row is None:
        return

    payload = json.dumps({
        "model": AI_MODEL,
        "messages": [
            {"role": "system", "content": AI_SYSTEM_PROMPT},
            {"role": "user", "content": user_msg},
        ],
        "max_tokens": 400,
        "temperature": 0.6,
        "stream": True,
    }).encode("utf-8")

    req = urllib.request.Request(AI_BASE + "/chat/completions",
                                 data=payload, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", "Bearer " + AI_KEY)

    t0 = time.time()
    parts = []
    with urllib.request.urlopen(req, timeout=AI_TIMEOUT) as r:
        for raw in r:
            line = raw.decode("utf-8", "replace").strip()
            if not line or not line.startswith("data:"):
                continue
            body = line[5:].strip()
            if not body or body == "[DONE]":
                continue
            try:
                obj = json.loads(body)
                piece = obj["choices"][0]["delta"].get("content") or ""
            except Exception:
                continue
            if piece:
                parts.append(piece)
                yield piece

    text = "".join(parts).strip()
    if not text:
        return

    res = {
        "text": text,
        "model": AI_MODEL,
        "elapsed": round(time.time() - t0, 1),
        "name": row["name"],
        "rank": row["rank"],
    }
    with _ai_lock:
        if len(_ai_cache) >= AI_CACHE_MAX:
            _ai_cache.clear()
        _ai_cache[key] = res


# ---------------------------------------------------------------- 学名翻译
# 与"AI 介绍"完全独立：只做译名，不写介绍
_TR_CACHE = {}
_TR_LOCK = threading.Lock()
TR_CACHE_MAX = 200000
TR_CACHE_FILE = os.path.join(HERE, "index", "translate_cache.json")
TR_DIRTY = [0]

# 翻译可以用独立的 provider（默认 amd 免费，可选 deepseek 官方）
TR_PROVIDERS = {
    "amd": {
        "base": os.environ.get("COL_TR_BASE", AI_BASE),
        "key": os.environ.get("COL_TR_KEY", AI_KEY),
        "model": os.environ.get("COL_TR_MODEL", "Inkling-2-Mini"),
        "label": "AMD 免费",
    },
    "deepseek": {
        "base": "https://api.deepseek.com/v1",
        "key": os.environ.get(
            "COL_TR_DS_KEY", "sk-71ca5a24f2034c2f8ae0fd2130499d04"),
        "model": "deepseek-chat",
        "label": "DeepSeek 官方",
    },
}
TR_DEFAULT_PROVIDER = os.environ.get("COL_TR_PROVIDER", "deepseek")


def tr_load():
    """启动时载入已翻译的词条"""
    global _TR_CACHE
    try:
        with open(TR_CACHE_FILE, "r", encoding="utf-8") as f:
            data = json.load(f)
        if isinstance(data, dict):
            _TR_CACHE = {k: v for k, v in data.items() if isinstance(v, str)}
            sys.stderr.write("[translate] 载入缓存 %d 条\n" % len(_TR_CACHE))
    except FileNotFoundError:
        pass
    except Exception as e:
        sys.stderr.write("[translate] 缓存载入失败: %r\n" % (e,))


def tr_save():
    """原子写回磁盘，避免重复翻译"""
    tmp = TR_CACHE_FILE + ".tmp"
    try:
        with _TR_LOCK:
            snapshot = dict(_TR_CACHE)
        d = os.path.dirname(TR_CACHE_FILE)
        if d and not os.path.isdir(d):
            os.makedirs(d)
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(snapshot, f, ensure_ascii=False, separators=(",", ":"))
        os.replace(tmp, TR_CACHE_FILE)
    except Exception as e:
        sys.stderr.write("[translate] 缓存写入失败: %r\n" % (e,))

TR_SYSTEM_PROMPT = (
    "你是生物分类学名词的中文译名专家。当前工作环境是一个中英混排的生物分类查询网站："
    "用户看不懂拉丁学名，你的译名会直接替换页面上的学名显示，也会出现在三维星图的节点上。\n"
    "请为输入的每个分类单元给出**学术界通行的中文名称**，严格遵守：\n"
    "1. 译名末尾必须带分类阶元，且必须与给定阶元完全一致：\n"
    "   界→“…界”、门→“…门”、纲→“…纲”、目→“…目”、科→“…科”、属→“…属”；\n"
    "   种（species）及以下不加阶元后缀，直接给物种中文名。\n"
    "2. 绝对不得改变阶元。例如 Chordata（phylum）只能是“脊索动物门”，\n"
    "   不能是“脊索动物”，更不能是“脊椎动物”；Panthera（genus）只能是“豹属”，不能是“豹”。\n"
    "3. 优先采用《中国动物志》《中国植物志》《中国真菌志》等权威资料的中文名。\n"
    "4. 若无通行中文名，按拉丁词根意译，并补上正确的阶元后缀。\n"
    "5. 若给出的是种下等级（subspecies / variety / form 等），译名必须能与上一级种名区分，\n"
    "   例如 Panthera leo leo → 狮子（指名亚种）、Panthera leo melanochaita → 狮子（东非亚种）、\n"
    "   Panthera tigris altaica → 东北虎；绝不能与种名用完全相同的词。\n"
    "6. 译名中**绝不允许出现任何拉丁字母**。遇到没有通行中文名的类群（尤其是病毒域/界/门），\n"
    "   必须把词干按发音音译成汉字，再补阶元后缀，不能直接留拉丁文。\n"
    "   例如：Shotokuvirae（kingdom）→ 肖托库病毒界、Bamfordvirae → 班福德病毒界、\n"
    "   Trapavirae → 特拉帕病毒界、Abadenavirae → 阿巴德纳病毒界、\n"
    "   Heunggongvirae → 香港病毒界、Thermotogati → 热袍菌界。\n"
    "7. 只输出一个 JSON 对象，键为**纯学名**（不要带 (rank) 之类的后缀），值为中文译名，\n"
    "   不要任何解释、不要 Markdown。\n"
    "   示例：{\"Chordata\":\"脊索动物门\",\"Mammalia\":\"哺乳纲\",\"Panthera\":\"豹属\"}"
)

_TR_JSON_RE = None


def _parse_json_obj(text):
    """从模型输出里抠出 JSON 对象"""
    import re
    text = (text or "").strip()
    text = re.sub(r"^```(?:json)?\s*", "", text)
    text = re.sub(r"\s*```$", "", text)
    try:
        obj = json.loads(text)
        if isinstance(obj, dict):
            return obj
    except Exception:
        pass
    m = re.search(r"\{[\s\S]*\}", text)
    if m:
        try:
            obj = json.loads(m.group(0))
            if isinstance(obj, dict):
                return obj
        except Exception:
            pass
    return {}


def _strip_rank_suffix(key):
    """模型有时把键写成 'Chordata (phylum)'，归一化回纯学名"""
    import re
    return re.sub(r"\s*[\(（][^\)）]*[\)）]\s*$", "", key).strip()


def _tr_batch(pairs, provider="amd"):
    """pairs: [(name, rank)] -> {name: 中文}"""
    if not pairs:
        return {}

    prov = TR_PROVIDERS.get(provider) or TR_PROVIDERS["amd"]

    lines = []
    for i, (name, rank) in enumerate(pairs, 1):
        lines.append("%d. %s (%s)" % (i, name, rank or "unranked"))

    user_msg = "请翻译下列 %d 个分类单元：\n%s" % (len(pairs), "\n".join(lines))

    payload = json.dumps({
        "model": prov["model"],
        "messages": [
            {"role": "system", "content": TR_SYSTEM_PROMPT},
            {"role": "user", "content": user_msg},
        ],
        "max_tokens": 1600,
        "temperature": 0.2,
    }).encode("utf-8")

    req = urllib.request.Request(prov["base"] + "/chat/completions",
                                 data=payload, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", "Bearer " + prov["key"])

    with urllib.request.urlopen(req, timeout=AI_TIMEOUT) as r:
        data = json.loads(r.read().decode("utf-8", "replace"))

    text = ""
    try:
        text = data["choices"][0]["message"]["content"]
    except Exception:
        pass
    return _parse_json_obj(text)


def _valid_zh(v):
    """译名必须是非空纯中文（不能残留拉丁字母）"""
    import re
    return (isinstance(v, str) and v.strip()
            and not re.search(r"[A-Za-z]", v))


def q_translate(items, provider="amd"):
    """items: [{"name":..., "rank":...}]  ->  {"map": {name: 中文}, "hit": n, "miss": n}"""
    if provider not in TR_PROVIDERS:
        provider = TR_DEFAULT_PROVIDER
    result = {}
    todo = []

    with _TR_LOCK:
        for it in items:
            name = (it.get("name") or "").strip()
            if not name:
                continue
            # 缓存里有、且是纯中文才算命中；半混（残留拉丁字母）的重新翻
            if name in _TR_CACHE and _valid_zh(_TR_CACHE[name]):
                result[name] = _TR_CACHE[name]
            elif name not in [t[0] for t in todo]:
                todo.append((name, it.get("rank") or ""))

    if todo:
        # 分批，每批 40
        added = 0
        for i in range(0, len(todo), 40):
            chunk = todo[i:i + 40]
            try:
                got = _tr_batch(chunk, provider)
            except Exception:
                got = {}

            # 键可能是 "Chordata (phylum)"，统一成 "Chordata"
            norm = {}
            for k, v in got.items():
                if isinstance(v, str):
                    norm[_strip_rank_suffix(k)] = v
            got = norm

            with _TR_LOCK:
                if len(_TR_CACHE) > TR_CACHE_MAX:
                    _TR_CACHE.clear()
                for name, rank in chunk:
                    zh = got.get(name)
                    if isinstance(zh, str) and zh.strip():
                        zh = zh.strip()
                        result[name] = zh
                        if _TR_CACHE.get(name) != zh:
                            _TR_CACHE[name] = zh
                            added += 1
                    else:
                        result[name] = name          # 失败就回退原名
                        _TR_CACHE[name] = name
        # 有新词条才落盘，下次任何人访问直接命中
        if added:
            tr_save()

    return {"map": result, "total": len(result),
            "cached": len(result) - len(todo)}


# ---------------------------------------------------------------- 中文查询词转英文
TR_QUERY_PROMPT = (
    "你是生物名称翻译助手。用户会输入中文（也可能含中英混排）的生物名称，"
    "请把它翻译成**英文**，用于在生物分类数据库里检索。\n"
    "1. 物种给英文通用名：狮子→Lion、老虎→Tiger、家猫→Domestic cat、"
    "大熊猫→Giant panda、玉米→Maize、酿酒酵母→Baker's yeast。\n"
    "2. 科、属、目等类群给英文的类群名：猫科→Felidae、犬科→Canidae、"
    "豹属→Panthera、食肉目→Carnivora、百合科→Liliaceae；"
    "如果没有通行的英文名，就沿用该类群的科学名拼写。\n"
    "3. 只输出一个 JSON 对象，键是用户原文，值是英文，不要解释、不要 Markdown。\n"
    "   示例：{\"狮子\":\"Lion\",\"猫科\":\"Felidae\"}"
)

_TRQ_CACHE = {}
_TRQ_LOCK = threading.Lock()
TRQ_CACHE_MAX = 5000


def q_translate_query(text, provider="deepseek"):
    """中文查询词 -> 英文查询词。返回 {"en": "...", "cached": bool}"""
    text = (text or "").strip()
    if not text:
        return {"en": "", "cached": False}

    with _TRQ_LOCK:
        hit = _TRQ_CACHE.get(text)
    if hit:
        return {"en": hit, "cached": True}

    prov = TR_PROVIDERS.get(provider) or TR_PROVIDERS[TR_DEFAULT_PROVIDER]
    payload = json.dumps({
        "model": prov["model"],
        "messages": [
            {"role": "system", "content": TR_QUERY_PROMPT},
            {"role": "user", "content": text},
        ],
        "max_tokens": 200,
        "temperature": 0.1,
    }).encode("utf-8")

    req = urllib.request.Request(prov["base"] + "/chat/completions",
                                 data=payload, method="POST")
    req.add_header("Content-Type", "application/json")
    req.add_header("Authorization", "Bearer " + prov["key"])

    en = ""
    try:
        with urllib.request.urlopen(req, timeout=AI_TIMEOUT) as r:
            data = json.loads(r.read().decode("utf-8", "replace"))
        raw = ""
        try:
            raw = data["choices"][0]["message"]["content"]
        except Exception:
            raw = ""
        obj = _parse_json_obj(raw)
        for k, v in obj.items():
            if isinstance(v, str) and v.strip():
                en = v.strip()
                break
        if not en:
            # 模型没按 JSON 返回时，直接把一行非空文本当英文
            line = (raw or "").strip().splitlines()
            for ln in line:
                ln = ln.strip().strip('"').strip()
                if ln and not re_zh(ln):
                    en = ln
                    break
    except Exception:
        en = ""

    if en:
        with _TRQ_LOCK:
            if len(_TRQ_CACHE) > TRQ_CACHE_MAX:
                _TRQ_CACHE.clear()
            _TRQ_CACHE[text] = en
    return {"en": en, "cached": False}


def re_zh(s):
    """是否含中文"""
    for ch in s:
        if "\u4e00" <= ch <= "\u9fff":
            return True
    return False


# ---------------------------------------------------------------- 近亲查看
MAX_KIN = 2000          # 属模式收集上限（全部物种，分页展示）
MAX_GROUPS = 20         # 科模式下每页展示的属数
MAX_ITEMS = 4           # 科模式下每个属最多展示的种数
PAGE_SPECIES = 80       # 属模式每页节点数
PAGE_GENERA = 20        # 科模式每页属数

# 只把真正的分类单元算作"属内生物"，排除 BOLD OTU / 异名 / 杂项
KIN_RANKS = ("species", "subspecies", "variety", "form",
             "subvariety", "proles", "subform", "aberration", "lusus", "morph")
KIN_RANK_SQL = "(" + ",".join("'%s'" % r for r in KIN_RANKS) + ")"


def _kin_items(conn, genus_id):
    """取属下的真实物种（优先 accepted）"""
    rows = conn.execute(
        "SELECT id, name FROM node WHERE pid = ? AND st = 'accepted' "
        "AND rank IN " + KIN_RANK_SQL + " ORDER BY name", (genus_id,)).fetchall()
    if not rows:
        # 全是异名/未定级时退化为不过滤，至少别显示空图
        rows = conn.execute(
            "SELECT id, name FROM node WHERE pid = ? ORDER BY name", (genus_id,)).fetchall()
    return [{"id": r["id"], "name": r["name"]} for r in rows]


def _walk_up(conn, row, target_rank, max_up=12):
    """从 row 沿父链向上找第一个指定 rank 的祖先"""
    cur = row
    for _ in range(max_up):
        if cur is None:
            return None
        if cur["rank"] == target_rank:
            return cur
        if not cur["pid"]:
            return None
        cur = conn.execute(
            "SELECT id, pid, name, rank FROM node WHERE id = ?",
            (cur["pid"],)).fetchone()
    return None


def _genus_result(genus, species, node_id, page=1):
    total = len(species)
    pages = max(1, (total + PAGE_SPECIES - 1) // PAGE_SPECIES)
    page = max(1, min(page, pages))
    start = (page - 1) * PAGE_SPECIES
    items = list(species[start:start + PAGE_SPECIES])

    # 选中的种若不在本页，补进来（保证高亮不丢）
    if node_id and not any(it["id"] == node_id for it in items):
        for it in species:
            if it["id"] == node_id:
                items.append(it)
                break

    return {
        "mode": "genus",
        "center": {"id": genus["id"], "name": genus["name"], "rank": "genus"},
        "selected": node_id,
        "total": total,
        "page": page,
        "pages": pages,
        "page_size": PAGE_SPECIES,
        "total_groups": 1,
        "truncated": False,
        "groups": [{"id": genus["id"], "name": genus["name"], "items": items}],
    }


def _family_result(conn, family, node_id, page=1):
    genera = conn.execute(
        "SELECT id, name FROM node WHERE pid = ? ORDER BY name",
        (family["id"],)).fetchall()

    all_groups = []
    total_species = 0
    for g in genera:
        items = _kin_items(conn, g["id"])
        if not items:
            continue
        all_groups.append({"id": g["id"], "name": g["name"], "items": items})
        total_species += len(items)

    # 轮转展开：第 0 轮每属取第 1 个种，第 1 轮取第 2 个……
    # 这样每一页都能覆盖尽可能多的属（视觉上铺得开），同时不漏种
    flat = []
    round_idx = 0
    while len(flat) < total_species:
        added = False
        for g in all_groups:
            if len(g["items"]) > round_idx:
                flat.append((g["id"], g["name"], g["items"][round_idx]))
                added = True
        if not added:
            break
        round_idx += 1

    total = len(flat)
    pages = max(1, (total + PAGE_SPECIES - 1) // PAGE_SPECIES)
    page = max(1, min(page, pages))
    start = (page - 1) * PAGE_SPECIES
    window = flat[start:start + PAGE_SPECIES]

    # 选中的种如果不在本页，替换本页最后一项，保证总能看到它
    if node_id:
        if not any(it["id"] == node_id for _, _, it in window):
            for gid, gname, it in flat:
                if it["id"] == node_id:
                    if window:
                        window[-1] = (gid, gname, it)
                    else:
                        window = [(gid, gname, it)]
                    break

    # 按属分组
    groups = []
    index = {}
    for gid, gname, it in window:
        if gid not in index:
            index[gid] = {"id": gid, "name": gname, "items": []}
            groups.append(index[gid])
        index[gid]["items"].append(it)

    return {
        "mode": "family",
        "center": {"id": family["id"], "name": family["name"], "rank": "family"},
        "selected": node_id,
        "total": total,
        "page": page,
        "pages": pages,
        "page_size": PAGE_SPECIES,
        "total_groups": len(all_groups),
        "truncated": False,
        "groups": groups,
    }


def _find_family(conn, genus):
    cur = conn.execute(
        "SELECT id, pid, name, rank FROM node WHERE id = ?",
        (genus["pid"],)).fetchone() if genus["pid"] else None
    for _ in range(12):
        if cur is None:
            return None
        if cur["rank"] == "family":
            return cur
        if not cur["pid"]:
            return None
        cur = conn.execute(
            "SELECT id, pid, name, rank FROM node WHERE id = ?",
            (cur["pid"],)).fetchone()
    return None


def q_kinship(node_id, force_mode=None, page=1):
    """
    返回"近亲查看"所需的树（分页）。
      force_mode: None/"auto" 自动判断
                  "genus"  强制属模式（属 -> 种）
                  "family" 强制科模式（科 -> 各属 -> 各种）
      page: 1 起，节点/属太多时翻页
    """
    conn = get_db()
    row = conn.execute(
        "SELECT id, pid, name, rank FROM node WHERE id = ?",
        (node_id,)).fetchone()
    if row is None:
        return None

    genus = _walk_up(conn, row, "genus")
    if genus is None:
        return {"error": "无法定位该分类单元所属的属"}

    species = _kin_items(conn, genus["id"])
    if len(species) > MAX_KIN:
        species = species[:MAX_KIN]

    if force_mode == "family":
        use_family = True
    elif force_mode == "genus":
        use_family = False
    else:
        use_family = not (len(species) >= 2 or row["id"] == genus["id"])

    if not use_family:
        return _genus_result(genus, species, node_id, page)

    family = _find_family(conn, genus)
    if family is None:
        # 没有科可翻，退回属模式
        return _genus_result(genus, species, node_id, page)

    return _family_result(conn, family, node_id, page)


# 排序权重：越靠前越"像"用户想找的东西
RANK_W = """
CASE rank
    WHEN 'species'      THEN 0
    WHEN 'subspecies'   THEN 1
    WHEN 'variety'      THEN 2
    WHEN 'form'         THEN 3
    WHEN 'genus'        THEN 4
    WHEN 'family'       THEN 5
    WHEN 'order'        THEN 6
    WHEN 'class'        THEN 7
    WHEN 'phylum'       THEN 8
    WHEN 'kingdom'      THEN 9
    ELSE 10
END
"""

_local = threading.local()


def get_db():
    """每个线程复用一个连接"""
    conn = getattr(_local, "conn", None)
    if conn is None:
        conn = sqlite3.connect(DB_PATH, check_same_thread=False)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA query_only = ON")
        conn.execute("PRAGMA cache_size = -65536")
        _local.conn = conn
    return conn


def db_ready():
    return os.path.exists(DB_PATH)


# ---------------------------------------------------------------- 查询逻辑

_meta_cache = None


def q_meta():
    global _meta_cache
    if _meta_cache is not None:
        return _meta_cache
    conn = get_db()
    try:
        rows = conn.execute(
            "SELECT id, name, n FROM node WHERE rank = 'kingdom' "
            "ORDER BY n DESC, name").fetchall()
    except sqlite3.OperationalError:
        rows = []
    total = 0
    built = ""
    try:
        total = conn.execute("SELECT COUNT(*) FROM node").fetchone()[0]
        row = conn.execute("SELECT val FROM meta WHERE key='built_at'").fetchone()
        if row:
            built = row[0]
    except sqlite3.OperationalError:
        pass
    _meta_cache = {
        "kingdoms": [{"id": r["id"], "name": r["name"], "count": r["n"]} for r in rows],
        "total": total,
        "built_at": built,
    }
    return _meta_cache


def q_children(pid, q, page, size):
    conn = get_db()
    where = "pid = ?"
    args = [pid]
    if q:
        where += " AND name LIKE ?"
        args.append("%" + q + "%")

    total = conn.execute("SELECT COUNT(*) FROM node WHERE " + where, args).fetchone()[0]
    offset = (page - 1) * size
    rows = conn.execute(
        "SELECT id, name, rank, n, st FROM node WHERE " + where +
        " ORDER BY name LIMIT ? OFFSET ?", args + [size, offset]).fetchall()
    return {
        "total": total,
        "page": page,
        "size": size,
        "items": [{"id": r["id"], "name": r["name"], "rank": r["rank"],
                   "n": r["n"], "st": r["st"]} for r in rows],
    }


def _ancestors(conn, node_id):
    """返回从根到该节点的路径 [{id,name,rank}]"""
    rows = conn.execute(
        "WITH RECURSIVE up(id, pid, name, rank, d) AS ("
        "  SELECT id, pid, name, rank, 0 FROM node WHERE id = ?"
        "  UNION ALL"
        "  SELECT n.id, n.pid, n.name, n.rank, up.d + 1"
        "  FROM node n JOIN up ON n.id = up.pid"
        ") SELECT id, name, rank, d FROM up ORDER BY d DESC",
        (node_id,)).fetchall()
    return [{"id": r["id"], "name": r["name"], "rank": r["rank"]} for r in rows]


# ---------------------------------------------------------------- 搜索
# 学名 + 俗名（英文 / 中文 / 其他语言）混合检索
#
# score: 0 学名完全等于 / 1 俗名完全等于 / 2 学名前缀 / 3 俗名前缀
#        4 学名包含     / 5 俗名包含
SEARCH_SQL = (
    "SELECT id, name, rank, st, auth, n, "
    "       MIN(score) AS score, "
    "       MIN(CASE WHEN src = 1 THEN "
    "                (CASE WHEN vlang IN ('eng','zho','cmn','chi') THEN 'A' ELSE 'B' END)"
    "                || char(1) || vname || char(1) || vlang END) AS vbest "
    "FROM ("
    "  SELECT id, name, rank, st, auth, n, 0 AS src, NULL AS vname, NULL AS vlang, "
    "         CASE WHEN lower(name) = lower(?) THEN 0 "
    "              WHEN name LIKE ? THEN 2 ELSE 4 END AS score "
    "  FROM node WHERE k = ? AND name LIKE ? "
    "  UNION ALL "
    "  SELECT n.id, n.name, n.rank, n.st, n.auth, n.n, 1 AS src, v.name, v.lang, "
    "         CASE WHEN lower(v.name) = lower(?) THEN 1 "
    "              WHEN v.name LIKE ? THEN 3 ELSE 5 END AS score "
    "  FROM vsearch v JOIN node n ON n.id = v.nid "
    "  WHERE v.kid = ? AND v.name LIKE ?"
    ") GROUP BY id "
    "ORDER BY score, length(name), " + RANK_W + ", name "
    "LIMIT ? OFFSET ?"
)

# 索引里没有 vsearch 表时的降级方案（只搜学名）
SEARCH_SQL_PLAIN = (
    "SELECT id, name, rank, st, auth, n FROM node "
    "WHERE k = ? AND name LIKE ? "
    "ORDER BY CASE WHEN lower(name) = lower(?) THEN 0 "
    "              WHEN name LIKE ? THEN 1 ELSE 2 END, "
    "         length(name), " + RANK_W + ", name "
    "LIMIT ? OFFSET ?"
)

_vsearch_ok = None


def _has_vsearch(conn):
    global _vsearch_ok
    if _vsearch_ok is None:
        try:
            conn.execute("SELECT 1 FROM vsearch LIMIT 1").fetchone()
            _vsearch_ok = True
        except sqlite3.OperationalError:
            _vsearch_ok = False
    return _vsearch_ok


def q_search(q, kid, page, size):
    conn = get_db()
    like = "%" + q + "%"
    prefix = q + "%"
    offset = (page - 1) * size

    if _has_vsearch(conn):
        rows = conn.execute(SEARCH_SQL, (
            q, prefix, kid, like,       # 学名
            q, prefix, kid, like,       # 俗名
            size + 1, offset,
        )).fetchall()
        has_more = len(rows) > size
        rows = rows[:size]
        items = []
        for r in rows:
            it = {
                "id": r["id"],
                "name": r["name"],
                "rank": r["rank"],
                "st": r["st"],
                "auth": r["auth"] or "",
                "n": r["n"],
                "path": _ancestors(conn, r["id"]),
            }
            vb = r["vbest"]
            if vb:
                parts = vb.split("\x01")
                if len(parts) >= 3:
                    it["vname"] = parts[1]
                    it["vlang"] = parts[2]
            items.append(it)
        return {"items": items, "page": page, "size": size, "has_more": has_more}

    # 降级：仅学名
    rows = conn.execute(SEARCH_SQL_PLAIN,
                        (kid, like, q, prefix, size + 1, offset)).fetchall()
    has_more = len(rows) > size
    rows = rows[:size]
    items = []
    for r in rows:
        items.append({
            "id": r["id"],
            "name": r["name"],
            "rank": r["rank"],
            "st": r["st"],
            "auth": r["auth"] or "",
            "n": r["n"],
            "path": _ancestors(conn, r["id"]),
        })
    return {"items": items, "page": page, "size": size, "has_more": has_more}


def q_taxon(node_id):
    conn = get_db()
    row = conn.execute(
        "SELECT id, name, rank, st, auth, tid, n FROM node WHERE id = ?",
        (node_id,)).fetchone()
    if row is None:
        return None

    path = _ancestors(conn, node_id)

    names = []
    if row["tid"]:
        try:
            names = conn.execute(
                "SELECT name, lang FROM vname WHERE tid = ? LIMIT 40",
                (row["tid"],)).fetchall()
        except sqlite3.OperationalError:
            names = []

    return {
        "id": row["id"],
        "name": row["name"],
        "rank": row["rank"],
        "st": row["st"],
        "auth": row["auth"] or "",
        "tid": row["tid"] or "",
        "n": row["n"],
        "path": path,
        "vernacular": [{"name": r["name"], "lang": r["lang"] or ""} for r in names],
    }


# ---------------------------------------------------------------- HTTP 层

class Handler(BaseHTTPRequestHandler):
    server_version = "COLQuery/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))

    # ---- 工具
    def _send(self, code, body, ctype):
        if isinstance(body, str):
            body = body.encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store" if ctype.startswith("application/json")
                         else "no-cache")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False), "application/json; charset=utf-8")

    def _err(self, code, msg):
        self._json({"error": msg}, code)

    def _file(self, path, ctype=None):
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            self._err(404, "文件不存在")
            return
        if ctype is None:
            ctype = mimetypes.guess_type(path)[0] or "application/octet-stream"
            if ctype.startswith("text/") or ctype in ("application/javascript",):
                ctype += "; charset=utf-8"
        self._send(200, data, ctype)

    def _int(self, params, key, default, lo, hi):
        try:
            v = int(params.get(key, [default])[0])
        except (TypeError, ValueError):
            v = default
        return max(lo, min(hi, v))

    # ---- 路由
    def do_GET(self):
        u = urlparse(self.path)
        path = unquote(u.path)
        params = parse_qs(u.query)

        try:
            if path.startswith("/api/"):
                self.handle_api(path, params)
            elif path == "/":
                self._file(LANDING_HTML, "text/html; charset=utf-8")
            elif path in ("/changelog", "/changelog/", "/updates"):
                self._file(CHANGELOG_HTML, "text/html; charset=utf-8")
            elif path in ("/app", "/app/", "/index.html"):
                self._file(INDEX_HTML, "text/html; charset=utf-8")
            elif path == "/favicon.ico":
                logo = os.path.join(STATIC_DIR, "logo.png")
                if not os.path.exists(logo):
                    logo = os.path.join(HERE, "data", "logo.png")
                if os.path.exists(logo):
                    self._file(logo, "image/png")
                else:
                    self._send(204, b"", "image/png")
            elif path.startswith("/static/"):
                self.serve_static(path[len("/static/"):])
            else:
                self._err(404, "未找到")
        except BrokenPipeError:
            pass
        except Exception as e:
            sys.stderr.write("ERROR %s: %r\n" % (self.path, e))
            try:
                self._err(500, "服务器内部错误: %s" % e)
            except Exception:
                pass

    def serve_static(self, rel):
        # 防目录穿越
        rel = rel.replace("\\", "/")
        if ".." in rel.split("/") or rel.startswith("/"):
            self._err(403, "非法路径")
            return
        full = os.path.normpath(os.path.join(STATIC_DIR, rel))
        if not full.startswith(os.path.normpath(STATIC_DIR)):
            self._err(403, "非法路径")
            return
        self._file(full)

    def handle_api(self, path, params):
        if not db_ready():
            self._err(503, "索引尚未构建，请先在服务器上运行 build_index.py")
            return

        if path == "/api/meta":
            self._json(q_meta())
            return

        if path == "/api/children":
            pid = self._int(params, "pid", 0, 0, 2 ** 31)
            q = (params.get("q", [""])[0] or "").strip()
            page = self._int(params, "page", 1, 1, 100000)
            size = self._int(params, "size", 100, 1, MAX_PAGE_SIZE)
            self._json(q_children(pid, q, page, size))
            return

        if path == "/api/search":
            q = (params.get("q", [""])[0] or "").strip()
            kid = (params.get("kid", [""])[0] or "").strip()
            if not kid:
                self._err(400, "请先选择界（缺少 kid 参数）")
                return
            if not q:
                self._err(400, "请输入搜索关键词")
                return
            if len(q) > 200:
                self._err(400, "关键词过长")
                return
            try:
                kid_i = int(kid)
            except ValueError:
                self._err(400, "kid 参数非法")
                return
            page = self._int(params, "page", 1, 1, 100000)
            size = self._int(params, "size", 50, 1, MAX_PAGE_SIZE)
            self._json(q_search(q, kid_i, page, size))
            return

        if path == "/api/taxon":
            tid = (params.get("id", [""])[0] or "").strip()
            try:
                node_id = int(tid)
            except ValueError:
                self._err(400, "id 参数非法")
                return
            res = q_taxon(node_id)
            if res is None:
                self._err(404, "未找到该节点")
            else:
                self._json(res)
            return

        if path == "/api/ai":
            tid = (params.get("id", [""])[0] or "").strip()
            try:
                node_id = int(tid)
            except ValueError:
                self._err(400, "id 参数非法")
                return
            if (params.get("stream", [""])[0] == "1"):
                self._stream_ai(node_id)
                return
            try:
                res = q_ai(node_id)
            except urllib.error.HTTPError as e:
                detail = ""
                try:
                    detail = e.read().decode("utf-8", "replace")[:300]
                except Exception:
                    pass
                self._err(502, "AI 接口错误 %s：%s" % (e.code, detail))
                return
            except Exception as e:
                self._err(502, "AI 请求失败：%s" % e)
                return
            if res is None:
                self._err(404, "未找到该节点")
                return
            self._json(res)
            return

        if path == "/api/kinship":
            tid = (params.get("id", [""])[0] or "").strip()
            try:
                node_id = int(tid)
            except ValueError:
                self._err(400, "id 参数非法")
                return
            fm = (params.get("mode", [""])[0] or "").strip()
            if fm not in ("genus", "family"):
                fm = None
            try:
                pg = int((params.get("page", ["1"])[0] or "1"))
            except ValueError:
                pg = 1
            try:
                res = q_kinship(node_id, fm, pg)
            except Exception as e:
                self._err(500, "查询失败：%s" % e)
                return
            if res is None:
                self._err(404, "未找到该节点")
            elif res.get("error"):
                self._err(400, res["error"])
            else:
                self._json(res)
            return

        if path == "/api/translate-query":
            text = (params.get("q", [""])[0] or "").strip()
            prov = (params.get("provider", [""])[0] or TR_DEFAULT_PROVIDER).strip()
            if not text:
                self._err(400, "缺少 q 参数")
                return
            try:
                self._json(q_translate_query(text, prov))
            except Exception as e:
                self._err(502, "翻译查询词失败：%s" % e)
            return

        if path == "/api/translate":
            raw = (params.get("items", [""])[0] or "").strip()
            prov = (params.get("provider", [""])[0] or TR_DEFAULT_PROVIDER).strip()
            if not raw:
                self._err(400, "缺少 items 参数")
                return
            try:
                items = json.loads(raw)
                if not isinstance(items, list):
                    raise ValueError("not list")
            except Exception:
                self._err(400, "items 参数不是合法 JSON 数组")
                return
            if len(items) > 80:
                items = items[:80]
            try:
                res = q_translate(items, prov)
                res["provider"] = prov if prov in TR_PROVIDERS else TR_DEFAULT_PROVIDER
                self._json(res)
            except Exception as e:
                self._err(502, "翻译失败：%s" % e)
            return

        self._err(404, "未知接口")

    def _stream_ai(self, node_id):
        """SSE 风格的分块流式输出（chunked）"""
        row, _ = _ai_prepare(node_id)
        if row is None:
            self._err(404, "未找到该节点")
            return

        self.send_response(200)
        self.send_header("Content-Type", "text/plain; charset=utf-8")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Accel-Buffering", "no")
        self.end_headers()

        try:
            for piece in q_ai_stream(node_id):
                data = piece.encode("utf-8")
                if not data:
                    continue
                self.wfile.write(("%X\r\n" % len(data)).encode("ascii") + data + b"\r\n")
                self.wfile.flush()
        except Exception as e:
            msg = ("\n[生成中断] " + str(e)).encode("utf-8")
            try:
                self.wfile.write(("%X\r\n" % len(msg)).encode("ascii") + msg + b"\r\n")
                self.wfile.flush()
            except Exception:
                pass
        finally:
            try:
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
            except Exception:
                pass


class Server(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    global DB_PATH

    ap = argparse.ArgumentParser(description="Catalogue of Life 在线查询服务")
    ap.add_argument("--host", default="0.0.0.0")
    ap.add_argument("--port", type=int, default=8767)
    ap.add_argument("--db", default=DB_PATH)
    args = ap.parse_args()

    DB_PATH = os.path.abspath(args.db)
    tr_load()

    print("=" * 60)
    print(" Catalogue of Life 在线分类查询服务")
    print("=" * 60)
    print(" 数据索引 : %s" % DB_PATH)
    if not db_ready():
        print(" [警告] 索引文件不存在！")
        print("        请先执行： python build_index.py")
    else:
        mb = os.path.getsize(DB_PATH) / 1024.0 / 1024.0
        print(" 索引大小 : %.0f MB" % mb)
        try:
            m = q_meta()
            print(" 数据规模 : %d 个界 / %s 个分类节点" % (
                len(m["kingdoms"]), format(m["total"], ",")))
            print(" 索引构建 : %s" % (m["built_at"] or "未知"))
        except Exception as e:
            print(" [警告] 索引读取失败：%r" % (e,))
    print(" 监听地址 : http://%s:%d" % (args.host, args.port))

    # 打印本机可访问地址，方便同局域网使用
    try:
        hostname = socket.gethostname()
        for ip in socket.gethostbyname_ex(hostname)[2]:
            if not ip.startswith("127."):
                print(" 局域网   : http://%s:%d" % (ip, args.port))
    except Exception:
        pass
    print("-" * 60)
    print(" 按 Ctrl+C 停止服务")

    try:
        httpd = Server((args.host, args.port), Handler)
    except OSError as e:
        print()
        print("[错误] 无法监听 %s:%d —— %s" % (args.host, args.port, e))
        print("       端口可能已被占用。可换个端口：")
        print("       python server.py --port 8768")
        sys.exit(1)

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
