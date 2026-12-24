"""Measure real read-only service calls on fixed neutral queries. Never emits source text."""

from __future__ import annotations
import sys
import time
import math
import hashlib
import statistics
import sqlite3
from pathlib import Path

if sys.platform == "win32":
    sys.modules["_wmi"] = None
from evidence import Archive, Reject, canonical, file_hash, require, sha

# An engineering workload only. No evaluation questions, relevance labels or score targets.
TERMS = (
    ("astronomy", "stellar spectra"),
    ("astronomy", "galaxy"),
    ("earth_climate", "lake surface temperature"),
    ("earth_climate", "sea ice"),
    ("education", "classroom"),
    ("education", "students"),
    ("language_learning", "vocabulary"),
    ("language_learning", "learning"),
    ("language_structure", "grammar"),
    ("language_structure", "language"),
    ("optimization", "optimization"),
    ("optimization", "algorithm"),
    ("speech_language", "speech"),
    ("speech_language", "language"),
    ("statistical_learning", "regression"),
    ("statistical_learning", "model"),
    ("translation", "translation"),
    ("translation", "words"),
)


def stats(values):
    require(bool(values), "没有样本")
    return dict(
        n=len(values),
        p50_ms=round(statistics.median(values), 3),
        p95_ms=round(sorted(values)[math.ceil(0.95 * len(values)) - 1], 3),
        max_ms=round(max(values), 3),
    )


def timed(f, *a):
    t = time.perf_counter_ns()
    r = f(*a)
    return r, (time.perf_counter_ns() - t) / 1000000


def check(r):
    require(
        r["release_answer"] is False
        and r["answer"] is None
        and 0 < len(r["items"]) <= 5
        and r["raw_characters"] <= 5250,
        "预算或发布状态错误",
    )
    return [dict(window_id=v["window_id"], locator=v["locator"]) for v in r["items"]]


def main():
    a = Archive()
    try:
        _, startup = timed(a.open)
        sets = []
        for topic, term in TERMS:
            sets.append(dict(query=term, filters=dict(topic=topic)))
        for term in ("湖面温度", "恒星光谱", "降水", "积雪", "语音", "翻译"):
            sets.append(dict(query=term, expand=True, match="all"))
        log = []
        for q in sets:
            r, first = timed(a.search, q)
            refs = check(r)
            same, second = timed(a.search, q)
            require(
                check(same) == refs and not r["cache_hit"] and same["cache_hit"], "不同次命中不一致"
            )
            replay, recheck = timed(a.verify, dict(revision=a.revision, references=refs))
            require(check(replay) == refs, "定位复查失败")
            image, png = timed(a.preview, refs[0]["locator"])
            require(image.startswith(b"\x89PNG\r\n\x1a\n"), "预览无效")
            require(
                all(
                    z["original_verified"]
                    and z["semantic_support"] == "unassessed"
                    and z["span_sha256"] == sha(z["text"])
                    and len(z["text"]) == z["end_char"] - z["start_char"]
                    and ("filters" not in q or q["filters"]["topic"] == z["topic"])
                    for z in r["items"]
                ),
                "来源不符",
            )
            log.append(
                dict(
                    query=q,
                    first=first,
                    repeat=second,
                    verify=recheck,
                    preview=png,
                    n=len(refs),
                    chars=r["raw_characters"],
                    ids_sha256=sha(canonical(refs)),
                    preview_sha256=hashlib.sha256(image).hexdigest(),
                )
            )
        require(not a.search({"query": "zzxqabsentcandidatemn"})["items"], "无匹配对照失败")
        try:
            a.search({"query": "temperature", "mode": "answer"})
        except Reject:
            pass
        else:
            raise RuntimeError("回答门禁失效")
        print(
            canonical(
                dict(
                    scope=a.stats(),
                    start_ms=round(startup, 3),
                    summary={
                        k: stats([z[k] for z in log])
                        for k in ("first", "repeat", "verify", "preview")
                    },
                    candidate_count=sum(z["n"] for z in log),
                    negative_controls=2,
                    python=sys.version,
                    sqlite=sqlite3.sqlite_version,
                    benchmark_sha256=file_hash(Path(__file__)),
                    method="Single-process in-memory API, nearest-rank P95. First = rank cache miss. OS cache not cleared. Repeated searches re-read the PDFs. No generation or network. No relevance judgements.",
                    calls=log,
                )
            )
        )
    finally:
        a.close()


if __name__ == "__main__":
    main()
