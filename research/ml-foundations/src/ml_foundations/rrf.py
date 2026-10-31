"""Reciprocal Rank Fusion over ranked document IDs."""

from __future__ import annotations

import math
from collections.abc import Sequence
from typing import TypeVar

DocumentId = TypeVar("DocumentId", str, int)


def reciprocal_rank_fusion(
    rankings: Sequence[Sequence[DocumentId]],
    k: float = 60.0,
    top_k: int | None = None,
) -> list[tuple[DocumentId, float]]:
    """Score each unique candidate by sum(1 / (k + one_based_rank))."""
    if not math.isfinite(k) or k <= 0:
        raise ValueError("k must be finite and positive")
    if top_k is not None and top_k < 0:
        raise ValueError("top_k must be non-negative")
    scores: dict[DocumentId, float] = {}
    best_rank: dict[DocumentId, int] = {}
    for ranking in rankings:
        seen: set[DocumentId] = set()
        for zero_based_rank, document_id in enumerate(ranking):
            if document_id in seen:
                continue
            seen.add(document_id)
            rank = zero_based_rank + 1
            scores[document_id] = scores.get(document_id, 0.0) + 1.0 / (k + rank)
            best_rank[document_id] = min(best_rank.get(document_id, rank), rank)
    fused = sorted(scores.items(), key=lambda row: (-row[1], best_rank[row[0]], str(row[0])))
    return fused if top_k is None else fused[:top_k]
