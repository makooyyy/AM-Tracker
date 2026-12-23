const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const sql = fs.readFileSync(path.join(root, 'supabase/schema.sql'), 'utf8');
const config = fs.readFileSync(path.join(root, 'supabase-config.js'), 'utf8');
const guide = fs.readFileSync(path.join(root, 'supabase/README.md'), 'utf8');

test('Supabase schema stores all Tracker and Reader data categories', () => {
  for (const kind of ['title', 'awards', 'progress', 'profile', 'activity_log',
    'reader_title', 'reader_notification', 'settings', 'sync_meta']) {
    assert.ok(sql.includes("'" + kind + "'"), 'missing kind: ' + kind);
  }
  assert.ok(sql.includes('primary key (user_id, kind, item_id)'));
});

test('Supabase schema enforces per-user RLS and authenticated-only access', () => {
  assert.ok(sql.includes('enable row level security'));
  assert.ok(sql.includes('force row level security'));
  assert.ok(sql.includes('(select auth.uid()) = user_id'));
  assert.ok(sql.includes('revoke all on public.sync_items from anon'));
  assert.ok(sql.includes('to authenticated'));
});

test('Supabase Realtime publication is configured idempotently', () => {
  assert.ok(sql.includes('supabase_realtime'));
  assert.ok(sql.includes('alter publication supabase_realtime add table public.sync_items'));
});

test('Supabase browser config contains only the public project URL and publishable key', () => {
  assert.ok(config.includes('https://gdplsxdbtfsscjaufglw.supabase.co'));
  assert.ok(config.includes('sb_publishable_'));
  assert.ok(!/service_role|secretKey|serviceRole/i.test(config));
});

test('Setup guide makes clear that Firebase remains active during preparation', () => {
  assert.ok(guide.includes('does not switch either app'));
  assert.ok(guide.includes('Do not delete or disable Firebase'));
});
