import unittest

from exercise import single_link_distance


class ExerciseAcceptance(unittest.TestCase):
    def test_minimum_cross_cluster_pair(self):
        distances = [[0, 2, 8], [2, 0, 4], [8, 4, 0]]
        self.assertEqual(single_link_distance([0, 1], [2], distances), 4)


if __name__ == "__main__":
    unittest.main()
