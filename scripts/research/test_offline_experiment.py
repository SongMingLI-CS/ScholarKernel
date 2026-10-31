import copy
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from concurrent.futures import ThreadPoolExecutor

from experiment_budget import BudgetGuard
from run_answer_experiment import ROOT, LiveProvider, MockProvider, run_experiment, require_live, load_config


class Counter:
    def count(self, messages):
        return {'tokenizer_tokens': 100, 'upper_bound_tokens': 200}


class OfflineExperimentTests(unittest.TestCase):
    def setUp(self):
        self.guards = []
        self.config = load_config(ROOT / 'research/configs/deepseek-pilot.json')
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
    def tearDown(self):
        for guard in self.guards: guard.close()
        self.temp.cleanup()

    def test_live_requires_config_flag_and_key(self):
        live = copy.deepcopy(self.config)
        live['live_enabled'] = True
        live['execution_scope'] = 'one-task-three-conditions-ten-calls-only'
        live['max_groups'] = 3
        live['budget'].update({'hard_target_micro_cny': 500000, 'planned_limit_micro_cny': 500000})
        scope_patch = patch('run_answer_experiment.LIVE_PILOT_ROOT', self.root)
        scope_patch.start()
        self.addCleanup(scope_patch.stop)
        for authorized, key in [(False, None), (False, 'test-secret'), (True, None)]:
            with self.assertRaises(PermissionError):
                require_live(authorized, key, live)
        with self.assertRaises(PermissionError):
            require_live(True, 'test-secret', self.config)
        self.assertTrue(require_live(True, 'test-secret', live))
        with self.assertRaises(PermissionError):
            run_experiment(live, self.root, Counter(), LiveProvider('test-secret', live['base_url']), task_limit=1, mode='live', phase='pilot', live_authorization=False, live_key='test-secret')

    def test_live_transport_is_frozen_and_never_retries(self):
        live = copy.deepcopy(self.config)
        live['live_enabled'] = True
        live['execution_scope'] = 'one-task-three-conditions-ten-calls-only'
        live['max_groups'] = 3
        live['budget'].update({'hard_target_micro_cny': 500000, 'planned_limit_micro_cny': 500000})
        scope_patch = patch('run_answer_experiment.LIVE_PILOT_ROOT', self.root)
        scope_patch.start()
        self.addCleanup(scope_patch.stop)
        captured = []

        class FakeResponse:
            def __enter__(self): return self
            def __exit__(self, *args): return False
            def read(self, size=-1):
                return json.dumps({'model': 'deepseek-flash', 'system_fingerprint': 'fp-test',
                                   'choices': [{'finish_reason': 'stop', 'message': {'content': 'grounded answer [1]'}}],
                                   'usage': {'prompt_tokens': 120, 'completion_tokens': 20, 'total_tokens': 140}}).encode()

        def fake_urlopen(_opener, request, timeout):
            captured.append((request, timeout))
            return FakeResponse()

        with patch('run_answer_experiment.urllib.request.OpenerDirector.open', fake_urlopen):
            rows = run_experiment(live, self.root, Counter(), LiveProvider('test-secret', live['base_url']), task_limit=1, mode='live', phase='pilot', live_authorization=True, live_key='test-secret')
        self.assertEqual(len(rows), 3)
        self.assertEqual(len(captured), 10)
        self.assertEqual([len(row['nodes']) for row in rows], [2, 4, 4])
        self.assertTrue(all(not row['simulated'] and row['actual_paid_cost_cny'] is None for row in rows))
        self.assertEqual(rows[0]['nodes'][0]['response']['system_fingerprint'], 'fp-test')
        self.assertNotIn('test-secret', json.dumps(rows))
        request, timeout = captured[0]
        body = json.loads(request.data)
        self.assertEqual(body['model'], 'deepseek-flash')
        self.assertEqual(body['thinking'], {'type': 'disabled'})
        self.assertEqual(body['reasoning_effort'], 'none')
        self.assertEqual(body['top_p'], 1)
        self.assertEqual(body['max_tokens'], 1024)
        self.assertFalse(body['stream'])
        self.assertEqual(body['tool_choice'], 'none')
        self.assertNotIn('tools', body)
        self.assertEqual(body['messages'][0]['role'], 'system')
        self.assertEqual(request.get_header('Authorization'), 'Bearer test-secret')
        self.assertEqual(timeout, 120)
        summary = json.loads((self.root / 'budget-summary.json').read_text())
        self.assertIsNone(summary['actual_paid_cost_cny'])
        self.assertEqual(summary['billing_status'], 'estimate_only_pending_provider_invoice')

    def test_live_timeout_holds_the_reservation_without_retry(self):
        live = copy.deepcopy(self.config)
        live['live_enabled'] = True
        live['execution_scope'] = 'one-task-three-conditions-ten-calls-only'
        live['max_groups'] = 3
        live['budget'].update({'hard_target_micro_cny': 500000, 'planned_limit_micro_cny': 500000})
        scope_patch = patch('run_answer_experiment.LIVE_PILOT_ROOT', self.root)
        scope_patch.start()
        self.addCleanup(scope_patch.stop)
        provider = LiveProvider('test-secret', live['base_url'])
        with patch('run_answer_experiment.urllib.request.OpenerDirector.open', side_effect=TimeoutError('test timeout')):
            with self.assertRaises(RuntimeError):
                run_experiment(live, self.root, Counter(), provider, task_limit=1, mode='live', phase='pilot', live_authorization=True, live_key='test-secret')
        self.assertEqual(provider.calls, 1)
        guard = BudgetGuard(self.root / 'budget.sqlite', live, None)
        self.guards.append(guard)
        self.assertGreater(guard.snapshot()['held_micro_cny'], 0)
        with self.assertRaises(RuntimeError):
            run_experiment(live, self.root, Counter(), provider, task_limit=1, mode='live', phase='pilot', live_authorization=True, live_key='test-secret')
        self.assertEqual(provider.calls, 1)


    def test_pilot_authorization_does_not_cover_main_second_task_or_another_ledger(self):
        live = copy.deepcopy(self.config)
        live.update({'live_enabled': True, 'max_groups': 3, 'execution_scope': 'one-task-three-conditions-ten-calls-only'})
        live['budget'].update({'hard_target_micro_cny': 500000, 'planned_limit_micro_cny': 500000})
        provider = LiveProvider('test-secret', live['base_url'])
        with patch('run_answer_experiment.LIVE_PILOT_ROOT', self.root):
            for limit, phase, output in [(2, 'pilot', self.root), (1, 'main', self.root), (1, 'pilot', self.root / 'another')]:
                with self.assertRaises(PermissionError):
                    run_experiment(live, output, Counter(), provider, task_limit=limit, mode='live', phase=phase, live_authorization=True, live_key='test-secret')
        self.assertEqual(provider.calls, 0)

    def test_three_real_graphs_and_resume_without_replaying_calls(self):
        provider = MockProvider()
        rows = run_experiment(self.config, self.root, Counter(), provider, task_limit=1)
        self.assertEqual(len(rows), 3)
        self.assertEqual(provider.calls, 10)
        a, b, c = rows
        self.assertEqual([len(row['nodes']) for row in rows], [2, 4, 4])
        self.assertEqual(b['nodes'][1]['shared_from'], [])
        self.assertEqual(c['nodes'][1]['shared_from'], ['analyst'])
        self.assertNotIn('SIMULATED node output', b['nodes'][1]['messages'][1]['content'])
        self.assertIn('SIMULATED node output', c['nodes'][1]['messages'][1]['content'])
        self.assertTrue(all(r['simulated'] and r['effect_metrics'] == 'Not Evaluated' for r in rows))
        self.assertEqual(len(run_experiment(self.config, self.root, Counter(), provider, task_limit=1)), 3)
        self.assertEqual(provider.calls, 10)
        self.assertTrue((self.root / 'budget.sqlite').is_file())
        changed = copy.deepcopy(self.config); changed['temperature'] = 1
        with self.assertRaises(ValueError):
            run_experiment(changed, self.root, Counter(), provider, task_limit=1)

    def test_pilot_preflight_refuses_a_whole_run_that_cannot_fit(self):
        provider = MockProvider()
        with self.assertRaises(RuntimeError):
            run_experiment(self.config, self.root, Counter(), provider, task_limit=10, mode='mock', phase='pilot')
        self.assertEqual(provider.calls, 0)

    def test_budget_pre_reserves_entire_group_and_limits_calls(self):
        guard = BudgetGuard(self.root / 'b.sqlite', self.config, 'test')
        self.guards.append(guard)
        guard.reserve('g', 'single-agent', 'main')
        self.assertEqual(guard.snapshot()['held_micro_cny'], 40384)
        guard.start_call('g', '1', {})
        with self.assertRaises(RuntimeError):
            guard.start_call('g', '1', {})
        guard.start_call('g', '2', {})
        with self.assertRaises(RuntimeError):
            guard.start_call('g', '3', {})
        for i in range(6):
            guard.reserve(f'p{i}', 'collaborative-multi-agent', 'pilot')
        with self.assertRaises(RuntimeError):
            guard.reserve('too-much', 'collaborative-multi-agent', 'pilot')

    def test_timeout_keeps_reserved_money_and_never_retries(self):
        provider = MockProvider(fault='timeout')
        with self.assertRaises(RuntimeError):
            run_experiment(self.config, self.root, Counter(), provider, task_limit=1)
        guard = BudgetGuard(self.root / 'budget.sqlite', self.config, None)
        self.guards.append(guard)
        self.assertGreater(guard.snapshot()['held_micro_cny'], 0)
        with self.assertRaises(RuntimeError):
            run_experiment(self.config, self.root, Counter(), provider, task_limit=1)
        self.assertEqual(provider.calls, 1)

    def test_usage_model_and_tool_changes_halt(self):
        for fault in ('missing_usage', 'model_changed', 'tool_call', 'over_usage'):
            with tempfile.TemporaryDirectory() as directory:
                provider = MockProvider(fault=fault)
                with self.assertRaises(RuntimeError):
                    run_experiment(self.config, Path(directory), Counter(), provider, task_limit=1)
                self.assertEqual(provider.calls, 1)

    def test_token_rejection_occurs_before_provider_call(self):
        class Oversize(Counter):
            def count(self, messages): return {'tokenizer_tokens': 6001, 'upper_bound_tokens': 6001}
        provider = MockProvider()
        with self.assertRaises(ValueError):
            run_experiment(self.config, self.root, Oversize(), provider, task_limit=1)
        self.assertEqual(provider.calls, 0)

    def test_existing_artifacts_cannot_be_output_directory(self):
        with self.assertRaises(ValueError):
            run_experiment(self.config, ROOT / 'docs/phase6/artifacts', Counter(), MockProvider(), task_limit=1)

    def test_concurrent_reservations_cannot_exceed_shared_ledger(self):
        config = copy.deepcopy(self.config)
        config['budget']['pilot_limit_micro_cny'] = 80768
        def reserve(index):
            guard = BudgetGuard(self.root / 'shared.sqlite', config, 'same-manifest')
            try:
                try: guard.reserve(str(index), 'collaborative-multi-agent', 'pilot'); return True
                except RuntimeError: return False
            finally: guard.close()
        with ThreadPoolExecutor(max_workers=4) as pool:
            self.assertEqual(sum(pool.map(reserve, range(4))), 1)

    def test_offline_graphs_cannot_open_network_connections(self):
        with patch('socket.create_connection', side_effect=AssertionError('Network forbidden')):
            result = run_experiment(self.config, self.root, Counter(), MockProvider(), task_limit=1)
        self.assertEqual(sum(row['actual_paid_cost_cny'] for row in result), 0)


if __name__ == '__main__': unittest.main()
