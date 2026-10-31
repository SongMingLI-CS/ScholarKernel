#!/usr/bin/env python3
"""Recompute descriptive statistics from committed NFCorpus ranking JSONL files."""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "research" / "ml-foundations" / "src"))

from ml_foundations.nfcorpus_audit import analyze_reranker_outputs, read_rankings, summarize_ranking_system  # noqa: E402


PRETRAINED = "hybrid-rerank-pretrained.jsonl"
BASELINES = ("bm25.jsonl", "dense.jsonl", "hybrid.jsonl")
SEEDS = (
    "hybrid-rerank-finetuned-seed-20261030.jsonl",
    "hybrid-rerank-finetuned-seed-20261031.jsonl",
    "hybrid-rerank-finetuned-seed-20261032.jsonl",
)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(block)
    return digest.hexdigest()


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--artifact-dir",
        type=Path,
        default=ROOT / "docs" / "phase6" / "artifacts" / "nfcorpus",
        help="Directory holding the original saved ranking JSONL files.",
    )
    parser.add_argument(
        "--output",
        type=Path,
        default=ROOT / "research" / "ml-foundations" / "experiments" / "results" / "nfcorpus_reanalysis.json",
        help="Derived report path; original artifacts are only read.",
    )
    args = parser.parse_args()
    artifact_dir = args.artifact_dir.resolve()
    source_paths = [artifact_dir / name for name in (*BASELINES, PRETRAINED, *SEEDS)]
    if any(not path.is_file() for path in source_paths):
        parser.error("one or more required ranking JSONL files are missing")
    output_path = args.output.resolve()
    if output_path in {path.resolve() for path in source_paths}:
        parser.error("output path must not overwrite an input artifact")

    baseline_rows = {path.name: read_rankings(path) for path in source_paths[:len(BASELINES)]}
    pretrained_index = len(BASELINES)
    pretrained = read_rankings(source_paths[pretrained_index])
    fine_tuned = {path.stem.rsplit("-", 1)[-1]: read_rankings(path) for path in source_paths[pretrained_index + 1:]}
    for name, rows in baseline_rows.items():
        if set(rows) != set(pretrained):
            parser.error(f"query IDs differ for baseline {name}")
        if any(rows[qid].get("qrels") != pretrained[qid].get("qrels") for qid in pretrained):
            parser.error(f"qrels differ for baseline {name}")
    result = analyze_reranker_outputs(pretrained, fine_tuned)
    result["baseline_systems"] = {name: summarize_ranking_system(rows) for name, rows in baseline_rows.items()}
    result["analysis_scope"] = "descriptive recomputation from saved test rankings; no model inference, training, tuning, or causal claim"
    result["source_files"] = {path.name: {"sha256": sha256(path), "rows": len(rows)} for path, rows in zip(source_paths, [*baseline_rows.values(), pretrained, *fine_tuned.values()], strict=True)}

    output_path.parent.mkdir(parents=True, exist_ok=True)
    output_path.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({key: value for key, value in result.items() if key != "query_records"}, ensure_ascii=False, indent=2))
    print(f"Saved derived report: {output_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
