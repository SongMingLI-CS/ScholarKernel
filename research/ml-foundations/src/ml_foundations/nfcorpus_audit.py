"""Recompute descriptive checks from already saved NFCorpus ranking JSONL files."""

from __future__ import annotations

import itertools
import json
import math
from pathlib import Path
from typing import Any, Mapping


def read_rankings(path: str | Path) -> dict[str, dict[str, Any]]:
    """Load JSONL rows keyed by query ID and reject malformed or duplicate rows."""
    rows: dict[str, dict[str, Any]] = {}
    with Path(path).open(encoding="utf-8") as handle:
        for line_number, line in enumerate(handle, start=1):
            if not line.strip():
                continue
            try:
                row = json.loads(line)
            except json.JSONDecodeError as exc:
                raise ValueError(f"invalid JSON at {path}:{line_number}") from exc
            query_id = row.get("query_id")
            if not isinstance(query_id, str) or not query_id:
                raise ValueError(f"missing query_id at {path}:{line_number}")
            if query_id in rows:
                raise ValueError(f"duplicate query_id {query_id!r} at {path}:{line_number}")
            rows[query_id] = row
    if not rows:
        raise ValueError(f"no ranking rows in {path}")
    return rows


def ndcg_at_k(ranking: list[dict[str, Any]], qrels: Mapping[str, Any], k: int = 10) -> float:
    """Compute TREC/BEIR graded nDCG using relevance grades as linear gains."""
    if k <= 0:
        raise ValueError("k must be positive")
    gains = {str(doc_id): max(0.0, float(relevance)) for doc_id, relevance in qrels.items()}
    if any(not math.isfinite(relevance) for relevance in gains.values()):
        raise ValueError("qrels relevance values must be finite")
    dcg = 0.0
    seen: set[str] = set()
    for rank, hit in enumerate(ranking[:k], start=1):
        doc_id = str(hit["doc_id"])
        if doc_id in seen:
            raise ValueError(f"duplicate document {doc_id!r} in ranking")
        seen.add(doc_id)
        relevance = gains.get(doc_id, 0.0)
        dcg += relevance / math.log2(rank + 1)
    ideal = sorted((relevance for relevance in gains.values() if relevance > 0), reverse=True)[:k]
    idcg = sum(relevance / math.log2(rank + 1) for rank, relevance in enumerate(ideal, start=1))
    return dcg / idcg if idcg else 0.0


def legacy_n_exp_over_binary_at_k(ranking: list[dict[str, Any]], qrels: Mapping[str, Any], k: int = 10) -> float:
    """Reproduce the stored formula: exponential DCG divided by binary IDCG."""
    if k <= 0:
        raise ValueError("k must be positive")
    gains = {str(doc_id): max(0.0, float(relevance)) for doc_id, relevance in qrels.items()}
    dcg = sum((2.0**gains.get(str(hit["doc_id"]), 0.0) - 1.0) / math.log2(rank + 1)
              for rank, hit in enumerate(ranking[:k], start=1))
    relevant_count = sum(relevance > 0 for relevance in gains.values())
    binary_idcg = sum(1.0 / math.log2(rank + 1) for rank in range(1, min(relevant_count, k) + 1))
    return dcg / binary_idcg if binary_idcg else 0.0


def _validate_row(query_id: str, row: Mapping[str, Any]) -> tuple[dict[str, float], list[str], list[str]]:
    if str(row.get("query_id")) != query_id:
        raise ValueError(f"query ID key mismatch for {query_id!r}")
    qrels_raw = row.get("qrels")
    candidates_raw = row.get("rerank_candidate_ids")
    ranking_raw = row.get("ranking")
    if not isinstance(qrels_raw, dict) or not isinstance(candidates_raw, list) or not isinstance(ranking_raw, list):
        raise ValueError(f"missing qrels, rerank_candidate_ids, or ranking for {query_id!r}")
    qrels = {str(doc_id): float(relevance) for doc_id, relevance in qrels_raw.items()}
    if any(not math.isfinite(value) or value < 0 for value in qrels.values()):
        raise ValueError(f"invalid qrels relevance for {query_id!r}")
    candidates = [str(doc_id) for doc_id in candidates_raw]
    ranking = [str(hit["doc_id"]) for hit in ranking_raw]
    if len(candidates) != len(set(candidates)):
        raise ValueError(f"duplicate candidate IDs for {query_id!r}")
    if len(ranking) != len(set(ranking)):
        raise ValueError(f"duplicate ranked document IDs for {query_id!r}")
    if not set(ranking).issubset(candidates):
        raise ValueError(f"ranking contains IDs outside the candidate pool for {query_id!r}")
    return qrels, candidates, ranking


def _mean(values: list[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def summarize_ranking_system(rows: Mapping[str, Mapping[str, Any]], k: int = 10) -> dict[str, Any]:
    """Recompute standard nDCG for one saved ranking file without candidate metadata."""
    if not rows:
        raise ValueError("ranking system must contain at least one query")
    values: list[float] = []
    stored_values: list[float] = []
    for query_id, row in rows.items():
        if str(row.get("query_id")) != query_id or not isinstance(row.get("qrels"), dict) or not isinstance(row.get("ranking"), list):
            raise ValueError(f"invalid ranking record for {query_id!r}")
        values.append(ndcg_at_k(row["ranking"], row["qrels"], k))
        stored = row.get("metrics", {}).get(f"nDCG@{k}")
        if stored is not None:
            stored_values.append(float(stored))
    return {
        "query_count": len(values),
        "mean_trec_linear_ndcg": _mean(values),
        "mean_saved_ndcg": _mean(stored_values),
        "saved_ndcg_values_above_one": sum(value > 1 for value in stored_values),
    }


def _delta_label(value: float, tolerance: float = 1e-12) -> str:
    if value > tolerance:
        return "improved"
    if value < -tolerance:
        return "declined"
    return "tied"


def analyze_reranker_outputs(
    pretrained: Mapping[str, Mapping[str, Any]],
    fine_tuned: Mapping[str, Mapping[str, Mapping[str, Any]]],
) -> dict[str, Any]:
    """Check paired rankings and summarize candidate coverage and saved model seeds."""
    if not pretrained or not fine_tuned:
        raise ValueError("pretrained rankings and at least one fine-tuned seed are required")
    query_ids = set(pretrained)
    seed_names = sorted(fine_tuned)
    for name in seed_names:
        if set(fine_tuned[name]) != query_ids:
            raise ValueError(f"query IDs differ for seed {name!r}")

    query_records: dict[str, dict[str, Any]] = {}
    seed_scores: dict[str, dict[str, list[float]]] = {name: {} for name in seed_names}
    coverage_recalls: list[float] = []
    coverage_counts = {"complete": 0, "partial": 0, "zero": 0}
    relevance_groups = {"one": [], "two_to_three": [], "four_or_more": []}
    word_groups = {"short_le_1": [], "medium_2_to_4": [], "long_ge_5": []}
    stored_metric_deltas: list[float] = []
    legacy_stored_metric_deltas: list[float] = []
    stored_metric_values: list[float] = []
    stored_metrics_by_system: dict[str, list[float]] = {"pretrained": []}

    for query_id in sorted(query_ids):
        base_qrels, base_candidates, base_ranking_ids = _validate_row(query_id, pretrained[query_id])
        base_ranking = pretrained[query_id]["ranking"]
        relevant = {doc_id for doc_id, grade in base_qrels.items() if grade > 0}
        covered = relevant.intersection(base_candidates)
        candidate_recall = len(covered) / len(relevant) if relevant else 0.0
        coverage_recalls.append(candidate_recall)
        coverage_counts["zero" if not covered else "complete" if len(covered) == len(relevant) else "partial"] += 1
        qrel_count = len(relevant)
        relevance_group = "one" if qrel_count == 1 else "two_to_three" if qrel_count <= 3 else "four_or_more"
        relevance_groups[relevance_group].append(query_id)
        query_text = str(pretrained[query_id].get("query", ""))
        word_count = len(query_text.split())
        word_group = "short_le_1" if word_count <= 1 else "medium_2_to_4" if word_count <= 4 else "long_ge_5"
        word_groups[word_group].append(query_id)
        base_score = ndcg_at_k(base_ranking, base_qrels, 10)
        stored = pretrained[query_id].get("metrics", {}).get("nDCG@10")
        if stored is not None:
            stored_value = float(stored)
            stored_metric_values.append(stored_value)
            stored_metrics_by_system["pretrained"].append(stored_value)
            stored_metric_deltas.append(abs(base_score - stored_value))
            legacy_stored_metric_deltas.append(abs(legacy_n_exp_over_binary_at_k(base_ranking, base_qrels, 10) - stored_value))
        query_records[query_id] = {
            "relevant_count": len(relevant),
            "candidate_relevant_count": len(covered),
            "candidate_recall": candidate_recall,
            "pretrained_ndcg_at_10": base_score,
            "seed_ndcg_at_10": {},
        }

        for name in seed_names:
            row = fine_tuned[name][query_id]
            qrels, candidates, _ranking_ids = _validate_row(query_id, row)
            if qrels != base_qrels:
                raise ValueError(f"qrels differ for seed {name!r}, query {query_id!r}")
            if candidates != base_candidates:
                raise ValueError(f"candidate IDs differ for seed {name!r}, query {query_id!r}")
            score = ndcg_at_k(row["ranking"], qrels, 10)
            stored_seed_metric = row.get("metrics", {}).get("nDCG@10")
            if stored_seed_metric is not None:
                stored_value = float(stored_seed_metric)
                stored_metric_values.append(stored_value)
                stored_metrics_by_system.setdefault(name, []).append(stored_value)
                stored_metric_deltas.append(abs(score - stored_value))
                legacy_stored_metric_deltas.append(abs(legacy_n_exp_over_binary_at_k(row["ranking"], qrels, 10) - stored_value))
            seed_scores[name][query_id] = [score]
            query_records[query_id]["seed_ndcg_at_10"][name] = score

    per_seed: dict[str, dict[str, Any]] = {}
    all_seed_deltas: list[float] = []
    for name in seed_names:
        deltas = [seed_scores[name][qid][0] - query_records[qid]["pretrained_ndcg_at_10"] for qid in sorted(query_ids)]
        all_seed_deltas.extend(deltas)
        per_seed[name] = {
            "query_count": len(deltas),
            "mean_ndcg_at_10": _mean([seed_scores[name][qid][0] for qid in sorted(query_ids)]),
            "mean_delta_vs_pretrained": _mean(deltas),
            "delta_counts": {label: sum(_delta_label(value) == label for value in deltas) for label in ("improved", "declined", "tied")},
        }

    ensemble_deltas = [
        _mean([query_records[qid]["seed_ndcg_at_10"][name] for name in seed_names]) - query_records[qid]["pretrained_ndcg_at_10"]
        for qid in sorted(query_ids)
    ]
    pairwise_jaccard: dict[str, float] = {}
    for left, right in itertools.combinations(seed_names, 2):
        scores = []
        for query_id in sorted(query_ids):
            left_ids = set(row["doc_id"] for row in fine_tuned[left][query_id]["ranking"][:10])
            right_ids = set(row["doc_id"] for row in fine_tuned[right][query_id]["ranking"][:10])
            union = left_ids | right_ids
            scores.append(len(left_ids & right_ids) / len(union) if union else 1.0)
        pairwise_jaccard[f"{left}__{right}"] = _mean(scores)

    def grouped_deltas(groups: Mapping[str, list[str]]) -> dict[str, dict[str, Any]]:
        return {
            name: {
                "query_count": len(ids),
                "mean_ensemble_delta_vs_pretrained": _mean([
                    _mean([query_records[qid]["seed_ndcg_at_10"][seed] for seed in seed_names])
                    - query_records[qid]["pretrained_ndcg_at_10"] for qid in ids
                ]),
            }
            for name, ids in groups.items()
        }

    return {
        "query_count": len(query_ids),
        "seed_names": seed_names,
        "pretrained_mean_ndcg_at_10": _mean([query_records[qid]["pretrained_ndcg_at_10"] for qid in sorted(query_ids)]),
        "mean_seed_ndcg_at_10": _mean([per_seed[name]["mean_ndcg_at_10"] for name in seed_names]),
        "mean_seed_delta_vs_pretrained": _mean(all_seed_deltas),
        "mean_seed_delta_counts": {label: sum(_delta_label(value) == label for value in ensemble_deltas) for label in ("improved", "declined", "tied")},
        "mean_candidate_recall": _mean(coverage_recalls),
        "candidate_coverage_counts": coverage_counts,
        "per_seed": per_seed,
        "relevance_count_groups": grouped_deltas(relevance_groups),
        "query_word_count_groups_posthoc": grouped_deltas(word_groups),
        "pairwise_top10_jaccard": pairwise_jaccard,
        "max_abs_saved_ndcg_delta_vs_trec_linear_gain": max(stored_metric_deltas, default=0.0),
        "max_abs_saved_ndcg_delta_vs_legacy_exp_over_binary_formula": max(legacy_stored_metric_deltas, default=0.0),
        "saved_ndcg_values_above_one": sum(value > 1.0 for value in stored_metric_values),
        "saved_metric_diagnostics": {
            name: {
                "count": len(values),
                "mean": _mean(values),
                "max": max(values, default=0.0),
                "count_above_one": sum(value > 1.0 for value in values),
            }
            for name, values in stored_metrics_by_system.items()
        },
        "candidate_pool_identical_across_seeds": True,
        "query_records": query_records,
    }
