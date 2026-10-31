#!/usr/bin/env python3
"""Offline-first answer-grounding experiment runner with a triple-gated live transport."""
from __future__ import annotations
import argparse
import getpass
import hashlib
import json
import os
from pathlib import Path
import time
import urllib.error
import urllib.request

from experiment_budget import BudgetGuard

ROOT = Path(__file__).resolve().parents[2]
LIVE_PILOT_ROOT = ROOT.parent / 'r2-authorized-one-task-pilot'
TOPOLOGIES = {
    'single-agent': [('analyst', []), ('answer', ['analyst'])],
    'multi-agent-no-collaboration': [('analyst', []), ('checker', []), ('reviewer', []), ('answer', ['analyst', 'checker', 'reviewer'])],
    'collaborative-multi-agent': [('analyst', []), ('checker', ['analyst']), ('reviewer', ['analyst', 'checker']), ('answer', ['analyst', 'checker', 'reviewer'])],
}
PROMPTS = {
    'analyst': 'Analyze how the supplied evidence relates to the question. Cite source tokens; do not introduce outside facts.',
    'checker': 'Independently check scope, contradictions and uncertainty in the supplied evidence. Cite sources.',
    'reviewer': 'Review evidence sufficiency and qualification of claims. Preserve unsupported or uncertain status.',
    'answer': 'Give a concise final answer grounded only in the supplied evidence. Attach [n] citations to factual statements. Express uncertainty and contradictions accurately.',
}


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


def validate_config(config):
    if config['provider'] != 'deepseek' or config['model'] != 'deepseek-flash' or config['automatic_paid_retry'] or config['external_web_search'] or config['external_fetch'] or config['stream'] or config['parallel_experiment_requests'] != 1:
        raise ValueError('R2 supports only the frozen offline provider policy')
    if not isinstance(config.get('live_enabled'), bool) or config.get('require_explicit_execution_authorization') is not True:
        raise ValueError('Live execution must remain an explicit boolean gate')
    if config['thinking'] != {'type': 'disabled'} or config['reasoning_effort'] != 'none':
        raise ValueError('Non-thinking mode must be explicit')
    if config['call_limits'] != {condition: len(nodes) for condition, nodes in TOPOLOGIES.items()}:
        raise ValueError('Call limits must match the frozen graphs')
    if config['pricing']['input_micro_cny_per_token'] != 2 or config['pricing']['output_micro_cny_per_token'] != 8:
        raise ValueError('Pricing changed; reconfirm before running')
    if config['temperature'] != 0 or config['base_url'] != 'https://api.deepseek.com' or config['expected_version'] != 'DeepSeek-V4.1-Flash-1017' or config['max_input_tokens_per_call'] != 6000 or config['max_output_tokens_per_call'] != 1024:
        raise ValueError('Frozen model, token or sampling configuration differs')
    def reject_secrets(value):
        if isinstance(value, dict):
            for name, child in value.items():
                if any(word in name.casefold() for word in ('api_key', 'password', 'secret', 'authorization')) and name != 'require_explicit_execution_authorization':
                    raise ValueError('Credentials must never be included in experiment config')
                reject_secrets(child)
        elif isinstance(value, list):
            for child in value: reject_secrets(child)
    reject_secrets(config)
    return config


def load_config(path):
    return validate_config(json.loads(Path(path).read_text(encoding='utf-8')))


def require_live(authorized=False, key=None, config=None):
    if config is None or config.get('live_enabled') is not True:
        raise PermissionError('Live mode is disabled in the frozen config')
    if not authorized:
        raise PermissionError('Live mode has no execution authorization')
    if not key:
        raise PermissionError('Missing DEEPSEEK_API_KEY')
    return True


class OfficialTokenizer:
    def __init__(self, path):
        from tokenizers import Tokenizer
        self.tokenizer = Tokenizer.from_file(str(path))
        self.sha256 = hashlib.sha256(Path(path).read_bytes()).hexdigest()

    def count(self, messages):
        # Actual official tokenization, plus conservative byte-fallback/framing bound.
        # V4.1 server chat framing is not proven by this V4 demo; confirm before live.
        serialized = json.dumps(messages, ensure_ascii=False, separators=(',', ':'))
        actual = len(self.tokenizer.encode(serialized, add_special_tokens=True).ids)
        bound = max(actual + 256 * len(messages), len(serialized.encode('utf-8')) + 256 * len(messages))
        return {'tokenizer_tokens': actual, 'upper_bound_tokens': bound}


class MockProvider:
    simulated = True
    def __init__(self, fault=None): self.calls, self.fault = 0, fault
    def complete(self, request, counts):
        self.calls += 1
        if self.fault == 'timeout': raise TimeoutError('simulated')
        response = {'model': 'deepseek-flash', 'system_fingerprint': 'simulated-r2',
                    'content': f'SIMULATED node output {self.calls}; evidence must be assessed by a real model and human annotator.',
                    'usage': {'prompt_tokens': counts['upper_bound_tokens'], 'completion_tokens': 32, 'total_tokens': counts['upper_bound_tokens'] + 32},
                    'simulated': True, 'finish_reason': 'stop'}
        if self.fault == 'missing_usage': response.pop('usage')
        if self.fault == 'model_changed': response['model'] = 'other-model'
        if self.fault == 'tool_call': response['tool_calls'] = [{'name': 'web_search'}]
        if self.fault == 'over_usage': response['usage']['completion_tokens'] = 10000
        return response


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise RuntimeError('Redirect refused; no credentials forwarded')


class LiveProvider:
    """Official DeepSeek Chat Completions transport with no retry and no server tools."""
    simulated = False
    live = True

    def __init__(self, api_key, base_url, timeout_seconds=120):
        if not api_key:
            raise PermissionError('Missing DEEPSEEK_API_KEY')
        self._api_key = api_key
        if base_url != 'https://api.deepseek.com': raise ValueError('Only the official DeepSeek endpoint is allowed')
        self._endpoint = base_url.rstrip('/') + '/chat/completions'
        self._opener = urllib.request.build_opener(NoRedirect())
        self._timeout = timeout_seconds
        self.calls = 0

    def complete(self, request, counts):
        self.calls += 1
        body = json.dumps(request, ensure_ascii=False).encode('utf-8')
        http_request = urllib.request.Request(
            self._endpoint,
            data=body,
            method='POST',
            headers={'Authorization': 'Bearer ' + self._api_key, 'Content-Type': 'application/json', 'Accept': 'application/json'},
        )
        try:
            with self._opener.open(http_request, timeout=self._timeout) as response:
                raw = response.read(2_000_001)
                if len(raw) > 2_000_000: raise RuntimeError('Oversized model response')
        except urllib.error.HTTPError as error:
            raise RuntimeError(f'DeepSeek HTTP {error.code}; response body suppressed') from None
        except (urllib.error.URLError, TimeoutError) as error:
            raise RuntimeError('DeepSeek request ended without a complete response') from error
        try:
            data = json.loads(raw.decode('utf-8'))
        except (UnicodeDecodeError, json.JSONDecodeError) as error:
            raise RuntimeError('DeepSeek returned an unparseable response') from error
        choices = data.get('choices')
        if not isinstance(choices, list) or not choices:
            raise RuntimeError('DeepSeek response has no choices')
        choice = choices[0]
        message = choice.get('message') if isinstance(choice, dict) else None
        if not isinstance(message, dict):
            raise RuntimeError('DeepSeek response has no message')
        return {
            'model': data.get('model'),
            'system_fingerprint': data.get('system_fingerprint'),
            'content': message.get('content'),
            'usage': data.get('usage'),
            'simulated': False,
            'finish_reason': choice.get('finish_reason'),
            'tool_calls': message.get('tool_calls'),
            'reasoning_content': message.get('reasoning_content'),
            'response_id': data.get('id'),
            'server_tool_usage': data.get('server_tool_usage'),
        }


def write_json(path, value):
    temp = path.with_suffix(path.suffix + '.tmp')
    temp.write_text(json.dumps(value, indent=2, ensure_ascii=False, sort_keys=True) + '\n', encoding='utf-8')
    os.replace(temp, path)


def run_experiment(config, output_dir, counter, provider=None, task_limit=10, mode='mock', phase='main', live_authorization=False, live_key=None):
    validate_config(config)
    if mode not in ('dry', 'mock', 'live'): raise ValueError('Unknown experiment mode')
    if mode == 'live':
        require_live(live_authorization, live_key, config)
        if task_limit != 1 or phase != 'pilot' or config.get('execution_scope') != 'one-task-three-conditions-ten-calls-only':
            raise PermissionError('Authorization is only for one task, three conditions and at most ten calls')
        if Path(output_dir).resolve() != LIVE_PILOT_ROOT.resolve():
            raise PermissionError('Live Pilot is pinned to one shared checkpoint directory')
        if config['max_groups'] != 3 or config['budget']['planned_limit_micro_cny'] > 500000 or config['budget']['hard_target_micro_cny'] > 500000 or config['budget']['pilot_limit_micro_cny'] > 500000:
            raise PermissionError('Live Pilot budget must be capped at CNY 0.50')
    simulated = mode != 'live'
    output_dir = Path(output_dir).resolve()
    if output_dir == ROOT or any(parent == ROOT / 'docs' for parent in (output_dir, *output_dir.parents)):
        raise ValueError('Output must not overwrite repository docs or historical artifacts')
    if type(task_limit) is not int or not 1 <= task_limit <= 10: raise ValueError('task_limit must be 1..10')
    fixture = ROOT / 'docs/acceptance/fixtures/citation-support-v1.jsonl'
    tasks = [json.loads(line) for line in fixture.read_text(encoding='utf-8').splitlines() if line][:task_limit]
    if len({task['task_id'] for task in tasks}) != len(tasks): raise ValueError('Duplicate Task ID')
    call_reserve = config['max_input_tokens_per_call'] * config['pricing']['input_micro_cny_per_token'] + config['max_output_tokens_per_call'] * config['pricing']['output_micro_cny_per_token']
    call_plan = {condition: {'tasks': len(tasks), 'max_calls': len(tasks) * len(nodes), 'worst_case_micro_cny': len(tasks) * len(nodes) * call_reserve}
                 for condition, nodes in TOPOLOGIES.items()}
    maximum_calls = sum(item['max_calls'] for item in call_plan.values())
    worst = maximum_calls * call_reserve
    phase_limit = config['budget'][f'{phase}_limit_micro_cny']
    if len(tasks) * len(TOPOLOGIES) > config['max_groups']: raise RuntimeError('Task count exceeds max_groups')
    if worst > min(config['budget']['planned_limit_micro_cny'], config['budget']['hard_target_micro_cny']): raise RuntimeError('Whole-run worst case exceeds the planned budget')
    if worst > phase_limit: raise RuntimeError('Whole-run worst case exceeds the selected phase budget')
    preflight = {'groups': len(tasks) * len(TOPOLOGIES), 'max_calls': maximum_calls, 'worst_case_micro_cny': worst,
                 'phase': phase, 'phase_limit_micro_cny': phase_limit, 'by_condition': call_plan}
    manifest = {'config': config, 'taskset_hash': digest(tasks), 'snapshot_hash': digest([task['evidence'] for task in tasks]),
                'prompt_hash': digest(PROMPTS), 'topology_hash': digest(TOPOLOGIES), 'tokenizer_sha256': getattr(counter, 'sha256', 'unit-test-counter'),
                'mode': mode, 'phase': phase, 'simulated': simulated, 'transport': 'offline-none' if mode == 'dry' else ('simulated-provider' if mode == 'mock' else 'deepseek-chat-completions'),
                'preflight': preflight,
                'implementation_hash': hashlib.sha256(Path(__file__).read_bytes() + (Path(__file__).parent / 'experiment_budget.py').read_bytes()).hexdigest(), 'fixture_canonical_lf_sha256': hashlib.sha256(fixture.read_bytes().replace(b'\r\n', b'\n')).hexdigest()}
    manifest['manifest_hash'] = digest(manifest)
    if output_dir.exists() and any(output_dir.iterdir()) and not (output_dir / 'manifest.json').exists():
        raise ValueError('Refusing an existing non-experiment output directory')
    output_dir.mkdir(parents=True, exist_ok=True)
    prior = output_dir / 'manifest.json'
    if prior.exists() and json.loads(prior.read_text()) != manifest: raise ValueError('Frozen manifest changed')
    write_json(prior, manifest)
    if mode == 'dry':
        request_plans = []
        for task in tasks:
            for condition, nodes in TOPOLOGIES.items():
                for node, parents in nodes:
                    messages = messages_for(task, node, {})
                    counts = counter.count(messages)
                    if counts['upper_bound_tokens'] > config['max_input_tokens_per_call']: raise ValueError('Input token cap exceeded; evidence not truncated')
                    request_plans.append({'task_id': task['task_id'], 'condition': condition, 'node': node, 'shared_from': parents, **counts})
        result = {'simulated': True, 'mode': 'dry', 'groups': len(tasks) * 3, 'max_model_calls': maximum_calls, 'worst_case_micro_cny': worst,
                  'preflight': preflight, 'real_calls': 0, 'actual_paid_cost_cny': 0, 'effect_metrics': 'Not Evaluated', 'request_plans': request_plans,
                  'note': 'Dry counts cover fixed evidence prompts only; dynamic parent messages are checked before every mock/live node. Live requires config, flag and key.'}
        write_json(output_dir / 'dry-run.json', result)
        return result
    if mode == 'mock' and not (provider is not None and getattr(provider, 'simulated', False) is True):
        raise ValueError('Mock mode requires an explicitly simulated provider')
    if mode == 'live' and not (provider is not None and getattr(provider, 'live', False) is True):
        raise ValueError('Live mode requires the official live transport')
    guard = BudgetGuard(output_dir / 'budget.sqlite', config, manifest['manifest_hash'])
    try:
        for task in tasks:
            for condition, nodes in TOPOLOGIES.items():
                group_id = task['task_id'] + ':' + condition
                if not guard.reserve(group_id, condition, phase): continue
                outputs, trace = {}, []
                started = time.perf_counter()
                for node, parents in nodes:
                    messages = messages_for(task, node, {parent: outputs[parent] for parent in parents})
                    counts = counter.count(messages)
                    if counts['upper_bound_tokens'] > config['max_input_tokens_per_call']:
                        guard.stop(group_id, uncertain=False)
                        raise ValueError('Input token cap exceeded; no silent evidence truncation')
                    request = {'model': config['model'], 'messages': messages, 'thinking': {'type': 'disabled'}, 'reasoning_effort': 'none',
                               'temperature': 0, 'top_p': config.get('effective_top_p', 1), 'max_tokens': config['max_output_tokens_per_call'], 'stream': False, 'tool_choice': 'none'}
                    guard.start_call(group_id, node, request)
                    call_started = time.perf_counter()
                    try:
                        response = provider.complete(request, counts)
                        cost = guard.settle(group_id, node, response)
                    except BaseException as error:
                        guard.stop(group_id, node, uncertain=True)
                        failed = guard.snapshot()
                        failed['simulated'] = simulated
                        failed['actual_paid_cost_cny'] = 0 if simulated else None
                        failed['billing_status'] = 'simulated_no_charge' if simulated else 'reservation_held_pending_reconciliation'
                        write_json(output_dir / 'budget-summary.json', failed)
                        raise RuntimeError('Request unresolved; reservation held, no automatic retry') from error
                    if response.get('finish_reason') != 'stop':
                        guard.stop(group_id, uncertain=False)
                        raise RuntimeError('Truncated or partial answer; Pilot stopped without retry')
                    outputs[node] = response['content']
                    trace.append({'node': node, 'shared_from': parents, 'messages': messages, 'prompt_hash': digest(messages), 'request_hash': digest(request),
                                  'response': response, 'token_counts': counts, 'estimated_micro_cny': cost, 'latency_ms': (time.perf_counter()-call_started)*1000, 'simulated': simulated})
                result = {'task_id': task['task_id'], 'variant': condition, 'topology_id': 'r2:' + condition, 'model': config['model'], 'simulated': simulated,
                          'answer': outputs['answer'], 'claims': [], 'annotation_status': 'pending', 'effect_metrics': 'Not Evaluated',
                          'sources': sources_for(task), 'snapshot_hash': digest(task['evidence']), 'nodes': trace,
                          'total_calls': len(trace), 'latency_ms': (time.perf_counter()-started)*1000, 'failure_status': None,
                          'estimated_micro_cny': sum(call['estimated_micro_cny'] for call in trace),
                          'actual_paid_cost_cny': 0 if simulated else None,
                          'billing_status': 'simulated_no_charge' if simulated else 'estimate_only_pending_provider_invoice'}
                guard.finish(group_id, result)
        results = guard.results()
        temp = output_dir / 'results.jsonl.tmp'
        temp.write_text(''.join(json.dumps(row, ensure_ascii=False, sort_keys=True) + '\n' for row in results), encoding='utf-8')
        os.replace(temp, output_dir / 'results.jsonl')
        summary = guard.snapshot()
        summary['simulated'] = simulated
        summary['actual_paid_cost_cny'] = 0 if simulated else None
        summary['billing_status'] = 'simulated_no_charge' if simulated else 'estimate_only_pending_provider_invoice'
        write_json(output_dir / 'budget-summary.json', summary)
        annotations = [{'blind_id': digest([manifest['manifest_hash'], row['task_id'], row['variant']])[:20], 'task_id': row['task_id'],
                        'answer': row['answer'], 'sources': row['sources'], 'claims': [], 'annotator_id': None, 'annotation_status': 'pending', 'simulated': simulated} for row in results]
        (output_dir / 'annotations.jsonl').write_text(''.join(json.dumps(row, ensure_ascii=False) + '\n' for row in annotations), encoding='utf-8')
        write_json(output_dir / 'annotation-key.json', {annotations[i]['blind_id']: {'task_id': row['task_id'], 'variant': row['variant']} for i, row in enumerate(results)})
        return results
    finally:
        guard.close()


def sources_for(task):
    return [{'citation_token': f'[{i}]', 'source_id': e['source_id'], 'text': e['text'], 'title': e.get('title'), 'page_number': e.get('page_number')} for i, e in enumerate(task['evidence'], 1)]


def messages_for(task, node, shared):
    return [{'role': 'system', 'content': PROMPTS[node]}, {'role': 'user', 'content': json.dumps({'question': task['claim'], 'sources': sources_for(task), 'shared_agent_messages': shared}, ensure_ascii=False, sort_keys=True)}]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--mode', choices=('dry', 'mock', 'live'), default='dry')
    parser.add_argument('--config', type=Path, default=ROOT / 'research/configs/deepseek-pilot.json')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--tokenizer', type=Path)
    parser.add_argument('--task-limit', type=int, default=10)
    parser.add_argument('--phase', choices=('main', 'pilot'), default='main')
    parser.add_argument('--key-stdin', action='store_true', help='Read a key without echo; never place it on the command line')
    parser.add_argument('--live-authorized', action='store_true', help='Explicit paid-execution authorization; also requires live_enabled=true and DEEPSEEK_API_KEY')
    args = parser.parse_args()
    if not args.tokenizer: parser.error('--tokenizer must refer to the official local tokenizer.json')
    config = load_config(args.config)
    key = os.environ.get('DEEPSEEK_API_KEY') if args.mode == 'live' else None
    if args.key_stdin:
        if args.mode != 'live': parser.error('--key-stdin is only for the authorized Pilot')
        key = getpass.getpass('DeepSeek key (not echoed): ')
    if args.mode == 'live':
        require_live(args.live_authorized, key, config)
        provider = LiveProvider(key, config['base_url'], config.get('request_timeout_seconds', 120))
    elif args.mode == 'mock':
        provider = MockProvider()
    else:
        provider = None
    result = run_experiment(config, args.output, OfficialTokenizer(args.tokenizer), provider, args.task_limit, args.mode, args.phase, args.live_authorized, key)
    print(json.dumps({'mode': args.mode, 'groups': len(result) if isinstance(result, list) else result['groups'], 'real_calls': getattr(provider, 'calls', 0) if args.mode == 'live' else 0, 'actual_paid_cost_cny': 0 if args.mode != 'live' else None, 'effect_metrics': 'Not Evaluated'}))


if __name__ == '__main__': main()
