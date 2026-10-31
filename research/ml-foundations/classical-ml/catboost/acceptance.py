import unittest

from exercise import ordered_target_mean


class ExerciseAcceptance(unittest.TestCase):
    def test_current_target_does_not_leak(self):
        values = ordered_target_mean(["x", "x", "x"], [1, 0, 1], [0, 1, 2])
        self.assertEqual(values[0], 0.5)
        self.assertEqual(values[1], 0.75)


if __name__ == "__main__":
    unittest.main()
