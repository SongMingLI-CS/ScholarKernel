"""K-Means with seeded point initialization and explicit empty-cluster handling."""

from __future__ import annotations

import numpy as np


class KMeans:
    def __init__(self, n_clusters: int = 2, max_iter: int = 100, random_state: int = 0, tol: float = 1e-6):
        if not isinstance(n_clusters, int) or isinstance(n_clusters, bool) or n_clusters <= 0:
            raise ValueError("n_clusters must be a positive integer")
        if not isinstance(max_iter, int) or max_iter <= 0:
            raise ValueError("max_iter must be a positive integer")
        if tol < 0 or not np.isfinite(tol):
            raise ValueError("tol must be finite and non-negative")
        self.n_clusters = n_clusters
        self.max_iter = max_iter
        self.random_state = random_state
        self.tol = tol

    def fit(self, x):
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or not len(features):
            raise ValueError("X must be a non-empty 2D array")
        if self.n_clusters > len(features):
            raise ValueError("n_clusters cannot exceed the number of samples")
        if not np.isfinite(features).all():
            raise ValueError("X must contain only finite values")
        rng = np.random.default_rng(self.random_state)
        centers = features[rng.choice(len(features), size=self.n_clusters, replace=False)].copy()
        previous_labels = None
        for _ in range(self.max_iter):
            distances = np.sum((features[:, None, :] - centers[None, :, :]) ** 2, axis=2)
            labels = np.argmin(distances, axis=1)
            new_centers = centers.copy()
            for cluster in range(self.n_clusters):
                members = features[labels == cluster]
                if len(members):
                    new_centers[cluster] = members.mean(axis=0)
                else:
                    nearest_distance = distances.min(axis=1)
                    new_centers[cluster] = features[int(np.argmax(nearest_distance))]
            movement = float(np.linalg.norm(new_centers - centers))
            centers = new_centers
            if previous_labels is not None and np.array_equal(labels, previous_labels):
                break
            if movement <= self.tol:
                break
            previous_labels = labels
        self.cluster_centers_ = centers
        self.labels_ = np.argmin(np.sum((features[:, None, :] - centers[None, :, :]) ** 2, axis=2), axis=1)
        self.inertia_ = float(np.sum((features - centers[self.labels_]) ** 2))
        self.n_iter_ = _ + 1
        return self

    def predict(self, x) -> np.ndarray:
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or features.shape[1] != self.cluster_centers_.shape[1]:
            raise ValueError("X has incompatible shape")
        distances = np.sum((features[:, None, :] - self.cluster_centers_[None, :, :]) ** 2, axis=2)
        return np.argmin(distances, axis=1)
