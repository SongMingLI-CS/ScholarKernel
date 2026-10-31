"""Linear regression with transparent batch gradient descent."""

from __future__ import annotations

import numpy as np


def _data(x, y):
    features = np.asarray(x, dtype=float)
    target = np.asarray(y, dtype=float)
    if features.ndim != 2 or target.ndim != 1 or len(features) != len(target) or not len(target):
        raise ValueError("X must be 2D and y must be a matching non-empty 1D array")
    if not np.isfinite(features).all() or not np.isfinite(target).all():
        raise ValueError("X and y must contain only finite values")
    return features, target


def least_squares(x, y) -> tuple[np.ndarray, float]:
    """Solve ordinary least squares with an unpenalized intercept."""
    features, target = _data(x, y)
    design = np.column_stack((np.ones(len(features)), features))
    params, *_ = np.linalg.lstsq(design, target, rcond=None)
    return params[1:], float(params[0])


class LinearRegressionGD:
    def __init__(self, learning_rate: float = 0.05, epochs: int = 2000):
        if learning_rate <= 0 or not np.isfinite(learning_rate):
            raise ValueError("learning_rate must be finite and positive")
        if not isinstance(epochs, int) or epochs <= 0:
            raise ValueError("epochs must be a positive integer")
        self.learning_rate = learning_rate
        self.epochs = epochs

    def fit(self, x, y):
        features, target = _data(x, y)
        self.coef_ = np.zeros(features.shape[1], dtype=float)
        self.intercept_ = 0.0
        self.loss_history_ = []
        n = len(target)
        for _ in range(self.epochs):
            error = features @ self.coef_ + self.intercept_ - target
            self.loss_history_.append(float(np.mean(error**2) / 2))
            self.coef_ -= self.learning_rate * (features.T @ error / n)
            self.intercept_ -= self.learning_rate * float(np.mean(error))
        return self

    def predict(self, x) -> np.ndarray:
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or features.shape[1] != len(self.coef_):
            raise ValueError("X has incompatible shape")
        if not np.isfinite(features).all():
            raise ValueError("X must contain only finite values")
        return features @ self.coef_ + self.intercept_
