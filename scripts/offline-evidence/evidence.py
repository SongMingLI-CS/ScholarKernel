"""ScholarKernel local v634. Evidence candidates only, no model calls or remote resources."""

from __future__ import annotations
import argparse
import collections
import hashlib
import hmac
import http.server
import io
import json
import re
import secrets
import sqlite3
import sys
import time
import webbrowser
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = Path(r"F:\AI\PDF_Archive\ScholarKernel\Enrichment\2026-12-22-v634")
H6 = ROOT / "hybrid-h6"
PILOT = H6 / "pilot.sqlite"
WINDOWS = H6 / "windows/windows-v1.sqlite"
SAFE = ROOT / "hybrid-h10/dataset-v1/safe-works.jsonl"
CAT = ROOT.parents[1] / "Manifests/SK-F-catalog-v634-local"
PDF = ROOT.parents[1] / "PDF"
PINS = {
    PILOT: "1b05c1c2b9c1044276cea7a5395910b1d7508e17cb6a5a600a0374464db08e34",
    WINDOWS: "8a8a5cc13f9935677be70231e1836d346995fc6dfb1e0ce2eab3d51e192c3bb3",
    SAFE: "29291e12e3763ac7293c054c662b3cec9798d5b4508e1e6f3cedf47d23877659",
    H6
    / "selection/sample_manifest.csv": "c7f835233eb82989fe06748fbc1828f6af8a955eca68b39db995cf595d9ecbc9",
    CAT / "catalog.csv": "f046a43d75c0d165e76ba5f91d3576db604fe2c26c141cb7cf3f00e238003347",
    ROOT
    / "hybrid-h2/run_h2_pinned.py": "26cdec1cefbeeb1ce5bc2cdb8f3f8ee03f3232db1c0dd8e13a428e86ed88974e",
    ROOT
    / "hybrid/normalization/normalize_index.py": "5441ea973f86af38216b9c73e7681827d17f2f734137cc8f0d0323e4723f99c4",
}
TOPICS = {
    "astronomy": "天文学",
    "earth_climate": "地球与气候",
    "education": "教育",
    "language_learning": "语言学习",
    "language_structure": "语言结构",
    "optimization": "优化",
    "speech_language": "语音",
    "statistical_learning": "统计学习",
    "translation": "翻译",
}
GLOSSARY = {
    "天文": "astronomy",
    "星系": "galaxy galaxies",
    "恒星": "stellar stars",
    "光谱": "spectra spectral",
    "图像": "image imaging",
    "观测": "observations",
    "星云": "nebula",
    "地球": "earth",
    "气候": "climate",
    "大气": "atmosphere",
    "湖泊": "lake lakes",
    "湖面": "lake surface",
    "温度": "temperature",
    "冰盖": "ice cover",
    "海冰": "sea ice",
    "降水": "precipitation",
    "降雨": "rainfall",
    "雪深": "snow depth",
    "积雪": "snow",
    "融雪": "snowmelt",
    "水文": "hydrology",
    "蒸发": "evaporation",
    "遥感": "remote sensing",
    "湖水": "lake water",
    "土壤": "soil",
    "水分": "moisture",
    "干旱": "drought",
    "数据同化": "data assimilation",
    "卫星": "satellite",
    "验证": "validation",
    "评估": "evaluation",
    "预测": "prediction forecast",
    "教育": "education",
    "教学": "teaching",
    "课堂": "classroom",
    "学生": "students",
    "教师": "teacher",
    "阅读": "reading",
    "学习": "learning",
    "二语": "second language",
    "语言": "language",
    "词汇": "vocabulary",
    "语音": "speech",
    "语法": "grammar",
    "翻译": "translation",
    "统计": "statistical",
    "优化": "optimization",
    "回归": "regression",
    "分类": "classification",
    "神经网络": "neural network",
    "机器学习": "machine learning",
    "注意力": "attention",
    "多语言": "multilingual",
    "文本": "text",
    "检索": "retrieval",
    "摘要": "abstract",
    "模型": "model",
    "误差": "error",
    "实验": "experiment",
}


class Reject(ValueError):
    pass


def require(test, message):
    if not test:
        raise Reject(message)


def sha(x):
    return hashlib.sha256(x.encode("utf-8") if isinstance(x, str) else x).hexdigest()


def file_hash(p):
    with Path(p).open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def stamp(p):
    s = p.stat()
    return s.st_size, s.st_mtime_ns, s.st_ctime_ns, s.st_ino


def canonical(x):
    return json.dumps(x, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def verified_db(p):
    c = sqlite3.connect(p.resolve(strict=True).as_uri() + "?mode=ro&immutable=1", uri=True)
    c.row_factory = sqlite3.Row
    c.execute("pragma query_only=ON")
    c.execute("pragma temp_store=MEMORY")
    return c


def validate_excerpt(page, page_hash, start, end, span_hash):
    require(
        type(start) is int and type(end) is int and 0 <= start < end <= len(page), "页内范围无效"
    )
    require(
        sha(page) == page_hash and sha(page[start:end]) == span_hash,
        "原页或引文指纹变化，已停止展示",
    )
    return page[start:end]


MULTI = {"湖面", "海冰", "遥感", "数据同化", "二语", "神经网络", "机器学习"}


def all_expression(tokens, expand):
    def quote(t):
        return '"' + t.replace('"', '""') + '"'

    groups = []
    keys = sorted(GLOSSARY, key=len, reverse=True)
    for word in tokens:
        if not expand or not any(k in word for k in keys):
            groups.append(quote(word))
            continue
        tail = word
        while tail:
            zh = next((k for k in keys if tail.startswith(k)), None)
            require(zh, "全部词匹配时有部分词无法展开，请用空格分开关键词，或关闭中英扩展。")
            more = GLOSSARY[zh].split()
            op = " AND " if zh in MULTI else " OR "
            groups.append("(" + quote(zh) + " OR (" + op.join(map(quote, more)) + "))")
            tail = tail[len(zh) :]
    require(0 < len(groups) <= 32, "展开后条件太多，请精简关键词")
    return " AND ".join(groups)


def terms(q, expand):
    ts = list(dict.fromkeys(re.findall(r"[^\W_]+", q.casefold(), re.UNICODE)))
    if expand:
        more = [word for zh, eng in GLOSSARY.items() if zh in q for word in eng.split()]
        ts = list(dict.fromkeys(more + ts))
    return ts[:32]


def request(data):
    require(
        isinstance(data, dict)
        and set(data) <= {"query", "filters", "limit", "expand", "mode", "match", "diverse"},
        "只接受证据查询字段",
    )
    require(data.get("mode", "evidence") == "evidence", "当前仅提供原文证据，自动事实回答已停用")
    q = data.get("query")
    require(
        type(q) is str
        and len(q) <= 800
        and not re.search(r"[\x00-\x08\x0b-\x1f\x7f\ud800-\udfff]", q),
        "请输入有效的检索词，最长 800 字",
    )
    q = " ".join(q.split())
    tokens = re.findall(r"[^\W_]+", q, re.UNICODE)
    require(
        tokens and max(map(len, tokens)) <= 128 and len(set(t.casefold() for t in tokens)) <= 32,
        "请使用 1 至 32 个不同的检索词，单词最长 128 字",
    )
    lim = data.get("limit", 5)
    f = data.get("filters", {})
    ex = data.get("expand", False)
    div = data.get("diverse", True)
    match = data.get("match", "any")
    require(
        type(lim) is int
        and 1 <= lim <= 5
        and type(ex) is bool
        and type(div) is bool
        and match in ("any", "all"),
        "请检查结果数量或匹配方式",
    )
    require(
        isinstance(f, dict) and set(f) <= {"year_from", "year_to", "work_id", "topic"},
        "筛选字段无效",
    )
    require("topic" not in f or type(f["topic"]) is str and f["topic"] in TOPICS, "未知主题")
    require(
        "work_id" not in f
        or type(f["work_id"]) is str
        and re.fullmatch(r"[a-zA-Z0-9._:/-]{1,100}", f["work_id"]),
        "作品编号无效",
    )
    lo = f.get("year_from", 1000)
    hi = f.get("year_to", 3000)
    require(type(lo) is int and type(hi) is int and 1000 <= lo <= hi <= 3000, "请检查年份区间")
    return dict(
        query=q, filters=f.copy(), limit=lim, expand=ex, diverse=div, match=match, mode="evidence"
    )


def verified_modules():
    # Load exactly the original parser and index normalizer. No shell, no package resolver.
    import importlib.util

    def get(p, name):
        require(file_hash(p) == PINS[p], "本地依赖指纹变化")
        spec = importlib.util.spec_from_file_location(name, p)
        m = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(m)
        return m

    return (
        get(ROOT / "hybrid-h2/run_h2_pinned.py", "sk_pdfium").pin(),
        get(ROOT / "hybrid/normalization/normalize_index.py", "sk_normalize").normalize_index_text,
    )


_MODULES = None


def modules():
    global _MODULES
    if _MODULES is None:
        _MODULES = verified_modules()
    return _MODULES


def original(row):
    p = (CAT / row["relative_pdf"]).resolve(strict=True)
    require(
        p.is_relative_to(PDF.resolve(strict=True))
        and p.drive.upper() == "F:"
        and p.suffix.lower() == ".pdf",
        "原件路径越界",
    )
    require(file_hash(p) == row["sha256"], "原 PDF 指纹已变，候选已阻止")
    return p


def read_physical(fi, p, n, count, render=False):
    d = fi.PdfDocument(str(p))
    try:
        require(1 <= n <= count == len(d) and type(n) is int, "原件物理页数不匹配")
        pg = d[n - 1]
        try:
            tp = pg.get_textpage()
            try:
                t = tp.get_text_bounded().replace("\r\n", "\n").replace("\r", "\n")
            finally:
                tp.close()
            if not render:
                return t, None
            # Render only the physical page, in memory. Do not open links, actions or embedded files.
            w, h = pg.get_size()
            require(1 <= w <= 10000 and 1 <= h <= 10000, "页面尺寸异常")
            bmp = pg.render(scale=min(2.2, 1850 / max(w, h)), draw_annots=False)
            try:
                out = io.BytesIO()
                im = bmp.to_pil()
                try:
                    im.save(out, format="PNG")
                finally:
                    im.close()
                return t, out.getvalue()
            finally:
                bmp.close()
        finally:
            pg.close()
    finally:
        d.close()


# Only a literal same-page run can form one excerpt. Never supply missing characters.
def join_passage(items):
    require(1 <= len(items) <= 3, "原文核查限定一个候选和同页前后各一个原块")
    origin = ("work_id", "pdf_sha256", "physical_page", "page_sha256")
    require(len({m["window_id"] for m in items}) == len(items), "原块标识重复")
    rows = sorted(items, key=lambda v: v["start_char"])
    start = end = rows[0]["start_char"]
    text = ""
    for i, m in enumerate(rows):
        a, b = m["start_char"], m["end_char"]
        require(
            all(m[k] == rows[0][k] for k in origin) and m["original_verified"] is True,
            "片段来自不同原件或不同物理页",
        )
        require(
            type(a) is int
            and type(b) is int
            and 0 <= a < b
            and b - a == len(m["text"]) <= 1050
            and sha(m["text"]) == m["span_sha256"],
            "片段边界或指纹不符",
        )
        require(
            a <= end < b and (not i or a > rows[i - 1]["start_char"]), "同页片段不连续或相互包含"
        )
        overlap = end - a
        require(text[a - start :] == m["text"][:overlap], "重叠区字符不一致")
        text += m["text"][overlap:]
        end = b
    return start, end, text


# Only the exact old revision can be explicitly imported. No legacy rank or reading is reused.
V2_REVISION = "3db7f0d3397a91e5591efbd2ff84cc4eb7395741d71287ae2a5c3e3d407edb26"


def locator_for(revision, cid, work_id, pdf, page, start, end, digest):
    return sha(canonical([revision, cid, work_id, pdf, page, start, end, digest]))


class Archive:
    """Single-threaded source and render owner. The cache holds ranked IDs, never PDF contents."""

    def __init__(self):
        self.c = None
        self.w = None
        self.ranks = collections.OrderedDict()
        self.locators = collections.OrderedDict()
        self.fingerprints = {}
        self.ready = False

    def open(self):
        self.close()
        try:
            for p, pin in PINS.items():
                before = stamp(p)
                require(file_hash(p) == pin and before == stamp(p), "冻结基线变化，拒绝启动")
                self.fingerprints[p] = before
            self.fi, self.normalize = modules()
            self.c = verified_db(PILOT)
            self.w = verified_db(WINDOWS)
            works = list(self.c.execute("select work_id,sha256 from works"))
            safe = [json.loads(z) for z in SAFE.read_bytes().splitlines()]
            self.safe = {r["work_id"]: r["pdf_sha256"] for r in safe}
            require(
                len(works) == len(safe) == len(self.safe) == len(set(self.safe.values())) == 1000
                and dict(works)
                == self.safe
                == dict(self.w.execute("select work_id,sha256 from source_works")),
                "安全范围不匹配",
            )
            counts = tuple(
                self.c.execute(
                    "select (select count(*) from pages),(select count(*) from chunks),(select count(*) from normalized_fts)"
                ).fetchone()
            )
            require(
                counts == (21760, 85531, 85531)
                and self.w.execute("select count(*) from windows").fetchone()[0] == 149302,
                "索引数目不匹配",
            )
            self.topics = dict(
                self.c.execute(
                    "select selection_topic,count(*) from works group by selection_topic"
                )
            )
            require(set(self.topics) == set(TOPICS), "分层标签变化")
            self.revision = sha(canonical([*PINS.values(), file_hash(Path(__file__)), GLOSSARY]))
            self.ready = True
        except BaseException:
            self.close()
            raise

    def close(self):
        for c in (self.c, self.w):
            if c is not None:
                c.close()
        self.c = self.w = None
        self.ready = False
        self.ranks.clear()
        self.locators.clear()
        self.fingerprints.clear()

    def check(self):
        require(self.ready, "请先完成索引校验")
        try:
            changed = any(stamp(p) != s for p, s in self.fingerprints.items())
        except OSError:
            changed = True
        if changed:
            self.close()
            raise Reject("基线文件已变，缓存已清空。请先复核索引再重新启动。")

    def stats(self):
        self.check()
        return dict(
            works=1000,
            physical_pages=21760,
            chunks=85531,
            windows=149302,
            scope="v634 · H6",
            revision=self.revision,
            reader="PDFium 5.15.2",
            method="SQLite FTS5 BM25",
            topics=[dict(id=k, label=TOPICS[k], n=v) for k, v in self.topics.items()],
            release_answer=False,
            mode="evidence",
            max_chunks=5,
            max_characters=5250,
        )

    def ranked(self, q):
        key = sha(self.revision + canonical(q))
        hit = key in self.ranks
        if not hit:
            ts = terms(self.normalize(q["query"]), q["expand"])
            require(ts, "没有可检索的词")

            def quote(t):
                return '"' + t.replace('"', '""') + '"'

            expr = " OR ".join(map(quote, ts))
            if q["match"] == "all":
                expr = all_expression(terms(self.normalize(q["query"]), False), q["expand"])
            sql = """SELECT c.id,c.work_id,bm25(normalized_fts) AS distance
          FROM normalized_fts JOIN chunks c ON c.id=normalized_fts.rowid
          JOIN works w ON c.work_id=w.work_id WHERE normalized_fts MATCH ?"""
            args = [expr]
            for k, clause in (
                ("work_id", "w.work_id=?"),
                ("topic", "w.selection_topic=?"),
                ("year_from", "w.year>=?"),
                ("year_to", "w.year<=?"),
            ):
                if k in q["filters"]:
                    sql += " AND " + clause
                    args.append(q["filters"][k])
            sql += " ORDER BY distance,c.id"
            ids = []
            seen = set()
            unique = q["diverse"] and "work_id" not in q["filters"]
            cur = self.c.execute(sql, args)
            try:
                for cid, wid, dist in cur:
                    if unique and wid in seen:
                        continue
                    seen.add(wid)
                    ids.append((cid, -float(dist)))
                    if len(ids) >= q["limit"]:
                        break
            finally:
                cur.close()
            self.ranks[key] = (ids, ts, expr)
            if len(self.ranks) > 128:
                self.ranks.popitem(last=False)
        self.ranks.move_to_end(key)
        return *self.ranks[key], hit

    def recover(self, cid, score, render=False):
        row = self.c.execute(
            """SELECT c.id,c.work_id,c.page_no,c.start_char,c.end_char,c.text,
    p.text_sha256,p.flags,w.sha256,w.physical_pages,w.relative_pdf,w.title,w.publisher,w.year,w.venue,w.doi,w.selection_topic
    FROM chunks c JOIN works w ON c.work_id=w.work_id JOIN pages p ON c.work_id=p.work_id AND c.page_no=p.page_no WHERE c.id=?""",
            (cid,),
        ).fetchone()
        require(row and self.safe.get(row["work_id"]) == row["sha256"], "作品未在千篇白名单内")
        wid = row["work_id"]
        n = row["page_no"]
        a = row["start_char"]
        b = row["end_char"]
        span = sha(row["text"])
        ws = self.w.execute(
            "select work_id,page_no,a,b,chunk_sha,src_a,src_b from windows where wid=?",
            ("c:" + str(cid),),
        ).fetchone()
        require(ws and tuple(ws) == (wid, n, a, b, span, cid, None), "窗口指纹不一致")
        path = original(row)
        prior = stamp(path)
        page, image = read_physical(self.fi, path, n, row["physical_pages"], render)
        require(stamp(path) == prior, "原件在读取过程中变化")
        text = validate_excerpt(page, row["text_sha256"], a, b, span)
        require(len(text) <= 1050, "超出候选预算")
        loc = locator_for(self.revision, cid, wid, row["sha256"], n, a, b, span)
        item = dict(
            work_id=wid,
            title=row["title"],
            year=row["year"],
            publisher=row["publisher"],
            venue=row["venue"],
            doi=row["doi"],
            topic=row["selection_topic"],
            physical_page=n,
            physical_pages=row["physical_pages"],
            start_char=a,
            end_char=b,
            text=text,
            span_sha256=span,
            pdf_sha256=row["sha256"],
            page_sha256=row["text_sha256"],
            window_id="c:" + str(cid),
            source_flags=row["flags"],
            original_verified=True,
            semantic_support="unassessed",
            score=score,
            locator=loc,
        )
        return item, image

    def _accept(self, items):
        self.check()
        size = sum(len(z["text"]) for z in items)
        require(len(items) <= 5 and size <= 5250, "预算异常")
        for item in items:
            loc = item["locator"]
            self.locators[loc] = int(item["window_id"][2:])
            self.locators.move_to_end(loc)
        while len(self.locators) > 512:
            self.locators.popitem(last=False)
        return size

    def verify(self, data):
        return self._verified_set(data, self.revision)

    def import_v2(self, data):
        return self._verified_set(data, V2_REVISION)

    def _verified_set(self, data, revision):
        """Replay local pointers, never trusting text, page numbers or claims supplied by clients."""
        self.check()
        require(
            type(data) is dict
            and set(data) == {"revision", "references"}
            and data["revision"] == revision,
            "索引或版本不符，请重新检索",
        )
        refs = data["references"]
        require(type(refs) is list and 1 <= len(refs) <= 5, "请选择 1 至 5 条证据")
        seen = set()
        items = []
        for r in refs:
            require(
                type(r) is dict
                and set(r) == {"window_id", "locator"}
                and type(r["window_id"]) is str
                and re.fullmatch(r"c:[1-9][0-9]{0,8}", r["window_id"])
                and type(r["locator"]) is str
                and re.fullmatch("[a-f0-9]{64}", r["locator"]),
                "证据标识无效",
            )
            w = r["window_id"]
            require(w not in seen, "请勿重复选择同一片段")
            seen.add(w)
            item, _ = self.recover(int(w[2:]), None)
            require(
                locator_for(
                    revision,
                    int(w[2:]),
                    item["work_id"],
                    item["pdf_sha256"],
                    item["physical_page"],
                    item["start_char"],
                    item["end_char"],
                    item["span_sha256"],
                )
                == r["locator"]
                and item["window_id"] == w,
                "定位与原文不符，请重新检索",
            )
            items.append(item)
        return dict(
            mode="evidence",
            answer=None,
            release_answer=False,
            revision=self.revision,
            raw_characters=self._accept(items),
            items=items,
            message="已逐条核对版本和原件。请人工确认各篇论文的研究对象、条件和单位是否一致。",
        )

    def passage(self, data, *, replay=False):
        """Manual local inspection. Reread the center and at most one physical neighbor per side."""
        fields = {"proof", "selection"}
        if replay:
            fields.add("binding")
        require(type(data) is dict and set(data) == fields, "区间核查字段无效")
        proof = data["proof"]
        require(
            type(proof) is dict
            and type(proof.get("references")) is list
            and len(proof["references"]) == 1,
            "一次仅核查一个中心片段",
        )
        pick = data["selection"]
        if pick is not None or replay:
            require(
                type(pick) is list
                and len(pick) == 2
                and all(type(n) is int for n in pick)
                and 0 <= pick[0] < pick[1],
                "请选择非空的整数半开区间",
            )
        if replay:
            require(
                type(data["binding"]) is str and re.fullmatch("[0-9a-f]{64}", data["binding"]),
                "区间凭证无效",
            )
        center = self.verify(proof)["items"][0]
        a, b = center["start_char"], center["end_char"]
        cid = int(center["window_id"][2:])
        ordered = self.c.execute(
            "SELECT id,start_char,end_char FROM chunks WHERE work_id=? AND page_no=? ORDER BY start_char,end_char,id",
            (center["work_id"], center["physical_page"]),
        ).fetchall()
        k = next(i for i, r in enumerate(ordered) if r["id"] == cid)
        items = []
        for r in ordered[max(0, k - 1) : k + 2]:
            # Stop at an uncovered character, even if the gap looks like whitespace.
            if r["end_char"] < a or r["start_char"] > b:
                continue
            items.append(center if r["id"] == cid else self.recover(r["id"], None)[0])
        start, end, text = join_passage(items)
        blocks = [
            {name: s[name] for name in ("window_id", "start_char", "end_char", "span_sha256")}
            for s in items
        ]
        meta = {
            name: center[name]
            for name in ("work_id", "title", "physical_page", "page_sha256", "pdf_sha256")
        }
        selection = receipt = None
        if pick is not None:
            lo, hi = pick
            require(
                start <= lo < hi <= end and lo < b and hi > a,
                "区间须在连续原文内，并与中心块有交集",
            )
            literal = text[lo - start : hi - start]
            require(literal.strip(), "所选区间仅包含空白")
            # Smallest supporting set, with the focus block preferred in overlapping text.
            covered = next(
                (
                    [s["window_id"]]
                    for s in [center, *items]
                    if s["start_char"] <= lo and hi <= s["end_char"]
                ),
                None,
            )
            if covered is None:
                covered = [
                    s["window_id"]
                    for s in items
                    if s is center
                    or (s["start_char"] < a and lo < a)
                    or (s["end_char"] > b and hi > b)
                ]
            digest = sha(literal)
            binding = sha(canonical(["original-passage-v1", proof, meta, blocks, pick, digest]))
            if replay:
                require(data["binding"] == binding, "区间凭证与版本、原页或字符范围不符")
            receipt = dict(proof=proof, selection=[lo, hi], binding=binding)
            selection = dict(
                start_char=lo, end_char=hi, text=literal, span_sha256=digest, cover=covered
            )
        self.check()
        return dict(
            mode="manual_passage",
            revision=self.revision,
            answer=None,
            release_answer=False,
            semantic_support="unassessed",
            original_verified=True,
            **meta,
            focus=[a, b],
            start_char=start,
            end_char=end,
            text=text,
            blocks=blocks,
            selection=selection,
            receipt=receipt,
        )

    def measure(self, data):
        """Resolve both operands from reverified original text. Never accept quote or value fields."""
        import readings

        require(type(data) is dict and set(data) == {"proof", "calculation"}, "缺少定位清单或算式")
        verified = self.verify(data["proof"])
        try:
            if data["calculation"] is None:
                result = dict(
                    mode="manual_arithmetic",
                    answer=None,
                    release_answer=False,
                    semantic_support="unassessed",
                    readings_version=readings.version(),
                    measurements=[
                        reading for item in verified["items"] for reading in readings.extract(item)
                    ],
                )
            else:
                result = readings.calculate(verified["items"], data["calculation"])
        except readings.MeasurementError as e:
            raise Reject(str(e)) from e
        self.check()
        return result

    def search(self, data):
        start = time.perf_counter()
        self.check()
        q = request(data)
        ids, ts, expression, hit = self.ranked(q)
        items = [self.recover(i, s)[0] for i, s in ids]
        size = self._accept(items)
        return dict(
            mode="evidence",
            answer=None,
            release_answer=False,
            method="FTS5 BM25 · CPU",
            revision=self.revision,
            query=q,
            terms=list(ts),
            expression=expression,
            cache_hit=hit,
            elapsed_ms=round(1000 * (time.perf_counter() - start), 2),
            raw_characters=size,
            items=items,
            message=(
                "已核实原页和区间，内容是否支持你的判断仍需阅读。"
                if items
                else "没有找到匹配片段。请放宽筛选、改用英文关键词或启用中英扩展。没有命中并不能证明事实不存在。"
            ),
        )

    def preview(self, loc):
        self.check()
        require(type(loc) is str and loc in self.locators, "定位已失效，请再次检索")
        item, image = self.recover(self.locators[loc], 0, True)
        require(loc == item["locator"], "定位变化")
        self.check()
        return image


def decode_json(b):
    def unique(items):
        require(len(items) == len(dict(items)), "存在重复字段")
        return dict(items)

    try:

        def illegal(value):
            raise Reject("非法数字")

        return json.loads(b.decode("utf-8-sig"), object_pairs_hook=unique, parse_constant=illegal)
    except (ValueError, UnicodeError, RecursionError) as ex:
        raise Reject("JSON 格式不正确") from ex


class API(http.server.BaseHTTPRequestHandler):
    server_version = "ScholarKernel/1"
    sys_version = ""

    def setup(self):
        super().setup()
        self.connection.settimeout(6)

    def log_message(self, *args):
        pass

    def reply(self, status, b, mime="application/json; charset=utf-8"):
        if not isinstance(b, bytes):
            b = canonical(b).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(b)))
        self.send_header("Cache-Control", "no-store, max-age=0")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; img-src 'self' blob: data:; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'",
        )
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Connection", "close")
        self.end_headers()
        self.wfile.write(b)

    def check_origin(self, post=False):
        host = "127.0.0.1:" + str(self.server.server_port)
        if self.headers.get_all("Host", []) != [host] or self.headers.get_all(
            "Origin", ["http://" + host]
        ) != ["http://" + host]:
            return False
        if self.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none"):
            return False
        if post:
            supplied = self.headers.get("X-Scholar-Token", "")
            return supplied.isascii() and hmac.compare_digest(supplied, self.server.secret)
        return True

    def do_GET(self):
        if not self.check_origin():
            return self.reply(403, {"error": "只允许从本机页面访问"})
        assets = {
            "/": ("index.html", "text/html; charset=utf-8"),
            "/app.js": ("app.js", "text/javascript; charset=utf-8"),
            "/style.css": ("style.css", "text/css; charset=utf-8"),
        }
        if self.path not in assets:
            return self.reply(404, {"error": "找不到资源"})
        f, mime = assets[self.path]
        b = (HERE / f).read_bytes()
        if f == "index.html":
            b = b.replace(b"@@SESSION@@", self.server.secret.encode("ascii"))
        self.reply(200, b, mime)

    def do_POST(self):
        # Drain a bounded body before rejecting it, so Windows can deliver the HTTP error before closing.
        sizes = self.headers.get_all("Content-Length", [])
        if (
            len(sizes) != 1
            or not re.fullmatch("[0-9]{1,5}", sizes[0])
            or self.headers.get("Transfer-Encoding")
        ):
            return self.reply(413, {"error": "请缩短请求"})
        raw = self.rfile.read(int(sizes[0]))
        if len(raw) > 16384:
            return self.reply(413, {"error": "请缩短请求"})
        if not self.check_origin(True):
            return self.reply(403, {"error": "请从当前本机服务重新打开页面"})
        if self.path not in (
            "/api/search",
            "/api/page",
            "/api/status",
            "/api/verify",
            "/api/measure",
            "/api/passage",
            "/api/replay",
            "/api/import-v2",
        ):
            return self.reply(404, {"error": "接口不存在"})
        if self.headers.get_content_type() != "application/json" or self.headers.get(
            "Transfer-Encoding"
        ):
            return self.reply(415, {"error": "只接受 JSON"})
        try:
            require(len(raw) == int(sizes[0]), "请求未完整到达")
            data = decode_json(raw)
            if self.path == "/api/status":
                require(data == {}, "状态查询不需要参数")
                return self.reply(200, self.server.archive.stats())
            if self.path in ("/api/passage", "/api/replay"):
                return self.reply(
                    200, self.server.archive.passage(data, replay=self.path == "/api/replay")
                )
            if self.path == "/api/import-v2":
                return self.reply(200, self.server.archive.import_v2(data))
            if self.path == "/api/measure":
                return self.reply(200, self.server.archive.measure(data))
            if self.path == "/api/verify":
                return self.reply(200, self.server.archive.verify(data))
            if self.path == "/api/page":
                require(type(data) is dict and set(data) == {"locator"}, "请使用当前结果中的定位符")
                return self.reply(200, self.server.archive.preview(data["locator"]), "image/png")
            return self.reply(200, self.server.archive.search(data))
        except Reject as e:
            return self.reply(400, {"error": str(e), "answer": None, "release_answer": False})
        except (ConnectionAbortedError, ConnectionResetError, BrokenPipeError):
            return
        except Exception as exc:
            print("受控拒绝 / " + type(exc).__name__, file=sys.stderr)
            return self.reply(
                503,
                {
                    "error": "无法核实本地原件或索引，已停止返回结果。请检查 F 盘与依赖。",
                    "answer": None,
                    "release_answer": False,
                },
            )


class Loopback(http.server.HTTPServer):
    # One request owner. PDFium is not thread safe. No query strings or paper text are logged.
    allow_reuse_address = False

    def handle_error(self, request, client_address):
        print("本机请求未完成，请重新查询。", file=sys.stderr)


def make_server(archive, port):
    require(type(port) is int and 0 <= port <= 65535, "端口无效")
    server = Loopback(("127.0.0.1", port), API)
    server.archive = archive
    server.secret = secrets.token_hex(32)
    return server


def main():
    # Windows WMI can hang before PDFium loads. The fallback uses sys.getwindowsversion.
    if sys.platform == "win32":
        import platform

        if hasattr(platform, "_wmi"):
            platform._wmi = None
    ap = argparse.ArgumentParser(description="ScholarKernel · v634 离线证据检索")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("serve")
    s.add_argument("--port", type=int, default=0)
    s.add_argument("--open", action="store_true")
    q = sub.add_parser("search")
    q.add_argument("query")
    q.add_argument("--topic", choices=sorted(TOPICS))
    q.add_argument("--work-id")
    q.add_argument("--year-from", type=int)
    q.add_argument("--year-to", type=int)
    q.add_argument("--expand", action="store_true")
    q.add_argument("--all", action="store_true")
    q.add_argument("--limit", default=5, type=int)
    sub.add_parser("status")
    sub.add_parser("verify", help="从标准输入读取同版本的证据标识清单并逐条回源核对")
    sub.add_parser("measure", help="从标准输入读取已核验片段标识和人工确认的算式")
    sub.add_parser("passage", help="从标准输入读取单条定位清单和可选的同页半开区间")
    sub.add_parser("replay", help="重读同一原页并核对连续区间凭证")
    sub.add_parser("import-v2", help="按 v2 定位符重新核对原件并生成当前版本的记录")
    args = ap.parse_args()
    archive = Archive()
    try:
        archive.open()
        if args.cmd == "status":
            print(canonical(archive.stats()))
        elif args.cmd in ("verify", "measure", "passage", "replay", "import-v2"):
            payload = sys.stdin.buffer.read(16385)
            require(len(payload) <= 16384, "请缩短请求")
            action = {
                "verify": archive.verify,
                "measure": archive.measure,
                "passage": archive.passage,
                "replay": lambda data: archive.passage(data, replay=True),
                "import-v2": archive.import_v2,
            }[args.cmd]
            print(canonical(action(decode_json(payload))))
        elif args.cmd == "search":
            f = {
                k: getattr(args, k)
                for k in ("topic", "work_id", "year_from", "year_to")
                if getattr(args, k) is not None
            }
            print(
                canonical(
                    archive.search(
                        dict(
                            query=args.query,
                            filters=f,
                            expand=args.expand,
                            match="all" if args.all else "any",
                            limit=args.limit,
                        )
                    )
                )
            )
        else:
            with make_server(archive, args.port) as srv:
                url = "http://127.0.0.1:" + str(srv.server_port) + "/"
                print(
                    "ScholarKernel  ·  1,000 篇离线证据检索\n"
                    + url
                    + "\n本窗口保持打开。按 Ctrl+C 结束服务。",
                    flush=True,
                )
                if args.open:
                    webbrowser.open(url, new=2)
                srv.serve_forever()
    except KeyboardInterrupt:
        pass
    except (Reject, OSError, sqlite3.Error) as e:
        print("未完成。" + str(e), file=sys.stderr)
        return 2
    finally:
        archive.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
