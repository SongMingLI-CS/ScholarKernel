"""Brute-force K-nearest-neighbor classifier for small teaching datasets."""

from __future__ import annotations

from collections import Counter

import numpy as np


class KNNClassifier:
    def __init__(self, k: int = 3):
        if not isinstance(k, int) or isinstance(k, bool) or k <= 0:
            raise ValueError("k must be a positive integer")
        self.k = k

    def fit(self, x, y):
        features = np.asarray(x, dtype=float)
        labels = np.asarray(y)
        if features.ndim != 2 or labels.ndim != 1 or len(features) != len(labels) or not len(labels):
            raise ValueError("X must be 2D and y must be a matching non-empty 1D array")
        if self.k > len(labels):
            raise ValueError("k cannot exceed the training set size")
        if not np.isfinite(features).all():
            raise ValueError("X must contain only finite values")
        self.x_ = features.copy()
        self.y_ = labels.copy()
        return self

    def predict(self, x) -> list:
        queries = np.asarray(x, dtype=float)
        if queries.ndim != 2 or queries.shape[1] != self.x_.shape[1]:
            raise ValueError("X has incompatible shape")
        predictions = []
        for query in queries:
            distances = np.linalg.norm(self.x_ - query, axis=1)
            nearest = np.argsort(distances, kind="stable")[: self.k]
            counts = Counter(self.y_[nearest].tolist())
            highest_vote = max(counts.values())
            winners = [label for label, count in counts.items() if count == highest_vote]
            predictions.append(min(winners, key=lambda label: str(label)))
        return predictions
