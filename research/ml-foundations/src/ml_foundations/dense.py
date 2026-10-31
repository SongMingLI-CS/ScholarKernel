"""Dense retrieval primitives using fixed vectors; no embedding model is downloaded."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence


def cosine_similarity(left: Sequence[float], right: Sequence[float]) -> float:
    if len(left) != len(right):
        raise ValueError("vector dimension mismatch")
    if not left:
        raise ValueError("vectors must not be empty")
    a = [float(value) for value in left]
    b = [float(value) for value in right]
    if any(not math.isfinite(value) for value in (*a, *b)):
        raise ValueError("vector values must be finite")
    norm_left = math.sqrt(sum(value * value for value in a))
    norm_right = math.sqrt(sum(value * value for value in b))
    if norm_left == 0 or norm_right == 0:
        return 0.0
    return sum(x * y for x, y in zip(a, b, strict=True)) / (norm_left * norm_right)


def rank_by_cosine(query: Sequence[float], documents: Mapping[str, Sequence[float]], top_k: int | None = None) -> list[tuple[str, float]]:
    if top_k is not None and top_k < 0:
        raise ValueError("top_k must be non-negative")
    ranked = [(str(doc_id), cosine_similarity(query, vector)) for doc_id, vector in documents.items()]
    ranked.sort(key=lambda row: (-row[1], row[0]))
    return ranked if top_k is None else ranked[:top_k]
