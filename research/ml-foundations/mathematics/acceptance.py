"""Independent numerical checks for mathematics/exercises.py."""

from __future__ import annotations

import math
import unittest

from exercises import (
    bayes_positive_probability,
    bernoulli_mean_variance,
    central_difference,
    cosine_similarity,
    dot_product,
    gradient_descent_step,
)


class MathAcceptance(unittest.TestCase):
    def test_vector_geometry(self):
        self.assertAlmostEqual(dot_product([1, 2], [3, 4]), 11)
        self.assertAlmostEqual(cosine_similarity([1, 2], [2, 1]), 0.8)

    def test_derivative_and_update(self):
        self.assertAlmostEqual(central_difference(lambda x: x * x, 3.0), 6.0, places=5)
        self.assertEqual(gradient_descent_step([0, 1], [-3, 2], 0.1), [0.3, 0.8])

    def test_probability(self):
        expectation, variance = bernoulli_mean_variance(0.5)
        self.assertEqual((expectation, variance), (0.5, 0.25))
        self.assertAlmostEqual(bayes_positive_probability(0.01, 0.9, 0.05), 0.009 / 0.0585)

    def test_boundaries(self):
        with self.assertRaises(ValueError):
            cosine_similarity([0, 0], [1, 2])
        with self.assertRaises(ValueError):
            central_difference(math.sin, 0.0, 0.0)
        with self.assertRaises(ValueError):
            bernoulli_mean_variance(1.1)


if __name__ == "__main__":
    unittest.main()
