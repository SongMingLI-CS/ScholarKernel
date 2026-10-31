import unittest

import numpy as np

from exercise import gradient_step


class ExerciseAcceptance(unittest.TestCase):
    def test_gradient_step_matches_hand_calculation(self):
        weights, bias = gradient_step(np.array([[0.0], [1.0]]), np.array([1.0, 3.0]), np.array([0.0]), 0.0, 0.1)
        np.testing.assert_allclose(weights, [0.15])
        self.assertAlmostEqual(bias, 0.2)


if __name__ == "__main__":
    unittest.main()
