# -*- coding: utf-8 -*-
"""
build_index.py —— 从 Catalogue of Life (COLDP) 数据集构建在线查询索引

用法:
    python build_index.py                       # 默认读 ./data，写 ./index/col.db
    python build_index.py --data D:\\data --out D:\\index\\col.db
    python build_index.py --skip-vernacular     # 跳过俗名表（更快）
    python build_index.py --force               # 覆盖已存在的索引

只依赖 Python 3.8+ 标准库，不需要任何第三方包。
"""

import argparse
import os
import sqlite3
import sys
import time

# ---------------------------------------------------------------- 输出工具

def _fix_console():
    # 保持控制台自身编码（Windows 下通常为 GBK），只做无法编码字符的容错替换
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(errors="replace")
        except Exception:
            pass

_fix_console()


def log(msg):
    sys.stderr.write("[%s] %s\n" % (time.strftime("%H:%M:%S"), msg))
    sys.stderr.flush()


# ---------------------------------------------------------------- 常量

# 上层等级（不进入"叶子"层）
HIGHER_RANKS = {
    "kingdom", "subkingdom", "infrakingdom", "realm", "domain",
    "phylum", "subphylum", "infraphylum", "parvphylum",
    "class", "subclass", "superclass", "infraclass", "gigaclass", "megaclass",
    "subterclass",
    "order", "suborder", "superorder", "infraorder", "parvorder", "nanorder",
    "family", "subfamily", "infrafamily", "epifamily",
    "tribe", "subtribe", "supertribe", "infratribe",
    "genus", "subgenus", "supergenus",
    "section botany", "section zoology", "subsection botany", "subsection zoology",
    "series zoology",
}

# 树中固定的 7 级
LEVELS = ("kingdom", "phylum", "class", "order", "family", "genus")

# 等级中文名
RANK_ZH = {
    "kingdom": "界", "phylum": "门", "class": "纲", "order": "目",
    "family": "科", "genus": "属", "species": "种",
    "subspecies": "亚种", "variety": "变种", "form": "变型",
    "unranked": "未分级", "subgenus": "亚属", "subfamily": "亚科",
}

# NameUsage.tsv 里要用的列
COLS = {
    "id": "col:ID",
    "status": "col:status",
    "name": "col:scientificName",
    "author": "col:authorship",
    "rank": "col:rank",
    "kingdom": "col:kingdom",
    "phylum": "col:phylum",
    "klass": "col:class",
    "order": "col:order",
    "family": "col:family",
    "genus": "col:genus",
}

BATCH = 50000


# ---------------------------------------------------------------- 索引构建

def build(nameusage_path, vernacular_path, out_path, skip_vernacular=False):
    """构建 SQLite 索引"""
    if os.path.exists(out_path):
        os.remove(out_path)

    conn = sqlite3.connect(out_path)
    conn.execute("PRAGMA journal_mode = OFF")
    conn.execute("PRAGMA synchronous = OFF")
    conn.execute("PRAGMA temp_store = MEMORY")
    conn.execute("PRAGMA cache_size = -262144")   # ~256MB
    conn.execute("""
        CREATE TABLE node (
            id     INTEGER PRIMARY KEY,
            pid    INTEGER NOT NULL,
            name   TEXT    NOT NULL,
            rank   TEXT    NOT NULL,
            k      INTEGER NOT NULL,
            tid    TEXT,
            auth   TEXT,
            st     TEXT
        )
    """)

    log("读取 %s" % nameusage_path)
    f = open(nameusage_path, "r", encoding="utf-8", errors="replace", newline="")
    header = f.readline().rstrip("\r\n").split("\t")
    col = {}
    for key, tsv_name in COLS.items():
        try:
            col[key] = header.index(tsv_name)
        except ValueError:
            raise SystemExit("表头缺少列: %s" % tsv_name)
    log("表头解析完成，共 %d 列" % len(header))

    I_ID = col["id"]
    I_ST = col["status"]
    I_NAME = col["name"]
    I_AUTH = col["author"]
    I_RANK = col["rank"]
    I_KS = (col["kingdom"], col["phylum"], col["klass"],
            col["order"], col["family"], col["genus"])
    I_MAX = max(I_KS + (I_AUTH, I_RANK, I_ID, I_ST, I_NAME))

    ids = {}            # (pid, name) -> node_id
    next_id = [1]       # 节点 id 从 1 开始，0 表示根
    pending = []

    ins = conn.execute
    n_row = 0
    n_node = 0
    skipped = 0
    t0 = time.time()

    def new_node(pid, name, rank, k, tid, auth, st):
        key = (pid, name)
        nid = ids.get(key)
        if nid is not None:
            return nid
        nid = next_id[0]
        next_id[0] = nid + 1
        ids[key] = nid
        pending.append((nid, pid, name, rank, k, tid, auth, st))
        return nid

    def new_kingdom(name, st):
        """创建界节点，k 指向自身 id"""
        key = (0, name)
        nid = ids.get(key)
        if nid is not None:
            return nid
        nid = next_id[0]
        next_id[0] = nid + 1
        ids[key] = nid
        pending.append((nid, 0, name, "kingdom", nid, None, None, st))
        return nid

    def flush():
        if pending:
            conn.executemany(
                "INSERT INTO node (id,pid,name,rank,k,tid,auth,st) "
                "VALUES (?,?,?,?,?,?,?,?)",
                pending)
            del pending[:]

    for line in f:
        n_row += 1
        p = line.rstrip("\r\n").split("\t")
        if len(p) <= I_MAX:
            skipped += 1
            continue

        kingdom = p[I_KS[0]]
        if not kingdom:
            skipped += 1
            continue

        # 逐级下探，遇到空值就停止（保证树的层级连贯）
        status = p[I_ST]
        kid = new_kingdom(kingdom, status)
        pid = kid
        depth_ok = True
        child_ranks = ("phylum", "class", "order", "family", "genus")
        for i, rank in enumerate(child_ranks, start=1):
            val = p[I_KS[i]]
            if not val:
                depth_ok = False
                break
            pid = new_node(pid, val, rank, kid, None, None, status)
        if not depth_ok:
            # 层级不完整：这一行只贡献了已有的上层节点
            if len(pending) >= BATCH:
                flush()
            continue

        # 叶子层
        leaf_rank = p[I_RANK]
        if not leaf_rank or leaf_rank in HIGHER_RANKS:
            if len(pending) >= BATCH:
                flush()
            continue

        name = p[I_NAME]
        if not name:
            if len(pending) >= BATCH:
                flush()
            continue

        new_node(pid, name, leaf_rank, kid, p[I_ID], p[I_AUTH], status)

        if len(pending) >= BATCH:
            flush()

        if n_row % 500000 == 0:
            log("  已处理 %d 行 / 节点 %d / %.0fs" % (n_row, next_id[0] - 1,
                                                     time.time() - t0))

    flush()
    f.close()
    n_node = next_id[0] - 1
    log("NameUsage 解析完成：%d 行，%d 个节点，跳过 %d 行，用时 %.0fs"
        % (n_row, n_node, skipped, time.time() - t0))

    # ---- 校验并统计各层节点数
    bad_k = conn.execute("SELECT COUNT(*) FROM node WHERE k = 0").fetchone()[0]
    if bad_k:
        log("警告：%d 个节点未归属到界" % bad_k)

    for r in LEVELS:
        c = conn.execute("SELECT COUNT(*) FROM node WHERE rank = ?", (r,)).fetchone()[0]
        log("  %-8s %8d" % (r, c))
    c = conn.execute("SELECT COUNT(DISTINCT k) FROM node").fetchone()[0]
    log("  共 %d 个界" % c)

    # ---- 子节点计数
    log("统计子节点数量 …")
    conn.execute("CREATE TABLE cnt AS SELECT pid, COUNT(*) AS c FROM node GROUP BY pid")
    conn.execute("CREATE INDEX cnt_pid ON cnt(pid)")
    conn.execute("ALTER TABLE node ADD COLUMN n INTEGER DEFAULT 0")
    conn.execute("UPDATE node SET n = COALESCE((SELECT c FROM cnt WHERE pid = node.id), 0)")
    conn.execute("DROP TABLE cnt")

    # ---- 索引
    log("建立索引 …")
    conn.execute("CREATE INDEX idx_pid_name ON node(pid, name)")
    conn.execute("CREATE INDEX idx_k_name   ON node(k, name)")
    conn.execute("CREATE INDEX idx_rank     ON node(rank)")
    conn.execute("CREATE INDEX idx_node_tid ON node(tid)")

    # ---- 俗名
    if not skip_vernacular and vernacular_path and os.path.exists(vernacular_path):
        log("导入俗名表 %s" % vernacular_path)
        t2 = time.time()
        conn.execute("CREATE TABLE vname (tid TEXT, name TEXT, lang TEXT)")
        vf = open(vernacular_path, "r", encoding="utf-8", errors="replace", newline="")
        vh = vf.readline().rstrip("\r\n").split("\t")
        vi_tid = vh.index("col:taxonID")
        vi_name = vh.index("col:name")
        vi_lang = vh.index("col:language")
        buf = []
        nv = 0
        for line in vf:
            q = line.rstrip("\r\n").split("\t")
            if len(q) <= vi_lang:
                continue
            nm = q[vi_name]
            if not nm:
                continue
            buf.append((q[vi_tid], nm, q[vi_lang]))
            nv += 1
            if len(buf) >= BATCH:
                conn.executemany("INSERT INTO vname VALUES (?,?,?)", buf)
                del buf[:]
                if nv % 1000000 == 0:
                    log("  俗名 %d 条 / %.0fs" % (nv, time.time() - t2))
        if buf:
            conn.executemany("INSERT INTO vname VALUES (?,?,?)", buf)
        vf.close()
        conn.execute("CREATE INDEX idx_vname_tid ON vname(tid)")
        log("俗名导入完成：%d 条 / %.0fs" % (nv, time.time() - t2))

        # ---- 俗名搜索表：把俗名直接解析到 node id
        # 运行时若拿 vname 去 JOIN node（637 万行），SQLite 会走坏执行计划，慢到 30 秒，
        # 所以这里预先展开成一张小表，搜索时只扫这一张。
        log("构建俗名搜索表 vsearch …")
        t3 = time.time()
        conn.execute("CREATE TABLE vsearch (nid INTEGER, kid INTEGER, name TEXT, lang TEXT)")
        mapping = {}
        for tid, nid, kid in conn.execute(
                "SELECT tid, id, k FROM node WHERE tid IS NOT NULL"):
            mapping[tid] = (nid, kid)
        log("  tid 映射 %d 条 / %.0fs" % (len(mapping), time.time() - t3))

        buf = []
        nvs = 0
        for tid, name, lang in conn.execute("SELECT tid, name, lang FROM vname"):
            m = mapping.get(tid)
            if m is None or not name:
                continue
            buf.append((m[0], m[1], name, lang or ""))
            nvs += 1
            if len(buf) >= BATCH:
                conn.executemany("INSERT INTO vsearch VALUES (?,?,?,?)", buf)
                del buf[:]
                if nvs % 500000 == 0:
                    log("  vsearch %d 条 / %.0fs" % (nvs, time.time() - t3))
        if buf:
            conn.executemany("INSERT INTO vsearch VALUES (?,?,?,?)", buf)
        del mapping
        conn.execute("CREATE INDEX idx_vsearch_kid ON vsearch(kid, name)")
        log("俗名搜索表完成：%d 条 / %.0fs" % (nvs, time.time() - t3))
    else:
        conn.execute("CREATE TABLE vname (tid TEXT, name TEXT, lang TEXT)")
        conn.execute("CREATE TABLE vsearch "
                     "(nid INTEGER, kid INTEGER, name TEXT, lang TEXT)")

    # ---- 元信息
    conn.execute("CREATE TABLE meta (key TEXT PRIMARY KEY, val TEXT)")
    conn.executemany("INSERT INTO meta VALUES (?,?)", [
        ("built_at", time.strftime("%Y-%m-%d %H:%M:%S")),
        ("rows", str(n_row)),
        ("nodes", str(n_node)),
    ])

    conn.commit()
    conn.execute("VACUUM")
    conn.commit()
    conn.close()

    size = os.path.getsize(out_path) / 1024.0 / 1024.0
    log("完成：%s (%.0f MB)" % (out_path, size))


# ---------------------------------------------------------------- 入口

def main():
    here = os.path.dirname(os.path.abspath(__file__))
    ap = argparse.ArgumentParser(description="构建 COL 查询索引")
    ap.add_argument("--data", default=os.path.join(here, "data"),
                    help="数据目录（含 NameUsage.tsv）")
    ap.add_argument("--out", default=os.path.join(here, "index", "col.db"),
                    help="输出 SQLite 路径")
    ap.add_argument("--skip-vernacular", action="store_true",
                    help="跳过俗名表导入")
    args = ap.parse_args()

    nu = os.path.join(args.data, "NameUsage.tsv")
    vn = os.path.join(args.data, "VernacularName.tsv")
    if not os.path.exists(nu):
        raise SystemExit("找不到 %s\n请先把数据集解压到 %s" % (nu, args.data))

    outdir = os.path.dirname(os.path.abspath(args.out))
    if outdir and not os.path.isdir(outdir):
        os.makedirs(outdir)

    build(nu, vn, args.out, args.skip_vernacular)


if __name__ == "__main__":
    main()
