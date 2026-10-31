"""Complete reference functions for mathematics/ exercises."""

from __future__ import annotations

import numpy as np


def dot_product(left, right):
    a, b = np.asarray(left, dtype=float), np.asarray(right, dtype=float)
    if a.ndim != 1 or b.ndim != 1 or a.shape != b.shape:
        raise ValueError("vectors must be 1D with matching shapes")
    return float(a @ b)


def cosine_similarity(left, right):
    a, b = np.asarray(left, dtype=float), np.asarray(right, dtype=float)
    denominator = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denominator == 0:
        raise ValueError("cosine similarity is undefined for a zero vector")
    return dot_product(a, b) / denominator


def central_difference(function, x: float, step: float = 1e-5) -> float:
    if step <= 0 or not np.isfinite(step):
        raise ValueError("step must be finite and positive")
    return float((function(x + step) - function(x - step)) / (2 * step))


def gradient_descent_step(parameters, gradient, learning_rate: float):
    theta, grad = np.asarray(parameters, dtype=float), np.asarray(gradient, dtype=float)
    if theta.shape != grad.shape or learning_rate <= 0:
        raise ValueError("matching shapes and a positive learning rate are required")
    return (theta - learning_rate * grad).tolist()


def bernoulli_mean_variance(probability: float) -> tuple[float, float]:
    if not 0 <= probability <= 1:
        raise ValueError("probability must be in [0, 1]")
    return probability, probability * (1 - probability)


def bayes_positive_probability(prevalence: float, sensitivity: float, false_positive_rate: float) -> float:
    if any(not 0 <= value <= 1 for value in (prevalence, sensitivity, false_positive_rate)):
        raise ValueError("probabilities must be in [0, 1]")
    denominator = sensitivity * prevalence + false_positive_rate * (1 - prevalence)
    if denominator == 0:
        raise ValueError("positive event has zero probability")
    return sensitivity * prevalence / denominator
