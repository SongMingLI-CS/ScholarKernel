#!/usr/bin/env python3
"""Prepare an offline R4 interface over the exact, read-only R3 blind packet."""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SOURCE = ROOT / 'docs/research/artifacts/r3/reviewer/packet.jsonl'
DEFAULT_OUTPUT = ROOT / 'docs/research/artifacts/r4/reviewer'


def prepare(output: Path):
    output = output.resolve()
    # Never modify historical inputs or their coordinator mapping.
    for protected in ('r2', 'r3'):
        folder = (ROOT / 'docs/research/artifacts' / protected).resolve()
        if folder == output or folder in output.parents:
            raise ValueError('Historical research artifacts are read-only')
    raw = SOURCE.read_bytes()
    packet = [json.loads(line) for line in raw.decode('utf-8').splitlines() if line.strip()]
    if len(packet) != 3 or len({row['blind_id'] for row in packet}) != 3:
        raise ValueError('Expected the three unique original blind records')
    for row in packet:
        if set(row) != {'blind_id', 'question', 'answer', 'sources'}:
            raise ValueError('Blind packet contains non-review fields')
        if not all(isinstance(row[field], str) and row[field] for field in ('blind_id', 'question', 'answer')):
            raise ValueError('Missing blind identity, question or answer')
        if not isinstance(row['sources'], list) or not row['sources']:
            raise ValueError('Missing evidence snapshot')
        for source in row['sources']:
            if set(source) != {'citation_token', 'page_number', 'source_id', 'text', 'title'}:
                raise ValueError('Evidence contains non-review fields')
    data = json.dumps(packet, ensure_ascii=False).replace('<', '\\u003c').replace('>', '\\u003e').replace('&', '\\u0026')
    template = Path(__file__).with_name('r4_blind_review.html').read_text(encoding='utf-8')
    html = template.replace('__BLIND_DATA__', data).replace('__PACKET_SHA256__', hashlib.sha256(raw).hexdigest()).encode('utf-8')
    outputs = {'packet.jsonl': raw, 'review.html': html}
    # Validate all collisions before writing; reruns may only reproduce identical bytes.
    for name, content in outputs.items():
        target = output / name
        if target.exists() and target.read_bytes() != content:
            raise ValueError(f'Refusing to overwrite a different existing file: {target}')
    output.mkdir(parents=True, exist_ok=True)
    for name, content in outputs.items():
        target = output / name
        if not target.exists():
            with target.open('xb') as handle:
                handle.write(content)
    return output


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args()
    print(prepare(args.output))
