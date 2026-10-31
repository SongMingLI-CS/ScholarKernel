import unittest

from exercise import hinge_loss


class ExerciseAcceptance(unittest.TestCase):
    def test_hinge_loss(self):
        self.assertAlmostEqual(hinge_loss(0.4, 1), 0.6)
        self.assertEqual(hinge_loss(1.2, 1), 0.0)


if __name__ == "__main__":
    unittest.main()
