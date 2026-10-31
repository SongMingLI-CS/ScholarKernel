import unittest

import numpy as np

from exercise import covariance_matrix


class ExerciseAcceptance(unittest.TestCase):
    def test_sample_covariance_hand_fixture(self):
        x = np.array([[1.0, 0.0], [3.0, 2.0]])
        np.testing.assert_allclose(covariance_matrix(x), [[2.0, 2.0], [2.0, 2.0]])


if __name__ == "__main__":
    unittest.main()
