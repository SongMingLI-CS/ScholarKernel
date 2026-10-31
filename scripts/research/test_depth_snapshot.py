import unittest
from evaluate_depth_snapshot import evaluate


class SnapshotTests(unittest.TestCase):
    def test_graded_eight_cutoff_and_macro_query_metrics(self):
        trace = {'bm25Ids': ['a','b'], 'denseIds': ['b'], 'fusedIds': ['a','b'], 'finalIds': ['b','a'], 'rerankedIds': ['b','a'], 'rerankerUsed': True}
        snapshot = {'split': 'dev', 'data_kind': 'synthetic', 'records': [{'query_id': 'q', 'repeat': 0, 'candidateK': 8, 'qrels': {'a': 2, 'b': 1}, 'trace': trace, 'latency_ms': 2}]}
        result = evaluate(snapshot)
        self.assertLess(result['depths']['8']['macro_metrics']['nDCG@8'], 1)
        self.assertEqual(result['depths']['8']['macro_metrics']['candidate_recall'], 1)
        snapshot['split'] = 'test'
        with self.assertRaises(ValueError): evaluate(snapshot)


if __name__ == '__main__': unittest.main()
