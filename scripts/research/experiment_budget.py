"""Atomic SQLite experiment reservations. Integer micro-CNY, no network or keys."""
from __future__ import annotations
import json
import sqlite3


class BudgetGuard:
    def __init__(self, path, config, manifest_hash):
        self.config = config
        self.db = sqlite3.connect(path, timeout=15)
        self.db.row_factory = sqlite3.Row
        self.db.execute('PRAGMA busy_timeout=15000')
        self.db.executescript('''
          CREATE TABLE IF NOT EXISTS meta (id INTEGER PRIMARY KEY CHECK(id=1), hash TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS groups (id TEXT PRIMARY KEY, condition TEXT NOT NULL, phase TEXT NOT NULL,
            max_calls INTEGER NOT NULL, held INTEGER NOT NULL, spent INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL, result TEXT);
          CREATE TABLE IF NOT EXISTS calls (id TEXT PRIMARY KEY, group_id TEXT NOT NULL,
            status TEXT NOT NULL, request TEXT NOT NULL, response TEXT, error_kind TEXT);
        ''')
        if manifest_hash is not None:
            with self.db:
                self.db.execute('INSERT OR IGNORE INTO meta VALUES (1,?)', (manifest_hash,))
            if self.db.execute('SELECT hash FROM meta WHERE id=1').fetchone()['hash'] != manifest_hash:
                raise ValueError('Frozen experiment manifest differs from checkpoint')

    def close(self):
        self.db.close()

    @property
    def call_reserve(self):
        p = self.config['pricing']
        return self.config['max_input_tokens_per_call'] * p['input_micro_cny_per_token'] + self.config['max_output_tokens_per_call'] * p['output_micro_cny_per_token']

    def reserve(self, group_id, condition, phase):
        if phase not in ('main', 'pilot'): raise ValueError('Unknown budget phase')
        maximum = self.config['call_limits'][condition]
        amount = self.call_reserve * maximum
        self.db.execute('BEGIN IMMEDIATE')
        try:
            prior = self.db.execute('SELECT status FROM groups WHERE id=?', (group_id,)).fetchone()
            if prior:
                if prior['status'] == 'completed':
                    self.db.rollback(); return False
                raise RuntimeError('Group already reserved/uncertain/blocked; automatic replay is forbidden')
            total, count = self.db.execute('SELECT COALESCE(SUM(held+spent),0), COUNT(*) FROM groups').fetchone()
            phase_total = self.db.execute('SELECT COALESCE(SUM(held+spent),0) FROM groups WHERE phase=?', (phase,)).fetchone()[0]
            budget = self.config['budget']
            if count >= self.config['max_groups'] or total + amount > min(budget['planned_limit_micro_cny'], budget['hard_target_micro_cny']) or phase_total + amount > budget[f'{phase}_limit_micro_cny']:
                raise RuntimeError('Insufficient group reservation budget')
            self.db.execute('INSERT INTO groups (id,condition,phase,max_calls,held,status) VALUES (?,?,?,?,?,?)', (group_id, condition, phase, maximum, amount, 'reserved'))
            self.db.commit(); return True
        except BaseException:
            self.db.rollback(); raise

    def start_call(self, group_id, node_id, request):
        self.db.execute('BEGIN IMMEDIATE')
        try:
            group = self.db.execute('SELECT * FROM groups WHERE id=?', (group_id,)).fetchone()
            count = self.db.execute('SELECT COUNT(*) FROM calls WHERE group_id=?', (group_id,)).fetchone()[0]
            if not group or group['status'] != 'reserved' or count >= group['max_calls']:
                raise RuntimeError('Call limit exceeded or group stopped')
            try:
                self.db.execute('INSERT INTO calls VALUES (?,?,?,?,?,?)', (group_id + ':' + node_id, group_id, 'in_flight', json.dumps(request, sort_keys=True), None, None))
            except sqlite3.IntegrityError as error:
                raise RuntimeError('Call already exists; no automatic retry') from error
            self.db.commit()
        except BaseException:
            self.db.rollback(); raise

    def settle(self, group_id, node_id, response):
        if not isinstance(response.get('content'), str) or response.get('finish_reason') not in ('stop', 'length'):
            raise RuntimeError('Incomplete or unsupported provider response')
        usage = response.get('usage')
        allowed = (self.config['model'], self.config['expected_version'])
        if response.get('model') not in allowed or response.get('tool_calls') or response.get('server_tool_usage') or response.get('reasoning_content'):
            raise RuntimeError('Model changed or unexpected tool usage')
        if not isinstance(usage, dict): raise RuntimeError('Missing provider usage')
        inp, out = usage.get('prompt_tokens'), usage.get('completion_tokens')
        if any(type(value) is not int or value < 0 for value in (inp, out)):
            raise RuntimeError('Invalid provider usage')
        if inp > self.config['max_input_tokens_per_call'] or out > self.config['max_output_tokens_per_call'] or usage.get('total_tokens') != inp + out:
            raise RuntimeError('Usage exceeds reserved token limits or is inconsistent')
        p = self.config['pricing']; cost = inp * p['input_micro_cny_per_token'] + out * p['output_micro_cny_per_token']
        with self.db:
            updated = self.db.execute("UPDATE calls SET status='completed',response=? WHERE id=? AND status='in_flight'", (json.dumps(response, sort_keys=True), group_id + ':' + node_id))
            if updated.rowcount != 1: raise RuntimeError('Call cannot be settled twice')
            self.db.execute('UPDATE groups SET held=held-?, spent=spent+? WHERE id=?', (self.call_reserve, cost, group_id))
        return cost

    def stop(self, group_id, node_id=None, uncertain=True):
        with self.db:
            self.db.execute('UPDATE groups SET status=? WHERE id=?', ('uncertain' if uncertain else 'blocked', group_id))
            if not uncertain: self.db.execute('UPDATE groups SET held=0 WHERE id=?', (group_id,))
            if node_id:
                self.db.execute("UPDATE calls SET status='uncertain',error_kind='unreconciled_request' WHERE id=? AND status='in_flight'", (group_id + ':' + node_id,))

    def finish(self, group_id, result):
        with self.db:
            outstanding = self.db.execute("SELECT COUNT(*) FROM calls WHERE group_id=? AND status!='completed'", (group_id,)).fetchone()[0]
            if outstanding: raise RuntimeError('Outstanding request needs reconciliation')
            self.db.execute("UPDATE groups SET status='completed',held=0,result=? WHERE id=? AND status='reserved'", (json.dumps(result, sort_keys=True), group_id))

    def results(self):
        return [json.loads(row[0]) for row in self.db.execute("SELECT result FROM groups WHERE status='completed' ORDER BY rowid")]

    def snapshot(self):
        held, spent = self.db.execute('SELECT COALESCE(SUM(held),0),COALESCE(SUM(spent),0) FROM groups').fetchone()
        return {'held_micro_cny': held, 'usage_estimated_micro_cny': spent, 'simulated': True, 'actual_paid_cost_cny': 0}
