import unittest

from exercise import soft_threshold


class ExerciseAcceptance(unittest.TestCase):
    def test_soft_threshold(self):
        self.assertAlmostEqual(soft_threshold(0.3, 0.2), 0.1)
        self.assertEqual(soft_threshold(-0.1, 0.2), 0.0)


if __name__ == "__main__":
    unittest.main()
