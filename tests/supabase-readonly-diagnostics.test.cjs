const test = require('node:test');
const assert = require('node:assert/strict');
const auth = require('../supabase-auth.js');

function queryResult(result) {
  const calls = [];
  const query = {
    select(columns) { calls.push(['select', columns]); return this; },
    eq(column, value) { calls.push(['eq', column, value]); return this; },
    limit(value) { calls.push(['limit', value]); return Promise.resolve(result); }
  };
  return { client: { from(table) { calls.push(['from', table]); return query; } }, calls };
}

test('read-only Supabase probe selects only metadata for the matching Firebase UID', async () => {
  const mock = queryResult({ data: [], error: null });
  const result = await auth.probeReadOnly(mock.client, 'firebase-user-123');
  assert.deepEqual(result, {
    ok: true, table: 'sync_items', uidMatched: true, readable: true, visibleRows: 0,
    rowVisibilityConfirmed: false
  });
  assert.deepEqual(mock.calls, [
    ['from', 'sync_items'],
    ['select', 'kind,item_id,deleted,updated_at'],
    ['eq', 'user_id', 'firebase-user-123'],
    ['limit', 1]
  ]);
});

test('read-only probe classifies a missing migration without leaking raw database errors', async () => {
  const mock = queryResult({ data: null, error: { code: 'PGRST205', message: 'private server detail' } });
  await assert.rejects(auth.probeReadOnly(mock.client, 'uid'), error => {
    assert.equal(error.category, 'schema');
    assert.match(error.message, /SQL-миграцию/);
    assert.ok(!error.message.includes('private server detail'));
    return true;
  });
});

test('read-only probe classifies RLS and Firebase third-party authorization failures', async () => {
  const mock = queryResult({ data: null, error: { code: '42501', message: 'denied' } });
  await assert.rejects(auth.probeReadOnly(mock.client, 'uid'), error => {
    assert.equal(error.category, 'authorization');
    assert.match(error.message, /Third-Party Auth/);
    return true;
  });
});

test('read-only probe rejects missing identity before making a request', async () => {
  let requested = false;
  await assert.rejects(auth.probeReadOnly({ from() { requested = true; } }, ''), /Firebase UID/);
  assert.equal(requested, false);
});
