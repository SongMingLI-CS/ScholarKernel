"""A small binary-split classification tree using weighted Gini impurity."""

from __future__ import annotations

from dataclasses import dataclass

import numpy as np


@dataclass
class _Node:
    label: object
    feature: int | None = None
    threshold: float | None = None
    left: "_Node | None" = None
    right: "_Node | None" = None

    @property
    def criterion(self) -> str:
        return "gini"


def _majority(labels: np.ndarray):
    values, counts = np.unique(labels, return_counts=True)
    return min((value for value, count in zip(values, counts, strict=True) if count == counts.max()), key=str)


def _gini(labels: np.ndarray) -> float:
    if not len(labels):
        return 0.0
    _values, counts = np.unique(labels, return_counts=True)
    probabilities = counts / len(labels)
    return float(1 - probabilities @ probabilities)


class DecisionTreeClassifier:
    def __init__(self, max_depth: int = 3, min_samples_split: int = 2):
        if not isinstance(max_depth, int) or max_depth < 0:
            raise ValueError("max_depth must be a non-negative integer")
        if not isinstance(min_samples_split, int) or min_samples_split < 2:
            raise ValueError("min_samples_split must be at least 2")
        self.max_depth = max_depth
        self.min_samples_split = min_samples_split

    def fit(self, x, y):
        features = np.asarray(x, dtype=float)
        labels = np.asarray(y)
        if features.ndim != 2 or labels.ndim != 1 or len(features) != len(labels) or not len(labels):
            raise ValueError("X must be 2D and y must be a matching non-empty 1D array")
        if not np.isfinite(features).all():
            raise ValueError("X must contain only finite values")
        self.n_features_in_ = features.shape[1]
        self.root_ = self._grow(features, labels, depth=0)
        return self

    def _grow(self, x: np.ndarray, y: np.ndarray, depth: int) -> _Node:
        node = _Node(label=_majority(y))
        if depth >= self.max_depth or len(y) < self.min_samples_split or len(np.unique(y)) == 1:
            return node
        parent_impurity = _gini(y)
        best: tuple[float, int, float, np.ndarray] | None = None
        for feature in range(x.shape[1]):
            unique = np.unique(x[:, feature])
            for threshold in (unique[:-1] + unique[1:]) / 2:
                left_mask = x[:, feature] <= threshold
                if not left_mask.any() or left_mask.all():
                    continue
                weight_left = left_mask.mean()
                impurity = weight_left * _gini(y[left_mask]) + (1 - weight_left) * _gini(y[~left_mask])
                gain = parent_impurity - impurity
                if best is None or gain > best[0] + 1e-15:
                    best = (gain, feature, float(threshold), left_mask)
        if best is None or best[0] <= 1e-15:
            return node
        _gain, feature, threshold, left_mask = best
        node.feature = feature
        node.threshold = threshold
        node.left = self._grow(x[left_mask], y[left_mask], depth + 1)
        node.right = self._grow(x[~left_mask], y[~left_mask], depth + 1)
        return node

    def predict(self, x) -> list:
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or features.shape[1] != self.n_features_in_:
            raise ValueError("X has incompatible shape")
        predictions = []
        for row in features:
            node = self.root_
            while node.feature is not None:
                node = node.left if row[node.feature] <= node.threshold else node.right
            predictions.append(node.label)
        return predictions
