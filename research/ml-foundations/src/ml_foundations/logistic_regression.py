"""Binary logistic regression trained with batch binary-cross-entropy gradients."""

from __future__ import annotations

import numpy as np


def _sigmoid(values):
    values = np.asarray(values, dtype=float)
    result = np.empty_like(values)
    positive = values >= 0
    result[positive] = 1 / (1 + np.exp(-values[positive]))
    exp_values = np.exp(values[~positive])
    result[~positive] = exp_values / (1 + exp_values)
    return result


class LogisticRegressionGD:
    def __init__(self, learning_rate: float = 0.1, epochs: int = 1000):
        if learning_rate <= 0 or not np.isfinite(learning_rate):
            raise ValueError("learning_rate must be finite and positive")
        if not isinstance(epochs, int) or epochs <= 0:
            raise ValueError("epochs must be a positive integer")
        self.learning_rate = learning_rate
        self.epochs = epochs

    def fit(self, x, y):
        features = np.asarray(x, dtype=float)
        target = np.asarray(y, dtype=float)
        if features.ndim != 2 or target.ndim != 1 or len(features) != len(target) or not len(target):
            raise ValueError("X must be 2D and y must be a matching non-empty 1D array")
        if not np.isfinite(features).all() or not np.isfinite(target).all():
            raise ValueError("X and y must contain only finite values")
        if not np.isin(target, [0, 1]).all():
            raise ValueError("y labels must be 0 and 1")
        self.coef_ = np.zeros(features.shape[1], dtype=float)
        self.intercept_ = 0.0
        self.loss_history_ = []
        for _ in range(self.epochs):
            logits = features @ self.coef_ + self.intercept_
            probabilities = _sigmoid(logits)
            self.loss_history_.append(float(np.mean(np.logaddexp(0, logits) - target * logits)))
            error = probabilities - target
            self.coef_ -= self.learning_rate * (features.T @ error / len(target))
            self.intercept_ -= self.learning_rate * float(np.mean(error))
        return self

    def predict_proba(self, x) -> np.ndarray:
        features = np.asarray(x, dtype=float)
        if features.ndim != 2 or features.shape[1] != len(self.coef_):
            raise ValueError("X has incompatible shape")
        return _sigmoid(features @ self.coef_ + self.intercept_)

    def predict(self, x, threshold: float = 0.5) -> np.ndarray:
        if not 0 <= threshold <= 1:
            raise ValueError("threshold must be in [0, 1]")
        return (self.predict_proba(x) >= threshold).astype(int)
