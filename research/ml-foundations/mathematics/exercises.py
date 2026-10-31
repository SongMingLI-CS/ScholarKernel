"""Student-owned numerical exercises. Complete TODOs before running acceptance.py."""

from __future__ import annotations


def dot_product(left, right):
    """Return a scalar dot product; reject incompatible vector shapes."""
    raise NotImplementedError("TODO: implement dot_product")


def cosine_similarity(left, right):
    """Return cosine similarity; define an explicit zero-vector policy."""
    raise NotImplementedError("TODO: implement cosine_similarity")


def central_difference(function, x: float, step: float = 1e-5) -> float:
    """Estimate a derivative with a symmetric finite difference."""
    raise NotImplementedError("TODO: implement central_difference")


def gradient_descent_step(parameters, gradient, learning_rate: float):
    """Return one vectorized step theta - lr * gradient."""
    raise NotImplementedError("TODO: implement gradient_descent_step")


def bernoulli_mean_variance(probability: float) -> tuple[float, float]:
    """Return expectation and variance of a Bernoulli random variable."""
    raise NotImplementedError("TODO: implement bernoulli_mean_variance")


def bayes_positive_probability(prevalence: float, sensitivity: float, false_positive_rate: float) -> float:
    """Return P(disease | positive) using Bayes' rule."""
    raise NotImplementedError("TODO: implement bayes_positive_probability")
