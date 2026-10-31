import unittest

import numpy as np

from exercise import recompute_centers


class ExerciseAcceptance(unittest.TestCase):
    def test_updates_nonempty_centers_and_keeps_empty_center(self):
        centers = recompute_centers(np.array([[0.0], [2.0]]), np.array([0, 0]), np.array([[9.0], [7.0]]))
        np.testing.assert_allclose(centers, [[1.0], [7.0]])


if __name__ == "__main__":
    unittest.main()
