"""Shared saved-order retrieval metrics: TREC ndcg_cut linear qrel gain, rel > 0.

Missing/unjudged documents have zero gain. Duplicate IDs are invalid. Macro
aggregation must use the same fixed query universe, including zero-hit queries.
"""
from __future__ import annotations

import math
from collections.abc import Mapping, Sequence

PROTOCOL = 'trec-linear-gain-v2'


def ndcg_at_k(ranked_ids: Sequence[str], qrels: Mapping[str, float], k: int = 10) -> float:
    if not isinstance(k, int) or isinstance(k, bool) or k <= 0:
        raise ValueError('k must be a positive integer')
    if len(ranked_ids) != len(set(ranked_ids)):
        raise ValueError('duplicate ranked document IDs')
    gains = {doc: float(grade) for doc, grade in qrels.items()}
    if any(not math.isfinite(value) or value < 0 for value in gains.values()):
        raise ValueError('qrels must contain finite non-negative relevance grades')
    dcg = sum(gains.get(doc, 0.0) / math.log2(rank + 2) for rank, doc in enumerate(ranked_ids[:k]))
    ideal = sorted(gains.values(), reverse=True)[:k]
    idcg = sum(gain / math.log2(rank + 2) for rank, gain in enumerate(ideal))
    return dcg / idcg if idcg else 0.0


def query_metrics(ranked_ids: Sequence[str], qrels: Mapping[str, float]) -> dict:
    ndcg = ndcg_at_k(ranked_ids, qrels, 10)  # validate even an empty-positive query
    relevant = {doc for doc, grade in qrels.items() if grade > 0}
    if not relevant:
        return {'eligible': False}
    return {
        'eligible': True,
        'nDCG@10': ndcg,
        'MRR@10': next((1 / rank for rank, doc in enumerate(ranked_ids[:10], 1) if doc in relevant), 0.0),
        'no_relevant_in_top20': not bool(set(ranked_ids[:20]) & relevant),
        **{f'Recall@{k}': len(set(ranked_ids[:k]) & relevant) / len(relevant) for k in (5, 10, 20)},
    }


def rescore_rows(rows):
    """Replace legacy metrics in memory without changing the original records."""
    return [{**row, 'metrics': query_metrics([hit['doc_id'] for hit in row['ranking']], row['qrels'])} for row in rows]
