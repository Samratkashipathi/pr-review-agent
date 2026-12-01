import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseOmpStream } from '../lib/agent.mjs';
import { parseSkillMeta } from '../lib/skills.mjs';

const ev = (o) => JSON.stringify(o);
const assistant = (text, usage) => ev({ type: 'message_end', message: { role: 'assistant', content: text ? [{ type: 'text', text }] : [], usage } });

test('parseOmpStream sums usage over every turn and keeps the last text answer', () => {
  const out = [
    ev({ type: 'session', id: 'abc' }),
    ev({ type: 'message_end', message: { role: 'user', content: 'q' } }),
    assistant('', { input: 3, output: 40, cacheRead: 20000, cacheWrite: 500, cost: { total: 0.02 } }), // tool-call turn
    'not json',
    assistant('{"answer":"x"}', { input: 2, output: 60, cacheRead: 21000, cacheWrite: 0, cost: { total: 0.03 } }),
    ev({ type: 'turn_end', message: { role: 'assistant', usage: { input: 999 } } }),
  ].join('\n');
  const r = parseOmpStream(out);
  assert.equal(r.text, '{"answer":"x"}');
  assert.equal(r.sessionId, 'abc');
  assert.deepEqual(r.usage, { input: 5, output: 100, cacheRead: 41000, cacheWrite: 500 });
  assert.equal(Math.round(r.costUsd * 100), 5);
});

test('parseSkillMeta reads quoted and folded front matter values', () => {
  const meta = parseSkillMeta(`---
name: "go-standards"
description: >
  Before writing Go,
  read this.
other: x
---
# Body`);
  assert.deepEqual(meta, { name: 'go-standards', description: 'Before writing Go, read this.' });
  assert.deepEqual(parseSkillMeta('# no front matter'), {});
});
