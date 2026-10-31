import unittest

import numpy as np

from exercise import sigmoid


class ExerciseAcceptance(unittest.TestCase):
    def test_sigmoid_is_stable_and_bounded(self):
        result = sigmoid(np.array([-1000.0, 0.0, 1000.0]))
        np.testing.assert_allclose(result, [0.0, 0.5, 1.0], atol=1e-12)


if __name__ == "__main__":
    unittest.main()
