import unittest

from exercise import class_prior


class ExerciseAcceptance(unittest.TestCase):
    def test_prior(self):
        self.assertAlmostEqual(class_prior(3, 10), 0.3)


if __name__ == "__main__":
    unittest.main()
