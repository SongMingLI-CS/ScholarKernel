"""Guard the real-run evaluator: graded gain, fixed universe and immutable inputs."""
import copy
import math
from pathlib import Path
import tempfile
import unittest

from r4_retrieval import evaluate, load_beir, write_new_json


class RetrievalEvaluationTests(unittest.TestCase):
    def rows(self):
        return [dict(query_id=qid, candidateK=k, candidateIds=ids, finalIds=ids[:8],
                     scores=[1] * len(ids), latency_ms=latency, rerankerInputCount=0,
                     fallbackReason='reranker-disabled-lexical-only')
                for k in (8, 20, 50, 100)
                for qid, ids, latency in [('q1', ['u', 'a', 'b'], 2), ('q2', [], 4), ('q3', ['z'], 6)]]

    def test_linear_gains_macro_and_no_positive_policy(self):
        report = evaluate(self.rows(), {'q1': {'a': 2, 'b': 1}, 'q2': {'c': 1}, 'q3': {'z': 0}}, ['q1', 'q2', 'q3'])
        row = report['depths']['8']
        self.assertAlmostEqual(row['candidate_recall'], .5)
        self.assertAlmostEqual(row['final_Recall@8'], .5)
        self.assertAlmostEqual(row['MRR@8'], .25)
        expected = (2 / math.log2(3) + 1 / math.log2(4)) / (2 + 1 / math.log2(3)) / 2
        self.assertAlmostEqual(row['nDCG@8'], expected)
        self.assertEqual(row['zero_positive_query_count'], 1)
        self.assertEqual(row['queries_without_positive_qrels'], 1)
        self.assertEqual(row['latency_p50_ms'], 4)
        self.assertEqual(row['latency_p95_ms'], 6)

    def test_incomplete_universe_duplicate_and_outside_candidates_fail(self):
        for mutate in [lambda rs: rs.pop(), lambda rs: rs.append(copy.deepcopy(rs[0])),
                       lambda rs: rs[0].update(finalIds=['outside']),
                       lambda rs: rs[0].update(candidateIds=['a', 'a'])]:
            rows = self.rows()
            mutate(rows)
            with self.assertRaises(ValueError):
                evaluate(rows, {'q1': {'a': 1}, 'q2': {'c': 1}, 'q3': {'z': 0}}, ['q1', 'q2', 'q3'])

    def test_artifact_creation_never_overwrites(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'freeze.json'
            write_new_json(path, {'original': 1})
            with self.assertRaises(FileExistsError):
                write_new_json(path, {'replacement': 1})
            self.assertIn('original', path.read_text())

    def test_loader_rejects_qrels_missing_a_corpus_document(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / 'qrels').mkdir()
            (root / 'corpus.jsonl').write_text('{"_id":"a","title":"","text":"paper"}\n')
            (root / 'queries.jsonl').write_text('{"_id":"q","text":"claim"}\n')
            (root / 'qrels/test.tsv').write_text('query-id\tcorpus-id\tscore\nq\tmissing\t1\n')
            with self.assertRaisesRegex(ValueError, 'corpus'):
                load_beir(root, 'test')


if __name__ == '__main__':
    unittest.main()
