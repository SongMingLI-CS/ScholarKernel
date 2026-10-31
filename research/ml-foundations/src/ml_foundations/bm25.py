"""Small BM25 index for learning and deterministic classroom fixtures."""

from __future__ import annotations

import math
import re
from collections import Counter
from collections.abc import Iterable


_SEGMENTS = re.compile(r"[\u3400-\u9fff]+|[a-zA-Z0-9]+")


def tokenize(text: str) -> list[str]:
    """Tokenize Latin words and Chinese adjacent-character bigrams."""
    tokens: list[str] = []
    for segment in _SEGMENTS.findall(text.lower()):
        if "\u3400" <= segment[0] <= "\u9fff":
            tokens.extend(segment[i:i + 2] for i in range(len(segment) - 1))
            if len(segment) == 1:
                tokens.append(segment)
        else:
            tokens.append(segment)
    return tokens


class BM25Index:
    """BM25 Okapi scoring with fixed k1/b and deterministic ID tie-breaking."""

    def __init__(self, documents: Iterable[tuple[str, str]], k1: float = 1.2, b: float = 0.75):
        if not math.isfinite(k1) or k1 < 0:
            raise ValueError("k1 must be finite and non-negative")
        if not math.isfinite(b) or not 0 <= b <= 1:
            raise ValueError("b must be between 0 and 1")
        rows = list(documents)
        ids = [str(doc_id) for doc_id, _ in rows]
        if len(ids) != len(set(ids)):
            raise ValueError("document IDs must be unique")
        self.k1 = float(k1)
        self.b = float(b)
        self.documents = [(str(doc_id), text) for doc_id, text in rows]
        self.tokens = [tokenize(text) for _, text in self.documents]
        self.lengths = [len(tokens) for tokens in self.tokens]
        self.average_length = sum(self.lengths) / len(self.lengths) if self.lengths else 0.0
        self.document_frequency: Counter[str] = Counter(
            term for doc_tokens in self.tokens for term in set(doc_tokens)
        )

    def score(self, query: str, document_index: int) -> float:
        if not 0 <= document_index < len(self.documents):
            raise IndexError("document index out of range")
        query_terms = set(tokenize(query))
        frequencies = Counter(self.tokens[document_index])
        n_documents = len(self.documents)
        length = self.lengths[document_index]
        score = 0.0
        for term in query_terms:
            frequency = frequencies[term]
            if frequency == 0:
                continue
            df = self.document_frequency[term]
            idf = math.log(1.0 + (n_documents - df + 0.5) / (df + 0.5))
            denominator = frequency + self.k1 * (1 - self.b + self.b * length / max(self.average_length, 1.0))
            score += idf * frequency * (self.k1 + 1) / denominator
        return score

    def search(self, query: str, top_k: int | None = None) -> list[tuple[str, float]]:
        if top_k is not None and top_k < 0:
            raise ValueError("top_k must be non-negative")
        rows = [(doc_id, self.score(query, index)) for index, (doc_id, _text) in enumerate(self.documents)]
        rows.sort(key=lambda row: (-row[1], row[0]))
        return rows if top_k is None else rows[:top_k]
