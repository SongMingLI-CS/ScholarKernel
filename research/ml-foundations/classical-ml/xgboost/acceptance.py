import unittest

from exercise import optimal_leaf_weight


class ExerciseAcceptance(unittest.TestCase):
    def test_regularized_leaf_weight(self):
        self.assertAlmostEqual(optimal_leaf_weight(4, 2, 2), -1.0)


if __name__ == "__main__":
    unittest.main()
