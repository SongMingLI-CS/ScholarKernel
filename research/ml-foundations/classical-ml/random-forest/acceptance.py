import unittest

from exercise import bootstrap_indices


class ExerciseAcceptance(unittest.TestCase):
    def test_seeded_bootstrap_is_repeatable_and_has_expected_length(self):
        self.assertEqual(bootstrap_indices(5, 11), bootstrap_indices(5, 11))
        self.assertEqual(len(bootstrap_indices(5, 11)), 5)


if __name__ == "__main__":
    unittest.main()
