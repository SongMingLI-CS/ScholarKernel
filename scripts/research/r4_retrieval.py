#!/usr/bin/env python3
"""Freeze, run and score a real production-BM25 SciFact exploratory benchmark.

Only --download accesses the network (the official BEIR archive). Model calls,
weight downloads, training and old ranking edits are absent from this script.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
import csv
from datetime import datetime, timezone
import hashlib
import json
import math
import platform
from pathlib import Path
import subprocess
import sys
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'scripts/acceptance'))
from retrieval_metrics import PROTOCOL, ndcg_at_k  # noqa: E402

DEPTHS = (8, 20, 50, 100)
URL = 'https://public.ukp.informatik.tu-darmstadt.de/thakur/BEIR/datasets/scifact.zip'
OFFICIAL_MD5 = '5f7d1de60b170fc8027bb7898e2efca1'


def sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def write_new_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open('x', encoding='utf-8', newline='\n') as out:
        json.dump(value, out, indent=2, sort_keys=True, ensure_ascii=False, allow_nan=False)
        out.write('\n')


def load_beir(root, split):
    def read_unique(name):
        result = {}
        for line in (root / name).read_text(encoding='utf-8').splitlines():
            row = json.loads(line)
            if not isinstance(row.get('_id'), str) or not row['_id'] or row['_id'] in result:
                raise ValueError('missing or duplicate raw ID')
            if not isinstance(row.get('text'), str):
                raise ValueError('missing document/query text')
            result[row['_id']] = row
        return result
    corpus, queries = read_unique('corpus.jsonl'), read_unique('queries.jsonl')
    qrels = defaultdict(dict)
    with (root / f'qrels/{split}.tsv').open(encoding='utf-8', newline='') as source:
        reader = csv.DictReader(source, delimiter='\t')
        if reader.fieldnames != ['query-id', 'corpus-id', 'score']:
            raise ValueError('invalid BEIR qrels header')
        for row in reader:
            qid, did, grade = row['query-id'], row['corpus-id'], float(row['score'])
            if qid not in queries or did not in corpus:
                raise ValueError('qrels refer to missing query/corpus document')
            if not math.isfinite(grade) or grade < 0 or did in qrels[qid]:
                raise ValueError('invalid/duplicate relevance judgment')
            qrels[qid][did] = grade
    if not qrels:
        raise ValueError('empty qrels')
    return corpus, queries, dict(qrels)


def evaluate(rows, qrels, query_ids):
    universe = set(query_ids)
    if len(universe) != len(query_ids) or universe != set(qrels):
        raise ValueError('qrels/query universe mismatch')
    groups, seen = defaultdict(list), set()
    for row in rows:
        key = row['query_id'], row['candidateK']
        if key in seen or key[0] not in universe or key[1] not in DEPTHS:
            raise ValueError('duplicate/unknown query-depth observation')
        seen.add(key)
        candidates, final = row['candidateIds'], row['finalIds']
        if len(candidates) > key[1] or len(final) > 8 or not set(final) <= set(candidates):
            raise ValueError('invalid final candidate mapping')
        # Canonical implementation validates duplicate IDs, finite non-negative grades and linear gains.
        ndcg_at_k(candidates, qrels[key[0]], key[1])
        ndcg = ndcg_at_k(final, qrels[key[0]], 8)
        if row['rerankerInputCount'] != 0 or row['fallbackReason'] != 'reranker-disabled-lexical-only':
            raise ValueError('run is not the declared lexical-only experiment')
        latency = row['latency_ms']
        if not isinstance(latency, (int, float)) or not math.isfinite(latency) or latency < 0:
            raise ValueError('invalid latency')
        positives = {doc for doc, grade in qrels[key[0]].items() if grade > 0}
        eligible = bool(positives)
        groups[key[1]].append({
            'query_id': key[0], 'eligible': eligible, 'latency_ms': latency,
            'candidate_recall': len(set(candidates) & positives) / len(positives) if eligible else None,
            'final_Recall@8': len(set(final) & positives) / len(positives) if eligible else None,
            'MRR@8': next((1 / rank for rank, doc in enumerate(final, 1) if doc in positives), 0) if eligible else None,
            'nDCG@8': ndcg if eligible else None,
        })
    expected = {(qid, depth) for qid in query_ids for depth in DEPTHS}
    if seen != expected:
        raise ValueError('incomplete fixed query universe at all four depths')
    reports = {}
    for depth in DEPTHS:
        records = groups[depth]
        eligible = [row for row in records if row['eligible']]
        times = sorted(row['latency_ms'] for row in records)
        reports[str(depth)] = {
            'query_count': len(records), 'eligible_queries': len(eligible),
            'queries_without_positive_qrels': len(records) - len(eligible),
            **{metric: sum(row[metric] for row in eligible) / len(eligible) if eligible else None
               for metric in ('candidate_recall', 'final_Recall@8', 'MRR@8', 'nDCG@8')},
            'zero_positive_query_count': sum(row['candidate_recall'] == 0 for row in eligible),
            'latency_p50_ms': times[math.ceil(len(times) * .5) - 1],
            'latency_p95_ms': times[math.ceil(len(times) * .95) - 1],
            'reranker_input_count_total': 0, 'reranker_input_count_mean': 0,
            'available_reranker_pool_count_mean': sum(len(row['candidateIds']) for row in rows if row['candidateK'] == depth) / len(records),
            'fallback_count': len(records), 'failure_count': 0, 'paid_model_cost_usd_total': 0,
            'paid_model_cost_usd_per_query': 0, 'local_compute_cost_usd': None,
        }
    return {'protocol': PROTOCOL, 'aggregation': 'query macro over queries with positive qrels; no-hit queries included',
            'no_positive_qrels_policy': 'exclude from quality macro and count explicitly; include in latency',
            'unjudged_gain': 0, 'gain': 'linear qrel score in both DCG and IDCG',
            'mrr_positive_definition': 'qrel score > 0', 'final_k': 8,
            'latency_quantiles': 'nearest rank; one measured retrieval per query/depth; local scoring+sort+RRF only',
            'dense': 'NotEvaluated', 'cross_encoder': 'NotEvaluated', 'depths': reports}


def download(data_parent):
    data_parent.mkdir(parents=True, exist_ok=True)
    archive = data_parent / 'scifact.zip'
    if archive.exists() or (data_parent / 'scifact').exists():
        raise FileExistsError('refusing to replace existing dataset/archive')
    # A single, verified official URL. No tar paths, redirects to arbitrary supplied hosts, or model calls.
    with urllib.request.urlopen(URL, timeout=90) as response, archive.open('xb') as out:
        while block := response.read(1024 * 1024):
            out.write(block)
    if hashlib.md5(archive.read_bytes()).hexdigest() != OFFICIAL_MD5:
        raise ValueError('archive MD5 differs from official BEIR distribution')
    with zipfile.ZipFile(archive) as zipped:
        for name in ('scifact/corpus.jsonl', 'scifact/queries.jsonl', 'scifact/qrels/test.tsv', 'scifact/qrels/train.tsv'):
            target = data_parent / name
            target.parent.mkdir(parents=True, exist_ok=True)
            with target.open('xb') as out:
                out.write(zipped.read(name))
    return {'archive_sha256': sha256(archive), 'archive_md5': OFFICIAL_MD5}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--data', type=Path, default=ROOT.parent / 'r4-data/scifact')
    parser.add_argument('--config', type=Path, default=ROOT / 'research/configs/r4-retrieval-scifact.json')
    parser.add_argument('--output-prefix', type=Path, default=ROOT / 'docs/research/artifacts/r4/retrieval-scifact-bm25-v1')
    parser.add_argument('--download', action='store_true')
    args = parser.parse_args()
    if args.download:
        print(json.dumps(download(args.data.parent)))
        return
    config = json.loads(args.config.read_text(encoding='utf-8'))
    if config['candidate_depths'] != list(DEPTHS) or config['final_k'] != 8 or config['official_split'] != 'test':
        raise ValueError('unsupported frozen experiment protocol')
    corpus, queries, qrels = load_beir(args.data, config['official_split'])
    query_ids = sorted(qrels)
    archive = args.data.parent / 'scifact.zip'
    data_hashes = {name: sha256(args.data / relative) for name, relative in {
        'corpus': 'corpus.jsonl', 'queries': 'queries.jsonl', 'qrels': 'qrels/test.tsv'}.items()}
    implementation_files = ['scripts/research/r4_retrieval.py', 'scripts/research/r4_retrieval.ts',
                            'scripts/acceptance/retrieval_metrics.py', 'src/lib/document/rerank-gateway.ts',
                            'src/lib/tools/academic-search-strategy.ts']
    implementation_hashes = {name: sha256(ROOT / name) for name in implementation_files}
    freeze_file = Path(str(args.output_prefix) + '-freeze.json')
    trace_file = Path(str(args.output_prefix) + '-trace.jsonl')
    summary_file = Path(str(args.output_prefix) + '-summary.json')
    for target in (freeze_file, trace_file, summary_file):
        if target.exists():
            raise FileExistsError(f'refusing to overwrite {target}')
    freeze = {
        'experiment_id': config['experiment_id'], 'frozen_at_utc': datetime.now(timezone.utc).isoformat(),
        'config': config, 'config_sha256': sha256(args.config), 'data_sha256': data_hashes,
        'archive_sha256': sha256(archive) if archive.exists() else None,
        'query_ids': query_ids, 'query_ids_sha256': hashlib.sha256(('\n'.join(query_ids) + '\n').encode()).hexdigest(),
        'corpus_count': len(corpus), 'all_queries_count': len(queries), 'evaluated_queries_count': len(query_ids),
        'qrel_count': sum(len(judgments) for judgments in qrels.values()),
        'implementation_sha256': implementation_hashes,
        'git_revision': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=ROOT, text=True).strip(),
        'revision_note': 'script and production hashes identify exact evaluated bytes, including uncommitted R4 files',
        'python': platform.python_version(), 'platform': platform.platform(), 'processor': platform.processor(),
    }
    write_new_json(freeze_file, freeze)  # Written before retrieval/quality scoring, never retroactively fitted.
    command = ['node', '--import', 'tsx', 'scripts/research/r4_retrieval.ts', str(args.data.resolve()), str(freeze_file), str(trace_file)]
    completed = subprocess.run(command, cwd=ROOT, text=True, check=True, capture_output=True)
    print(completed.stderr, end='', file=sys.stderr)
    if implementation_hashes != {name: sha256(ROOT / name) for name in implementation_files}:
        raise ValueError('implementation changed during retrieval; results not scored')
    if data_hashes != {name: sha256(args.data / relative) for name, relative in {
        'corpus': 'corpus.jsonl', 'queries': 'queries.jsonl', 'qrels': 'qrels/test.tsv'}.items()}:
        raise ValueError('dataset changed during retrieval')
    rows = [json.loads(line) for line in trace_file.read_text(encoding='utf-8').splitlines()]
    result = evaluate(rows, qrels, query_ids)
    result.update(experiment_id=config['experiment_id'], data_kind='real_offline', split_usage='exploratory development only',
                  frozen_manifest_sha256=sha256(freeze_file), trace_sha256=sha256(trace_file),
                  completed_at_utc=datetime.now(timezone.utc).isoformat(), runtime=json.loads(completed.stdout),
                  retrieval_command=command, qrels=qrels,
                  limitations=config['limitations'])
    write_new_json(summary_file, result)
    print(json.dumps({key: result[key] for key in ('experiment_id', 'trace_sha256', 'depths')}, indent=2))


if __name__ == '__main__':
    main()
