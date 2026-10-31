import math
import unittest

from retrieval_metrics import query_metrics, rescore_rows


class RetrievalMetricsTests(unittest.TestCase):
    def test_ideal_graded_ranking_is_one_not_three(self):
        self.assertEqual(query_metrics(['a'], {'a': 2})['nDCG@10'], 1.0)
        self.assertEqual(query_metrics(['a', 'b'], {'a': 2, 'b': 1})['nDCG@10'], 1.0)

    def test_nonideal_linear_gain_hand_calculation(self):
        expected = (1 + 2 / math.log2(3)) / (2 + 1 / math.log2(3))
        self.assertAlmostEqual(query_metrics(['b', 'a'], {'a': 2, 'b': 1})['nDCG@10'], expected)

    def test_zero_grade_and_unjudged_are_not_positive(self):
        result = query_metrics(['zero', 'unknown', 'yes'], {'yes': 2, 'zero': 0})
        self.assertAlmostEqual(result['MRR@10'], 1 / 3)
        self.assertEqual(result['Recall@5'], 1.0)

    def test_cutoff_uses_full_qrels_for_ideal_and_recall_denominator(self):
        result = query_metrics(['x'] * 0 + [str(i) for i in range(10)] + ['yes'], {'yes': 1})
        self.assertEqual(result['nDCG@10'], 0)
        self.assertEqual(result['MRR@10'], 0)
        self.assertEqual(result['Recall@10'], 0)
        self.assertEqual(result['Recall@20'], 1)
        self.assertEqual(query_metrics([], {'yes': 1})['nDCG@10'], 0)
        self.assertFalse(query_metrics(['zero'], {'zero': 0})['eligible'])

    def test_duplicates_and_invalid_grades_fail(self):
        for ranking, qrels in [(['a', 'a'], {'a': 1}), (['a'], {'a': float('nan')}), (['a'], {'a': -1})]:
            with self.assertRaises(ValueError):
                query_metrics(ranking, qrels)

    def test_legacy_full_scope_cannot_be_mixed_with_corrected_sensitivity(self):
        old = [{'ranking': [{'doc_id': 'a'}], 'qrels': {'a': 2}, 'metrics': {'nDCG@10': 3}}]
        corrected = rescore_rows(old)
        self.assertEqual(corrected[0]['metrics']['nDCG@10'], 1)
        self.assertEqual(old[0]['metrics']['nDCG@10'], 3)


if __name__ == '__main__':
    unittest.main()
