import unittest

from exercise import majority_vote


class ExerciseAcceptance(unittest.TestCase):
    def test_majority_and_tie(self):
        self.assertEqual(majority_vote(["a", "b", "a"]), "a")
        self.assertEqual(majority_vote(["z", "a"]), "a")


if __name__ == "__main__":
    unittest.main()
