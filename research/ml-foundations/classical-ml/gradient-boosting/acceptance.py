import unittest

from exercise import residuals


class ExerciseAcceptance(unittest.TestCase):
    def test_squared_error_residual(self):
        self.assertEqual(residuals([3, 1], [1, 2]), [2, -1])


if __name__ == "__main__":
    unittest.main()
