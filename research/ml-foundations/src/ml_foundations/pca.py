"""PCA via a centered covariance matrix and symmetric eigendecomposition."""

from __future__ import annotations

import numpy as np


class PCA:
    def __init__(self, n_components: int | None = None):
        self.n_components = n_components

    def fit(self, x):
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or features.shape[0] < 2 or features.shape[1] == 0:
            raise ValueError("X must have at least two samples and one feature")
        if not np.isfinite(features).all():
            raise ValueError("X must contain only finite values")
        maximum = min(features.shape)
        components = maximum if self.n_components is None else self.n_components
        if not isinstance(components, int) or isinstance(components, bool) or not 1 <= components <= maximum:
            raise ValueError("n_components must be between 1 and min(n_samples, n_features)")
        self.mean_ = features.mean(axis=0)
        centered = features - self.mean_
        covariance = centered.T @ centered / (len(features) - 1)
        eigenvalues, eigenvectors = np.linalg.eigh(covariance)
        order = np.argsort(eigenvalues)[::-1]
        eigenvalues = np.maximum(eigenvalues[order], 0.0)
        eigenvectors = eigenvectors[:, order]
        # Eigenvector signs are arbitrary; pin one dominant loading positive for reproducible output.
        for column in range(eigenvectors.shape[1]):
            pivot = np.argmax(np.abs(eigenvectors[:, column]))
            if eigenvectors[pivot, column] < 0:
                eigenvectors[:, column] *= -1
        self.components_ = eigenvectors[:, :components].T
        self.explained_variance_ = eigenvalues[:components]
        total_variance = float(eigenvalues.sum())
        self.explained_variance_ratio_ = self.explained_variance_ / total_variance if total_variance else np.zeros(components)
        return self

    def transform(self, x) -> np.ndarray:
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or features.shape[1] != len(self.mean_):
            raise ValueError("X has incompatible shape")
        return (features - self.mean_) @ self.components_.T

    def inverse_transform(self, x) -> np.ndarray:
        coordinates = np.asarray(x, dtype=float)
        if coordinates.ndim != 2 or coordinates.shape[1] != len(self.components_):
            raise ValueError("X has incompatible shape")
        return coordinates @ self.components_ + self.mean_
