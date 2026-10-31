import unittest

from exercise import region_query


class ExerciseAcceptance(unittest.TestCase):
    def test_closed_neighborhood_boundary(self):
        self.assertEqual(region_query([0.0, 0.5, 1.0, 1.1], 1.0), [0, 1, 2])


if __name__ == "__main__":
    unittest.main()
