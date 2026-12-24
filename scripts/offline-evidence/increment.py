"""Resumable rehearsal of the existing v634 1,000-work lexical index.
It has no path to promote a new catalog or add out-of-sample papers.
"""

from __future__ import annotations
import argparse
import collections
import hashlib
import struct
import sqlite3
import time
import shutil
from pathlib import Path
from evidence import Archive, Reject, sha, require, canonical, original, ROOT, PINS


def labels(allow, revision):
    require(
        isinstance(allow, dict)
        and allow
        and len(allow) == len(set(allow.values())) <= 1000
        and all(len(x) == 64 and all(c in "0123456789abcdef" for c in x) for x in allow.values()),
        "作品与 PDF 必须一一对应",
    )
    return sha(canonical(dict(schema=2, selected=allow, revision=revision)))


def _sign(rows):
    return sha(canonical(rows))


class Stage:
    """Atomic groups of whole works, including a hash of the actual FTS index. Check the immutable source revision at every open."""

    def __init__(self, path, allow, revision):
        self.path = Path(path)
        self.allow = allow.copy()
        self.binding = labels(allow, revision)
        self.ready = False
        self.c = None

    def __enter__(self):
        self.open()
        return self

    def __exit__(self, *exc):
        self.close()

    def close(self):
        if self.c is not None:
            self.c.close()
        self.c = None

    def open(self):
        require(
            self.path.suffix == ".sqlite"
            and self.path.resolve() not in PINS
            and not self.path.is_symlink(),
            "拒绝写入正式数据",
        )
        fresh = not self.path.exists()
        if fresh:
            self.path.parent.mkdir(parents=True, exist_ok=True)
        self.c = sqlite3.connect(self.path, timeout=2)
        c = self.c
        try:
            c.execute("pragma synchronous=FULL")
            c.execute("pragma foreign_keys=ON")
            c.execute("pragma temp_store=MEMORY")
            if fresh:
                c.executescript(
                    """begin immediate;
    create table run(binding text primary key,seal text,postings text not null);
    create table paper(work_id text primary key,pdf text not null unique,chunk_n integer not null,tree text not null);
    create table section(id integer primary key,work_id text references paper(work_id),page_no int,start_char int,end_char int,digest text not null);
    create virtual table words using fts5(text, content='', tokenize='unicode61 remove_diacritics 2');"""
                )
                c.execute("insert into run values(?,null,?)", (self.binding, self._postings()))
                c.commit()
            require(
                c.execute(
                    "select count(*) from sqlite_master where type='table' and name in ('run','paper','section','words')"
                ).fetchone()
                == (4,),
                "不是本工具的隔离索引",
            )
            self.version = c.execute("pragma data_version").fetchone()
            require(
                [z[1] for z in c.execute("pragma table_info(run)")]
                == ["binding", "seal", "postings"],
                "旧版未绑定全文索引，请另建批次",
            )
            config = c.execute("select binding,seal from run").fetchall()
            require(
                len(config) == 1 and config[0][0] == self.binding,
                "索引版本或原件清单变化，请另建隔离版本",
            )
            self.ready = config[0][1] is not None
            sig = self.check()
            if self.ready:
                require(sig == config[0][1] and self.total()[0] == len(self.allow), "封存清单变化")
        except BaseException:
            self.close()
            raise

    def total(self):
        return self.c.execute(
            "select (select count(*) from paper),(select count(*) from section)"
        ).fetchone()

    def unchanged(self):
        require(
            self.c.execute("pragma data_version").fetchone() == self.version,
            "其他连接已更改索引，请重新校验",
        )

    def _postings(self):
        # Hash the bytes of the contentless index, not just the set of rowids.
        h = hashlib.sha256(b"sk-fts5-v2")
        for table, order in (
            ("data", "id"),
            ("docsize", "id"),
            ("config", "k"),
            ("idx", "segid,term"),
        ):
            h.update(table.encode() + b"\x00")
            for row in self.c.execute(f"select * from words_{table} order by {order}"):
                for x in row:
                    if type(x) is bytes:
                        h.update(b"b" + struct.pack(">Q", len(x)))
                        h.update(x)
                    else:
                        h.update(b"j" + canonical(x).encode("utf8") + b"\x00")
        return h.hexdigest()

    def check(self):
        self.unchanged()
        c = self.c
        require(
            c.execute("pragma quick_check").fetchall() == [("ok",)]
            and not c.execute("pragma foreign_key_check").fetchall(),
            "增量库结构异常",
        )
        tree = {}
        n = 0
        groups = collections.defaultdict(list)
        for i, w, p, a, b, h in c.execute(
            "select id,work_id,page_no,start_char,end_char,digest from section order by id"
        ):
            groups[w].append((i, p, a, b, h))
            n += 1
        for w, pdf, size, sig in c.execute("select * from paper order by work_id"):
            require(
                w in self.allow
                and self.allow[w] == pdf
                and size == len(groups[w]) > 0
                and sig == _sign(groups[w]),
                "工作级指纹损坏",
            )
            tree[w] = sig
        require(
            n == c.execute("select count(*) from words_docsize").fetchone()[0]
            and not c.execute(
                "select id from section except select id from words_docsize limit 1"
            ).fetchone(),
            "全文索引缺少记录",
        )
        actual = self._postings()
        require(
            c.execute("select postings from run").fetchall() == [(actual,)], "全文词项或配置已变化"
        )
        self.unchanged()
        return _sign([self.binding, tree, n, actual])

    def put(self, w, pdf, rows):
        return bool(self.put_many([(w, pdf, rows)]))

    def put_many(self, batch):
        if not batch:
            return 0
        require(len(batch) <= 20, "每次最多写入 20 篇")
        self.unchanged()
        try:
            with self.c as c:
                c.execute("begin immediate")
                self.unchanged()
                touched = 0
                for w, pdf, rows in batch:
                    touched += int(self._add(w, pdf, rows))
                if touched:
                    # SAVEPOINT makes SQLite flush in-memory FTS segments inside this transaction.
                    c.execute("savepoint flush_fts")
                    c.execute("release flush_fts")
                    c.execute(
                        "update run set postings=? where binding=?",
                        (self._postings(), self.binding),
                    )
            return touched
        except sqlite3.IntegrityError as exc:
            raise Reject("重复块或重复文献，事务已回滚") from exc

    def _add(self, w, pdf, rows):
        require(self.allow.get(w) == pdf and w in self.allow and rows, "超出冻结范围或空文献")
        require(
            all(
                type(i) is int
                and i > 0
                and type(p) is int
                and p > 0
                and type(a) is int
                and type(b) is int
                and 0 <= a < b
                and b - a == len(txt) <= 1050
                for i, p, a, b, txt in rows
            ),
            "区间不匹配",
        )
        require(len(set(r[0] for r in rows)) == len(rows), "重复原文块")
        packed = sorted((i, p, a, b, sha(txt)) for i, p, a, b, txt in rows)
        sig = _sign(packed)
        hit = self.c.execute("select pdf,chunk_n,tree from paper where work_id=?", (w,)).fetchone()
        if hit:
            require(hit == (pdf, len(rows), sig), "已有作品内容变化，拒绝混合")
            return False
        require(not self.ready, "已封存")
        c = self.c
        c.execute("insert into paper values(?,?,?,?)", (w, pdf, len(rows), sig))
        c.executemany(
            "insert into section values(?,?,?,?,?,?)",
            ((i, w, p, a, b, h) for i, p, a, b, h in packed),
        )
        c.executemany("insert into words(rowid,text) values(?,?)", ((r[0], r[4]) for r in rows))
        return True

    def seal(self):
        require(self.total()[0] == len(self.allow), "分母未齐，不能发布索引")
        sig = self.check()
        if not self.ready:
            with self.c as c:
                c.execute("begin immediate")
                self.unchanged()
                c.execute("insert into words(words) values('integrity-check')")
                c.execute("update run set seal=? where binding=?", (sig, self.binding))
            self.ready = True
        else:
            require(self.c.execute("select seal from run").fetchone() == (sig,), "封存变化")
        return sig

    def rank(self, expr, k=20):
        require(self.ready, "未封存的增量索引不得检索")
        self.unchanged()
        require(type(k) is int and 1 <= k <= 160, "无效的结果数量")
        result = [
            r[0]
            for r in self.c.execute(
                "select rowid from words where words match ? order by bm25(words),rowid limit ?",
                (expr, k),
            )
        ]
        self.unchanged()
        return result


def drain(archive, stage, limit=None):
    require(stage.allow == archive.safe and len(stage.allow) == 1000, "只允许复核千篇试点")
    before = stage.total()
    write = 0
    check = 0
    pending = []
    existing = {r[0] for r in stage.c.execute("select work_id from paper")}
    for row in archive.c.execute(
        "select work_id,sha256,relative_pdf,physical_pages from works order by work_id"
    ):
        w = row["work_id"]
        pdf = row["sha256"]
        require(stage.allow.get(w) == pdf, "非预选原件")
        original(row)
        check += 1
        records = []
        for z in archive.c.execute(
            """select c.id,c.page_no,c.start_char,c.end_char,c.text,p.text,p.text_sha256
   from chunks c join pages p using(work_id,page_no) where c.work_id=? order by c.id""",
            (w,),
        ):
            i, p, a, b, t, src, ph = z
            require(
                sha(src) == ph
                and 0 <= a < b <= len(src)
                and src[a:b] == t
                and 1 <= p <= row["physical_pages"],
                "原块与物理页不符",
            )
            records.append((i, p, a, b, archive.normalize(t)))
        if w in existing:
            require(not stage.put(w, pdf, records), "既有文献不一致")
        else:
            pending.append((w, pdf, records))
            if len(pending) == 20 or (limit is not None and write + len(pending) >= limit):
                write += stage.put_many(pending)
                pending.clear()
            if limit is not None and write >= limit:
                break
        if check % 100 == 0:
            print(canonical(dict(checked=check, added=write, prior_works=before[0])), flush=True)
    write += stage.put_many(pending)
    archive.check()
    after = stage.total()
    result = dict(
        frozen_works=1000,
        initial=before,
        added=write,
        checked_pdf_hashes=check,
        reused=check - write,
        after=after,
        full=False,
    )
    if after[0] == 1000 and check == 1000:
        require(after == (1000, 85531), "总块数不匹配")
        sig = stage.seal()
        queries = [
            '"stellar"',
            '"precipitation"',
            '"soil" AND "temperature"',
            '"teacher" OR "vocabulary"',
            '"speech"',
            '"translation"',
            '"climate"',
            '"snow" AND "depth"',
            '"evaporation"',
            '"classroom"',
            '"education"',
            '"galaxy"',
            '"regression"',
            '"optimization"',
            '"nonexistentnegativecontrolxx"',
        ]
        counts = []
        for q in queries:
            expected = [
                z[0]
                for z in archive.c.execute(
                    "select rowid from normalized_fts where normalized_fts match ? order by bm25(normalized_fts),rowid limit 20",
                    (q,),
                )
            ]
            found = stage.rank(q)
            require(expected == found, "分批索引与冻结 BM25 次序不同")
            counts.append(len(found))
        require(min(counts[:-1]) > 0 and counts[-1] == 0, "对照数据无效")
        result.update(full=True, seal=sig, bm25_top20_replays=len(counts), hit_counts=counts)
    return result


def main():
    ap = argparse.ArgumentParser(description="仅演练同一批 v634 原件的按文档增量索引与恢复")
    ap.add_argument("--run", default="v2")
    ap.add_argument("--limit", type=int)
    ap.add_argument("--work-dir", type=Path, default=ROOT / "hybrid-h11" / "rehearsal")
    a = ap.parse_args()
    import re

    require(
        bool(re.fullmatch("[A-Za-z0-9_-]{1,40}", a.run))
        and (a.limit is None or 1 <= a.limit <= 1000),
        "批次参数错误",
    )
    base = a.work_dir.resolve()
    target = (base / a.run / "lexical-shadow.sqlite").resolve()
    require(
        target.drive.upper() == "F:"
        and target.is_relative_to(base)
        and (
            base.is_relative_to((ROOT / "hybrid-h11").resolve())
            or base.is_relative_to(Path("F:/Projects/Codex").resolve())
        ),
        "只写入独立的 F 盘实验目录",
    )
    base.mkdir(parents=True, exist_ok=True)
    require(shutil.disk_usage(base).free > 2 * 1024**3, "隔离演练需要至少 2 GiB 空闲")
    start = time.monotonic()
    archive = Archive()
    try:
        archive.open()
        with Stage(target, archive.safe, archive.revision) as db:
            result = drain(archive, db, a.limit)
            result.update(revision=archive.revision, binding=db.binding)
        result.update(
            index_bytes=target.stat().st_size,
            elapsed_s=round(time.monotonic() - start, 4),
            scope="v634 H6 existing 1000 only, lexical rehearsal; no new admissions, no vector writes, no default changes",
        )
        print(canonical(result), flush=True)
    finally:
        archive.close()


if __name__ == "__main__":
    main()
