import sys
import unittest
from pathlib import Path

SOLUTIONS = Path(__file__).resolve().parents[1] / "solutions"
sys.path.insert(0, str(SOLUTIONS))

from math_reference import bayes_positive_probability, central_difference, cosine_similarity  # noqa: E402


class MathReferenceTests(unittest.TestCase):
    def test_finite_difference_tracks_known_derivative(self):
        self.assertAlmostEqual(central_difference(lambda x: x * x, 3.0), 6.0, places=5)

    def test_cosine_and_bayes_examples(self):
        self.assertAlmostEqual(cosine_similarity([1, 2], [2, 1]), 0.8)
        self.assertAlmostEqual(bayes_positive_probability(0.01, 0.9, 0.05), 0.009 / 0.0585)


if __name__ == "__main__":
    unittest.main()
