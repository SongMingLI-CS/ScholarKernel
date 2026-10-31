"""Ridge closed form and Lasso coordinate descent with unpenalized intercepts."""

from __future__ import annotations

import numpy as np


def _validated_data(x, y):
    features = np.asarray(x, dtype=float)
    target = np.asarray(y, dtype=float)
    if features.ndim != 2 or target.ndim != 1 or len(features) != len(target) or not len(target):
        raise ValueError("X must be 2D and y must be a matching non-empty 1D array")
    if not np.isfinite(features).all() or not np.isfinite(target).all():
        raise ValueError("X and y must contain only finite values")
    return features, target


class RidgeRegressor:
    def __init__(self, alpha: float = 1.0):
        if not np.isfinite(alpha) or alpha < 0:
            raise ValueError("alpha must be finite and non-negative")
        self.alpha = float(alpha)

    def fit(self, x, y):
        features, target = _validated_data(x, y)
        self.x_mean_ = features.mean(axis=0)
        self.y_mean_ = float(target.mean())
        centered_x = features - self.x_mean_
        centered_y = target - self.y_mean_
        gram = centered_x.T @ centered_x + self.alpha * np.eye(features.shape[1])
        self.coef_ = np.linalg.lstsq(gram, centered_x.T @ centered_y, rcond=None)[0]
        self.intercept_ = self.y_mean_ - float(self.x_mean_ @ self.coef_)
        return self

    def predict(self, x) -> np.ndarray:
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or features.shape[1] != len(self.coef_):
            raise ValueError("X has incompatible shape")
        return features @ self.coef_ + self.intercept_


class LassoCoordinateDescent:
    def __init__(self, alpha: float = 0.1, max_iter: int = 5000, tol: float = 1e-8):
        if not np.isfinite(alpha) or alpha < 0:
            raise ValueError("alpha must be finite and non-negative")
        if not isinstance(max_iter, int) or max_iter <= 0:
            raise ValueError("max_iter must be a positive integer")
        if not np.isfinite(tol) or tol < 0:
            raise ValueError("tol must be finite and non-negative")
        self.alpha = float(alpha)
        self.max_iter = max_iter
        self.tol = float(tol)

    def fit(self, x, y):
        features, target = _validated_data(x, y)
        self.x_mean_ = features.mean(axis=0)
        self.y_mean_ = float(target.mean())
        centered_x = features - self.x_mean_
        centered_y = target - self.y_mean_
        norms = np.sum(centered_x**2, axis=0) / len(target)
        coefficients = np.zeros(features.shape[1], dtype=float)
        for iteration in range(self.max_iter):
            previous = coefficients.copy()
            for feature in range(features.shape[1]):
                if norms[feature] == 0:
                    coefficients[feature] = 0
                    continue
                residual_without_feature = centered_y - centered_x @ coefficients + centered_x[:, feature] * coefficients[feature]
                correlation = float(centered_x[:, feature] @ residual_without_feature / len(target))
                shrunk = np.sign(correlation) * max(abs(correlation) - self.alpha, 0.0)
                coefficients[feature] = shrunk / norms[feature]
            if np.max(np.abs(coefficients - previous), initial=0.0) <= self.tol:
                break
        self.coef_ = coefficients
        self.intercept_ = self.y_mean_ - float(self.x_mean_ @ self.coef_)
        self.n_iter_ = iteration + 1
        return self

    def predict(self, x) -> np.ndarray:
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or features.shape[1] != len(self.coef_):
            raise ValueError("X has incompatible shape")
        return features @ self.coef_ + self.intercept_
