import unittest
from prepare_reranker import sample_negatives


class RerankerPreparationTests(unittest.TestCase):
    def test_strategies_have_equal_budget_no_positives_and_stable_sampling(self):
        data = {'split': 'train', 'corpus_ids': ['p', *map(str, range(10))], 'queries': [{'id': 'q', 'positives': ['p']}],
                'bm25': {'q': ['p', '0', '1', '2', '3', '4']}, 'dense': {'q': ['p', '0', '1', '5', '6', '7', '8']}}
        for strategy in ('random', 'bm25', 'dense', 'mixed'):
            result = sample_negatives(data, strategy, 17)
            self.assertEqual(result, sample_negatives(data, strategy, 17))
            self.assertEqual(len(result['pairs'][0]['negative_ids']), 4)
            self.assertEqual(len(set(result['pairs'][0]['negative_ids'])), 4)
            self.assertNotIn('p', result['pairs'][0]['negative_ids'])
            self.assertEqual(result['implementation_status'], 'reconstructed-not-historical')
        self.assertEqual(sample_negatives(data, 'mixed', 17)['pairs'][0]['negative_ids'], ['0', '1', '5', '6'])

    def test_test_split_and_insufficient_hard_negatives_fail(self):
        with self.assertRaises(ValueError): sample_negatives({'split': 'test'}, 'bm25', 17)
        with self.assertRaises(ValueError): sample_negatives({'split': 'train', 'corpus_ids': ['p'], 'queries': [{'id': 'q', 'positives': ['p']}], 'bm25': {'q': ['p']}, 'dense': {}}, 'bm25', 17)


if __name__ == '__main__': unittest.main()
