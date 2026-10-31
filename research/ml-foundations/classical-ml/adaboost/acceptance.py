import unittest

from exercise import estimator_weight


class ExerciseAcceptance(unittest.TestCase):
    def test_alpha_for_error_rate_point_two(self):
        self.assertAlmostEqual(estimator_weight(0.2), 0.6931471805599453)


if __name__ == "__main__":
    unittest.main()
