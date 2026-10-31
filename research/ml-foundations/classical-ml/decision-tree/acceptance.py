import unittest

from exercise import gini


class ExerciseAcceptance(unittest.TestCase):
    def test_impurity_for_pure_and_balanced_nodes(self):
        self.assertAlmostEqual(gini(["a", "a", "b", "b"]), 0.5)
        self.assertAlmostEqual(gini(["a", "a"]), 0.0)


if __name__ == "__main__":
    unittest.main()
