#!/usr/bin/env python3
"""Offline, read-only R2 audit and explicitly human-completed R3 scoring. No transport."""
from __future__ import annotations
import argparse
import copy
from collections import Counter
import hashlib
import json
import math
from pathlib import Path
import re
import secrets
import sqlite3

from run_answer_experiment import digest, messages_for, sources_for, PROMPTS, TOPOLOGIES
from score_blind_pilot import score_annotations, aggregate

ROOT = Path(__file__).resolve().parents[2]
ART = ROOT / 'docs/research/artifacts/r2'
FIXTURE = ROOT / 'docs/acceptance/fixtures/citation-support-v1.jsonl'


def read_jsonl(path):
    return [json.loads(line) for line in Path(path).read_text(encoding='utf-8').splitlines() if line.strip()]


def file_hash(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def verify_hashes(hashes):
    for path, expected in hashes.items():
        if file_hash(path) != expected: raise ValueError(f'Original file hash mismatch: {path}')


def freeze_config(config, files):
    if config.get('mode') != 'offline' or config.get('paid_calls_allowed') is not False:
        raise ValueError('R3 freezes offline configurations only; paid execution is forbidden')
    return {'config': copy.deepcopy(config), 'config_hash': digest(config),
            'files': {str(Path(p).resolve()): file_hash(p) for p in files}}


def verify_freeze(frozen, config):
    if frozen['config_hash'] != digest(config) or frozen['config'] != config:
        raise ValueError('Frozen configuration changed')
    verify_hashes(frozen['files'])


def write_new(path, value, protected=()):
    path = Path(path).resolve()
    # Also protect the historical local checkpoints and raw R2 repository artifacts.
    original_export = ROOT.parent.parent / 'outputs/R2_20261031_authorized_pilot'
    for root in [ART, ROOT.parent / 'r2-authorized-one-task-pilot', original_export, *map(Path, protected)]:
        if path == root.resolve() or root.resolve() in path.parents:
            raise ValueError('Output may not overwrite an original Pilot directory')
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', encoding='utf-8', newline='\n') as handle:
        handle.write(value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def usage_cost(response):
    u = response.get('usage')
    if not isinstance(u, dict): raise ValueError('Usage missing; cost unknown, not zero')
    values = [u.get(k) for k in ('prompt_tokens', 'completion_tokens', 'total_tokens')]
    if any(type(v) is not int or v < 0 for v in values) or values[0] + values[1] != values[2]:
        raise ValueError('Usage inconsistent; cost unknown')
    if any(type(u.get(k)) is not int or u[k] < 0 for k in ('prompt_cache_hit_tokens', 'prompt_cache_miss_tokens')):
        raise ValueError('Usage cache accounting missing')
    if u['prompt_cache_hit_tokens'] + u['prompt_cache_miss_tokens'] != values[0]:
        raise ValueError('Usage cache accounting inconsistent')
    return values[0], values[1], values[0] * 2 + values[1] * 8


def real_rows(rows):
    seen = set()
    for row in rows:
        identity = row.get('task_id'), row.get('variant')
        if identity in seen or row.get('simulated') is not False or row.get('failure_status'):
            raise ValueError('Duplicate, failed or simulated result')
        seen.add(identity)
        sources = row.get('sources', [])
        ids = [s.get('source_id') for s in sources]
        tokens = [s.get('citation_token') for s in sources]
        if not sources or len(set(ids)) != len(ids) or len(set(tokens)) != len(tokens) or any(not isinstance(s, str) or not s for s in ids) or any(not isinstance(t, str) or not re.fullmatch(r'\[\d+\]', t) for t in tokens):
            raise ValueError('Source IDs and citation tokens must be unique and nonempty')
        if not row.get('nodes') or row['total_calls'] != len(row['nodes']): raise ValueError('Missing call trace')
        for node in row['nodes']:
            response = node['response']
            if node.get('simulated') is not False or response.get('simulated') is not False:
                raise ValueError('Simulated node or response cannot enter real results')
            usage_cost(response)
    for task_id, _ in seen:
        if {variant for task, variant in seen if task == task_id} != set(TOPOLOGIES):
            raise ValueError('Incomplete paired task')


def audit_rows(rows, manifest, tasks):
    real_rows(rows)
    task_map = {t['task_id']: t for t in tasks}
    if len(task_map) != len(tasks): raise ValueError('Duplicate Task ID')
    if set(t for t, _ in ((r['task_id'], r['variant']) for r in rows)) != set(task_map):
        raise ValueError('Task set mismatch')
    frozen = dict(manifest); saved = frozen.pop('manifest_hash')
    if digest(frozen) != saved or manifest['mode'] != 'live' or manifest['simulated'] is not False:
        raise ValueError('Manifest hash or mode differs')
    if manifest['taskset_hash'] != digest(tasks) or manifest['snapshot_hash'] != digest([t['evidence'] for t in tasks]):
        raise ValueError('Frozen task/evidence hash differs')
    if manifest['prompt_hash'] != digest(PROMPTS) or manifest['topology_hash'] != digest(TOPOLOGIES):
        raise ValueError('Frozen implementation prompts/topology differ')
    out = {'tasks': len(tasks), 'groups': len(rows), 'calls': 0, 'input_tokens': 0, 'output_tokens': 0,
           'estimated_micro_cny': 0, 'provider_invoice_cny': None, 'usage_missing_calls': 0,
           'failed_calls': 0, 'duplicate_call_ids': 0, 'conditions': [], 'quality': 'Not Evaluated'}
    response_ids, payloads = set(), {}
    for row in rows:
        task, outputs = task_map[row['task_id']], {}
        if row['sources'] != sources_for(task) or row['snapshot_hash'] != digest(task['evidence']):
            raise ValueError('Evidence snapshot differs')
        if [(n['node'], n['shared_from']) for n in row['nodes']] != TOPOLOGIES[row['variant']]:
            raise ValueError('Actual topology differs from frozen topology')
        item = {'task_id': row['task_id'], 'condition': row['variant'], 'calls': len(row['nodes']),
                'input_tokens': 0, 'output_tokens': 0, 'estimated_micro_cny': 0,
                'latency_ms': row['latency_ms'], 'call_latency_ms_sum': 0, 'trace': [],
                'models': set(), 'fingerprints': set(), 'cache_hit_tokens': 0, 'cache_miss_tokens': 0}
        for node in row['nodes']:
            messages = messages_for(task, node['node'], {p: outputs[p] for p in node['shared_from']})
            request = {'model': manifest['config']['model'], 'messages': messages, 'thinking': {'type': 'disabled'},
                       'reasoning_effort': 'none', 'temperature': 0, 'top_p': 1, 'max_tokens': 1024,
                       'stream': False, 'tool_choice': 'none'}
            if node['messages'] != messages or node['prompt_hash'] != digest(messages) or node['request_hash'] != digest(request):
                raise ValueError('Prompt, request hash or shared messages differ')
            response = node['response']
            if response.get('finish_reason') != 'stop' or not response.get('response_id') or not response.get('system_fingerprint'):
                raise ValueError('Incomplete response identity or finish state')
            if response['model'] != manifest['config']['model'] or any(response.get(k) for k in ('tool_calls', 'server_tool_usage', 'reasoning_content')):
                raise ValueError('Model or tools differ')
            if response['response_id'] in response_ids: raise ValueError('Duplicate provider response ID')
            response_ids.add(response['response_id'])
            payloads.setdefault(node['request_hash'], []).append({'condition': row['variant'], 'node': node['node']})
            inp, completion, cost = usage_cost(response)
            if cost != node['estimated_micro_cny']: raise ValueError('Node estimate differs from Usage')
            if not all(isinstance(v, (int, float)) and math.isfinite(v) and v >= 0 for v in (node['latency_ms'], row['latency_ms'])):
                raise ValueError('Invalid elapsed time')
            for k, v in [('input_tokens', inp), ('output_tokens', completion), ('estimated_micro_cny', cost)]: item[k] += v
            item['cache_hit_tokens'] += response['usage']['prompt_cache_hit_tokens']
            item['cache_miss_tokens'] += response['usage']['prompt_cache_miss_tokens']
            item['call_latency_ms_sum'] += node['latency_ms']
            item['models'].add(response['model']); item['fingerprints'].add(response['system_fingerprint'])
            item['trace'].append({'node': node['node'], 'receives': node['shared_from'],
                                  'prompt_hash': node['prompt_hash'], 'request_hash': node['request_hash']})
            outputs[node['node']] = response['content']
        if row['answer'] != outputs['answer'] or row['estimated_micro_cny'] != item['estimated_micro_cny']:
            raise ValueError('Final answer or group accounting differs')
        if item['call_latency_ms_sum'] > item['latency_ms'] + 1: raise ValueError('Group/call latency inconsistent')
        for key in ('models', 'fingerprints'): item[key] = sorted(item[key])
        out['calls'] += item['calls']
        for key in ('input_tokens', 'output_tokens', 'estimated_micro_cny'): out[key] += item[key]
        out['conditions'].append(item)
    out['identical_request_payloads'] = [{'request_hash': key, 'count': len(value), 'occurrences': value}
                                         for key, value in payloads.items() if len(value) > 1]
    base = next(item for item in out['conditions'] if item['condition'] == 'single-agent')
    for item in out['conditions']:
        item['difference_from_single'] = {k: {'absolute': item[k] - base[k],
            'relative': (item[k] - base[k]) / base[k] if base[k] else None}
            for k in ('calls', 'input_tokens', 'output_tokens', 'estimated_micro_cny', 'latency_ms')}
    return out


def audit_ledger(path, rows, manifest):
    # mode=ro prevents accidental DDL/accounting writes; do not instantiate BudgetGuard here.
    db = sqlite3.connect(Path(path).resolve().as_uri() + '?mode=ro', uri=True)
    db.row_factory = sqlite3.Row
    try:
        if db.execute('SELECT hash FROM meta WHERE id=1').fetchone()[0] != manifest['manifest_hash']:
            raise ValueError('Ledger manifest differs')
        groups = list(db.execute('SELECT * FROM groups'))
        calls = {r['id']: r for r in db.execute('SELECT * FROM calls')}
        if len(groups) != len(rows) or len(calls) != sum(len(r['nodes']) for r in rows): raise ValueError('Ledger counts differ')
        for row in rows:
            group_id = row['task_id'] + ':' + row['variant']
            group = next((g for g in groups if g['id'] == group_id), None)
            if not group or group['status'] != 'completed' or group['held'] != 0 or group['spent'] != row['estimated_micro_cny'] or json.loads(group['result']) != row:
                raise ValueError('Ledger group differs')
            for node in row['nodes']:
                call = calls.get(group_id + ':' + node['node'])
                if not call or call['status'] != 'completed' or call['error_kind'] or json.loads(call['response']) != node['response'] or digest(json.loads(call['request'])) != node['request_hash']:
                    raise ValueError('Ledger call differs')
        return {'completed_calls': len(calls), 'completed_groups': len(groups), 'held_micro_cny': 0,
                'estimated_micro_cny': sum(g['spent'] for g in groups), 'opened_read_only': True}
    finally:
        db.close()


def blind_packet(rows, tasks):
    real_rows(rows)
    task_map = {t['task_id']: t for t in tasks}
    packet, key = [], {}
    for row in rows:
        task = task_map[row['task_id']]
        if row['sources'] != sources_for(task): raise ValueError('Question/evidence binding differs')
        blind_id = secrets.token_hex(16)
        packet.append({'blind_id': blind_id, 'question': task['claim'], 'answer': row['answer'], 'sources': row['sources']})
        key[blind_id] = {'task_id': row['task_id'], 'variant': row['variant'],
                         'answer_hash': digest(row['answer']), 'sources_hash': digest(row['sources']),
                         'question_hash': digest(task['claim'])}
    secrets.SystemRandom().shuffle(packet)
    return packet, key


def render_review(packet):
    allowed = {'blind_id', 'question', 'answer', 'sources'}
    if any(set(row) != allowed for row in packet): raise ValueError('Non-blind metadata refused')
    data = json.dumps(packet, ensure_ascii=False).replace('<', '\\u003c').replace('&', '\\u0026')
    template = Path(__file__).with_name('r3_blind_review.html').read_text(encoding='utf-8')
    return template.replace('__BLIND_DATA__', data)


def score_packet(rows, annotations, key, tasks):
    real_rows(rows)
    original = {(r['task_id'], r['variant']): r for r in rows}
    task_map = {t['task_id']: t for t in tasks}
    if len(key) != len(rows) or len({(v['task_id'], v['variant']) for v in key.values()}) != len(rows):
        raise ValueError('Non-bijective blind mapping')
    converted = []
    for annotation in annotations:
        if annotation.get('simulated') is True or annotation.get('mode') in ('mock', 'dry'):
            raise ValueError('Simulated annotations cannot become real evidence judgments')
        identity = key.get(annotation.get('blind_id'))
        if not identity: raise ValueError('Unknown blind ID')
        row = original.get((identity['task_id'], identity['variant']))
        if row is None: raise ValueError('Unknown condition binding')
        question = task_map[row['task_id']]['claim']
        if identity['answer_hash'] != digest(row['answer']) or identity['sources_hash'] != digest(row['sources']) or identity['question_hash'] != digest(question):
            raise ValueError('Original answer/evidence/question binding changed')
        if annotation.get('question') != question or annotation.get('answer') != row['answer'] or annotation.get('sources') != row['sources']:
            raise ValueError('Review altered original question, answer or evidence')
        if annotation.get('coverage_reviewed') is not True or annotation.get('claims_confirmed_by_human') is not True:
            raise ValueError('Human atomic claim/coverage confirmation pending')
        claims = annotation.get('claims', [])
        ids = [c.get('claim_id') for c in claims]
        if not claims or len(set(ids)) != len(ids): raise ValueError('Missing or duplicate claims')
        for claim in claims:
            if type(claim.get('factual')) is not bool or not claim.get('text') or claim['text'] not in row['answer']:
                raise ValueError('Claim must be human-confirmed, verbatim answer text with factual flag')
        converted.append({**copy.deepcopy(annotation), 'task_id': row['task_id'], 'simulated': False})
    scored = score_annotations(rows, converted, key)
    for item in scored['per_answer']:
        ann = next(a for a in converted if a['blind_id'] == item['blind_id'])
        counts = Counter(c['support_label'] for c in ann['claims'] if c['factual'])
        item['claim_labels'] = {label: counts[label] for label in ('supported', 'partially_supported', 'contradicted', 'insufficient_evidence')}
        item['uncited_factual_claim_count'] = sum(c['factual'] and not c.get('citations') for c in ann['claims'])
        item['factual_claims_without_full_citation_support'] = item['factual_claim_count'] - round((item['claim_citation_support_rate'] or 0) * item['factual_claim_count'])
    # Recompute after applying R3's distinction between uncited and invalid citations.
    scored['variants'] = {variant: aggregate([item for item in scored['per_answer'] if item['variant'] == variant])
                          for variant in TOPOLOGIES}
    scored['paired_differences'] = []
    for task_id in {r['task_id'] for r in rows}:
        paired = [r for r in scored['per_answer'] if r['task_id'] == task_id]
        base = next(r for r in paired if r['variant'] == 'single-agent')
        for row in paired:
            scored['paired_differences'].append({'task_id': task_id, 'condition': row['variant'],
                'relative_to': 'single-agent', 'metrics': {k: {
                    'absolute': row[k] - base[k] if row[k] is not None and base[k] is not None else None,
                    'relative': (row[k] - base[k]) / base[k] if row[k] is not None and base[k] else None}
                    for k in ('claim_citation_support_rate', 'citation_resolution_rate')}})
    scored['quality_ranking'] = None
    scored['annotation_provenance'] = 'Human identity and full coverage are declarations, not independently certified.'
    return scored


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('prepare', 'score', 'verify', 'verify-freeze'))
    parser.add_argument('--output', type=Path)
    parser.add_argument('--annotations', type=Path)
    parser.add_argument('--key', type=Path)
    parser.add_argument('--hashes', type=Path)
    parser.add_argument('--config', type=Path)
    parser.add_argument('--ledger', type=Path, default=ROOT.parent / 'r2-authorized-one-task-pilot/budget.sqlite')
    args = parser.parse_args()
    if args.action == 'verify-freeze':
        if not args.hashes or not args.config: parser.error('--hashes and --config are required')
        verify_freeze(json.loads(args.hashes.read_text(encoding='utf-8')), json.loads(args.config.read_text(encoding='utf-8')))
        print('Offline configuration and source hashes verified'); return
    if args.action == 'verify':
        if not args.hashes: parser.error('--hashes is required')
        verify_hashes(json.loads(args.hashes.read_text(encoding='utf-8')))
        print('Original file hashes verified'); return
    rows = read_jsonl(ART / 'pilot-results.jsonl')
    manifest = json.loads((ART / 'pilot-manifest.json').read_text(encoding='utf-8'))
    if hashlib.sha256(FIXTURE.read_bytes().replace(b'\r\n', b'\n')).hexdigest() != manifest['fixture_canonical_lf_sha256']:
        raise ValueError('Historical full fixture hash differs')
    runner = Path(__file__).with_name('run_answer_experiment.py')
    budget_source = Path(__file__).with_name('experiment_budget.py')
    if hashlib.sha256(runner.read_bytes() + budget_source.read_bytes()).hexdigest() != manifest['implementation_hash']:
        raise ValueError('Historical runner/budget implementation hash differs')
    task_ids = {r['task_id'] for r in rows}
    tasks = [t for t in read_jsonl(FIXTURE) if t['task_id'] in task_ids]
    summary = audit_rows(rows, manifest, tasks)
    if not args.output: parser.error('--output is required')
    protected = [ART, args.ledger.parent]
    if args.action == 'score':
        if not args.annotations or not args.key or not args.hashes: parser.error('Scoring requires annotations, coordinator key and original hashes')
        verify_hashes(json.loads(args.hashes.read_text(encoding='utf-8')))
        result = score_packet(rows, read_jsonl(args.annotations), json.loads(args.key.read_text(encoding='utf-8')), tasks)
        write_new(args.output, result, [*protected, args.annotations, args.key, args.hashes]); return
    if args.output.exists(): parser.error('Use a new output directory; originals and prior reviews are preserved')
    paths = list(ART.iterdir()) + [FIXTURE, Path(__file__), Path(__file__).with_name('run_answer_experiment.py'), Path(__file__).with_name('experiment_budget.py')]
    paths = [p for p in paths if p.is_file()]
    export = ROOT.parent.parent / 'outputs/R2_20261031_authorized_pilot'
    if export.exists():
        paths += [p for p in export.rglob('*') if p.is_file()]
    if args.ledger.exists():
        paths += [p for p in args.ledger.parent.iterdir() if p.is_file()]
        summary['ledger'] = audit_ledger(args.ledger, rows, manifest)
    else: summary['ledger'] = {'status': 'missing; no replacement generated'}
    # Exported copies must equal original live checkpoint files when available.
    for name, expected in json.loads((ART / 'pilot-summary.json').read_text(encoding='utf-8'))['source_sha256'].items():
        path = args.ledger.parent / name
        if path.exists() and file_hash(path) != expected: raise ValueError('Historical recorded hash differs')
        exported = ART / ('pilot-' + name)
        if exported.exists() and file_hash(exported) != expected: raise ValueError('Exported Pilot copy differs')
    budget = json.loads((ART / 'pilot-budget-summary.json').read_text(encoding='utf-8'))
    if budget['usage_estimated_micro_cny'] != summary['estimated_micro_cny'] or budget['held_micro_cny'] != 0:
        raise ValueError('Budget summary differs')
    hashes = {str(p.resolve()): file_hash(p) for p in paths}
    packet, key = blind_packet(rows, tasks)
    write_new(args.output / 'coordinator/original-hashes.json', hashes, protected)
    write_new(args.output / 'coordinator/annotation-key.json', key, protected)
    write_new(args.output / 'audit.json', summary, protected)
    write_new(args.output / 'reviewer/packet.jsonl', ''.join(json.dumps(p, ensure_ascii=False) + '\n' for p in packet), protected)
    write_new(args.output / 'reviewer/review.html', render_review(packet), protected)
    verify_hashes(hashes)
    print(json.dumps({'groups': summary['groups'], 'calls': summary['calls'], 'quality': 'Not Evaluated', 'new_paid_calls': 0}))


if __name__ == '__main__': main()
