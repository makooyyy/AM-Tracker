const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const sql = fs.readFileSync(path.join(root, 'supabase/schema.sql'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'supabase/firebase-auth-migration.sql'), 'utf8');
const config = fs.readFileSync(path.join(root, 'supabase-config.js'), 'utf8');
const guide = fs.readFileSync(path.join(root, 'supabase/README.md'), 'utf8');

test('Supabase schema stores all Tracker and Reader data categories', () => {
  for (const kind of ['title', 'awards', 'progress', 'profile', 'activity_log',
    'reader_title', 'reader_notification', 'settings', 'sync_meta']) {
    assert.ok(sql.includes("'" + kind + "'"), 'missing kind: ' + kind);
  }
  assert.ok(sql.includes('primary key (user_id, kind, item_id)'));
  assert.match(sql, /user_id text not null/);
});

test('Firebase Auth UID is used consistently for RLS', () => {
  assert.ok(sql.includes("auth.jwt()->>'sub'"));
  assert.ok(migration.includes('alter column user_id type text'));
  assert.ok(migration.includes("auth.jwt()->>'sub'"));
  assert.ok(!sql.includes('auth.uid()'));
});

test('Supabase schema enforces RLS and authenticated-only access', () => {
  assert.ok(sql.includes('enable row level security'));
  assert.ok(sql.includes('force row level security'));
  assert.ok(sql.includes('revoke all on public.sync_items from anon'));
  assert.ok(sql.includes('to authenticated'));
});

test('Supabase Realtime publication is configured idempotently', () => {
  assert.ok(sql.includes('supabase_realtime'));
  assert.ok(sql.includes('alter publication supabase_realtime add table public.sync_items'));
  assert.ok(sql.includes('create trigger sync_items_set_updated_at'));
  assert.ok(migration.includes('create trigger sync_items_set_updated_at'));
  assert.ok(sql.includes('as $body
});

test('Supabase browser config contains only the public project URL and publishable key', () => {
  assert.ok(config.includes('https://gdplsxdbtfsscjaufglw.supabase.co'));
  assert.ok(config.includes('sb_publishable_'));
  assert.ok(config.includes('Object.freeze({'));
  assert.ok(!/sb_secret_[A-Za-z0-9]+/.test(config));
  assert.ok(!/eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+/.test(config));
});

test('Setup guide keeps Firebase as identity provider and data source during preparation', () => {
  assert.ok(guide.includes('existing Firebase Authentication account'));
  assert.ok(guide.includes('does not switch either app'));
  assert.ok(guide.includes('Do not disable Firebase'));
});
));
  assert.ok(sql.includes('$body$;'));
  assert.ok(migration.includes('as $body
});

test('Supabase browser config contains only the public project URL and publishable key', () => {
  assert.ok(config.includes('https://gdplsxdbtfsscjaufglw.supabase.co'));
  assert.ok(config.includes('sb_publishable_'));
  assert.ok(config.includes('Object.freeze({'));
  assert.ok(!/sb_secret_[A-Za-z0-9]+/.test(config));
  assert.ok(!/eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+/.test(config));
});

test('Setup guide keeps Firebase as identity provider and data source during preparation', () => {
  assert.ok(guide.includes('existing Firebase Authentication account'));
  assert.ok(guide.includes('does not switch either app'));
  assert.ok(guide.includes('Do not disable Firebase'));
});
));
  assert.ok(migration.includes('$body$;'));
});

test('Supabase browser config contains only the public project URL and publishable key', () => {
  assert.ok(config.includes('https://gdplsxdbtfsscjaufglw.supabase.co'));
  assert.ok(config.includes('sb_publishable_'));
  assert.ok(config.includes('Object.freeze({'));
  assert.ok(!/sb_secret_[A-Za-z0-9]+/.test(config));
  assert.ok(!/eyJ[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+/.test(config));
});

test('Setup guide keeps Firebase as identity provider and data source during preparation', () => {
  assert.ok(guide.includes('existing Firebase Authentication account'));
  assert.ok(guide.includes('does not switch either app'));
  assert.ok(guide.includes('Do not disable Firebase'));
});
