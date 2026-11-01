"""Regression tests use copies; never mutate historical Pilot files."""
import copy
import json
from pathlib import Path
import tempfile
import unittest

import r3_evaluation as r3

ROOT = Path(__file__).resolve().parents[2]
ART = ROOT / 'docs/research/artifacts/r2'


class R3EvaluationTests(unittest.TestCase):
    def setUp(self):
        self.rows = r3.read_jsonl(ART / 'pilot-results.jsonl')
        self.manifest = json.loads((ART / 'pilot-manifest.json').read_text(encoding='utf-8'))
        self.tasks = r3.read_jsonl(ROOT / 'docs/acceptance/fixtures/citation-support-v1.jsonl')[:1]
        self.packet, self.key = r3.blind_packet(self.rows, self.tasks)

    def completed(self):
        # Artificial UNIT TEST labels, never saved as research observations.
        annotations = copy.deepcopy(self.packet)
        for row in annotations:
            row.update(annotation_status='complete', annotator_id='UNIT-TEST',
                       claims_confirmed_by_human=True, coverage_reviewed=True)
            row['claims'] = [{'claim_id': 'unit-claim', 'text': row['answer'].split('.')[0],
                              'factual': True, 'support_label': 'supported',
                              'citations': [{'token': '[1]', 'source_id': row['sources'][0]['source_id'],
                                             'evidence_relation': 'supported'}]}]
        return annotations

    def score(self, annotations=None, rows=None):
        return r3.score_packet(rows or self.rows, annotations or self.completed(), self.key, self.tasks)

    def test_actual_trace_hashes_usage_and_topology(self):
        out = r3.audit_rows(self.rows, self.manifest, self.tasks)
        self.assertEqual(out['calls'], 10)
        self.assertEqual(out['estimated_micro_cny'], 25854)
        self.assertEqual(out['input_tokens'], 4443)
        self.assertEqual(out['output_tokens'], 2121)
        self.assertIsNone(out['provider_invoice_cny'])
        self.assertEqual([g['count'] for g in out['identical_request_payloads']], [3])

    def test_changed_messages_or_parent_link_rejected(self):
        for field, value in [('shared_from', ['invented']), ('prompt_hash', 'changed')]:
            rows = copy.deepcopy(self.rows)
            rows[0]['nodes'][0][field] = value
            with self.assertRaises(ValueError): r3.audit_rows(rows, self.manifest, self.tasks)

    def test_repeated_source_ids_rejected(self):
        rows = copy.deepcopy(self.rows)
        for row in rows: row['sources'].append(copy.deepcopy(row['sources'][0]))
        with self.assertRaisesRegex(ValueError, 'Source'): r3.real_rows(rows)

    def test_missing_usage_is_unknown_never_zero_cost(self):
        rows = copy.deepcopy(self.rows)
        del rows[0]['nodes'][0]['response']['usage']
        with self.assertRaisesRegex(ValueError, 'Usage'): r3.audit_rows(rows, self.manifest, self.tasks)
        with self.assertRaises(ValueError): self.score(rows=rows)

    def test_ledger_is_read_only_and_reconciled(self):
        ledger = ROOT.parent / 'r2-authorized-one-task-pilot/budget.sqlite'
        if not ledger.exists(): self.skipTest('Original local ledger unavailable on this machine')
        before = r3.file_hash(ledger)
        self.assertEqual(r3.audit_ledger(ledger, self.rows, self.manifest)['completed_calls'], 10)
        self.assertEqual(r3.file_hash(ledger), before)

    def test_blind_view_allowlist_and_new_random_ids(self):
        allowed = {'blind_id', 'question', 'answer', 'sources'}
        self.assertTrue(all(set(row) == allowed for row in self.packet))
        self.assertEqual(len({row['blind_id'] for row in self.packet}), 3)
        self.assertNotEqual(set(self.key), set(r3.blind_packet(self.rows, self.tasks)[1]))
        html = r3.render_review(self.packet)
        for forbidden in ('single-agent', 'collaborative-multi-agent', 'latency_ms', 'estimated_micro_cny', 'shared_from'):
            self.assertNotIn(forbidden, html)
        self.assertNotIn('expected_relation', html)

    def test_pending_annotation_rejected(self):
        with self.assertRaises(ValueError): self.score(self.packet)

    def test_mock_result_rejected_at_row_and_node(self):
        for target in ('row', 'node', 'response'):
            rows = copy.deepcopy(self.rows)
            obj = rows[0] if target == 'row' else rows[0]['nodes'][0]
            if target == 'response': obj = obj['response']
            obj['simulated'] = True
            with self.assertRaises(ValueError): self.score(rows=rows)

    def test_changed_original_answer_rejected(self):
        ann = self.completed(); ann[0]['answer'] += ' edited'
        with self.assertRaises(ValueError): self.score(ann)

    def test_changed_evidence_rejected(self):
        ann = self.completed(); ann[0]['sources'][0]['text'] += ' edited'
        with self.assertRaises(ValueError): self.score(ann)

    def test_blind_id_unknown_duplicate_or_wrong_binding_rejected(self):
        ann = self.completed(); ann[0]['blind_id'] = 'unknown'
        with self.assertRaises(ValueError): self.score(ann)
        ann = self.completed(); ann[1]['blind_id'] = ann[0]['blind_id']
        with self.assertRaises(ValueError): self.score(ann)
        key = copy.deepcopy(self.key); key[next(iter(key))]['answer_hash'] = 'wrong'
        with self.assertRaises(ValueError): r3.score_packet(self.rows, self.completed(), key, self.tasks)

    def test_partial_annotation_or_coverage_not_confirmed_rejected(self):
        with self.assertRaises(ValueError): self.score(self.completed()[:2])
        for field in ('claims_confirmed_by_human', 'coverage_reviewed'):
            ann = self.completed(); ann[0][field] = False
            with self.assertRaises(ValueError): self.score(ann)

    def test_simulated_annotation_is_not_relabelled_real(self):
        ann = self.completed(); ann[0]['simulated'] = True
        with self.assertRaises(ValueError): self.score(ann)

    def test_configuration_freeze_rejects_source_and_parameter_drift(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'source'; p.write_text('parser-v1')
            config = {'mode': 'offline', 'paid_calls_allowed': False, 'candidate_k': 20}
            frozen = r3.freeze_config(config, [p]); r3.verify_freeze(frozen, config)
            with self.assertRaises(ValueError): r3.verify_freeze(frozen, {**config, 'candidate_k': 50})
            p.write_text('parser-v2')
            with self.assertRaises(ValueError): r3.verify_freeze(frozen, config)
            with self.assertRaises(ValueError): r3.freeze_config({**config, 'paid_calls_allowed': True}, [p])

    def test_invalid_citation_counts_as_invalid_not_support(self):
        ann = self.completed(); ann[0]['claims'][0]['citations'][0]['token'] = '[999]'
        out = self.score(ann)
        row = next(x for x in out['per_answer'] if x['blind_id'] == ann[0]['blind_id'])
        self.assertEqual(row['claim_citation_support_rate'], 0)
        self.assertEqual(row['unresolvable_claim_citation_count'], 1)
        self.assertEqual(row['uncited_factual_claim_count'], 0)
        self.assertEqual(out['variants'][row['variant']]['uncited_factual_claim_count'], 0)

    def test_valid_source_token_absent_from_answer_is_not_a_citation(self):
        rows, tasks = copy.deepcopy(self.rows), copy.deepcopy(self.tasks)
        tasks[0]['evidence'].append({**tasks[0]['evidence'][0], 'source_id': 'second-source'})
        for row in rows: row['sources'] = r3.sources_for(tasks[0])
        packet, key = r3.blind_packet(rows, tasks)
        ann = self.completed()
        for index, row in enumerate(ann):
            row.update(packet[index]); row['claims'][0]['citations'] = [{'token': '[2]', 'source_id': 'second-source', 'evidence_relation': 'supported'}]
            row['claims'][0]['text'] = row['answer'].split('.')[0]
        out = r3.score_packet(rows, ann, key, tasks)
        self.assertTrue(all(x['claim_citation_support_rate'] == 0 for x in out['per_answer']))

    def test_output_never_overwrites_input_or_existing_artifact(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d); original = root / 'original'; original.mkdir()
            source = original / 'data.json'; source.write_text('original', encoding='utf-8')
            for path in (source, original / 'new.json'):
                with self.assertRaises(ValueError): r3.write_new(path, {}, [original])
            dest = root / 'result.json'; r3.write_new(dest, {'ok': True}, [original])
            with self.assertRaises(FileExistsError): r3.write_new(dest, {}, [original])
            self.assertEqual(source.read_text(), 'original')

    def test_hash_manifest_detects_tampering(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'source'; p.write_text('a')
            hashes = {str(p): r3.file_hash(p)}; r3.verify_hashes(hashes)
            p.write_text('b')
            with self.assertRaises(ValueError): r3.verify_hashes(hashes)


if __name__ == '__main__': unittest.main()
