"""Small retrieval metrics with explicit cutoff and duplicate-ID contracts."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence, Set
from typing import TypeVar

DocumentId = TypeVar("DocumentId", str, int)


def _validate_k(k: int) -> None:
    if not isinstance(k, int) or isinstance(k, bool) or k <= 0:
        raise ValueError("k must be a positive integer")


def _unique_ranking(ranking: Sequence[DocumentId]) -> list[DocumentId]:
    rows = list(ranking)
    if len(rows) != len(set(rows)):
        raise ValueError("ranking contains duplicate document IDs")
    return rows


def precision_at_k(ranking: Sequence[DocumentId], relevant: Set[DocumentId], k: int) -> float:
    """P@K counts missing result slots as non-relevant (denominator is K)."""
    _validate_k(k)
    rows = _unique_ranking(ranking)
    return sum(doc_id in relevant for doc_id in rows[:k]) / k


def recall_at_k(ranking: Sequence[DocumentId], relevant: Set[DocumentId], k: int) -> float:
    _validate_k(k)
    if not relevant:
        return 0.0
    rows = _unique_ranking(ranking)
    return len(set(rows[:k]) & set(relevant)) / len(relevant)


def reciprocal_rank_at_k(ranking: Sequence[DocumentId], relevant: Set[DocumentId], k: int) -> float:
    _validate_k(k)
    for rank, doc_id in enumerate(_unique_ranking(ranking)[:k], start=1):
        if doc_id in relevant:
            return 1.0 / rank
    return 0.0


def average_precision(ranking: Sequence[DocumentId], relevant: Set[DocumentId]) -> float:
    """Untruncated AP; denominator is every judged relevant document."""
    if not relevant:
        return 0.0
    hits = 0
    precision_sum = 0.0
    for rank, doc_id in enumerate(_unique_ranking(ranking), start=1):
        if doc_id in relevant:
            hits += 1
            precision_sum += hits / rank
    return precision_sum / len(relevant)


def ndcg_at_k(ranking: Sequence[DocumentId], qrels: Mapping[DocumentId, float], k: int) -> float:
    """TREC/BEIR-style nDCG@K using qrel relevance grades as linear gains."""
    _validate_k(k)
    rows = _unique_ranking(ranking)
    gains = {doc_id: float(value) for doc_id, value in qrels.items()}
    if any(not math.isfinite(value) or value < 0 for value in gains.values()):
        raise ValueError("qrels values must be finite and non-negative")
    dcg = sum(gains.get(doc_id, 0.0) / math.log2(rank + 1) for rank, doc_id in enumerate(rows[:k], start=1))
    ideal = sorted((value for value in gains.values() if value > 0), reverse=True)[:k]
    idcg = sum(value / math.log2(rank + 1) for rank, value in enumerate(ideal, start=1))
    return dcg / idcg if idcg else 0.0
