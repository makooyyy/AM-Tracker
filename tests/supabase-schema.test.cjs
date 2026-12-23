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

test('Firebase Auth UID, audience and issuer are enforced consistently by RLS', () => {
  for (const source of [sql, migration]) {
    assert.ok(source.includes("auth.jwt()->>'sub'"));
    assert.ok(source.includes("auth.jwt()->>'iss'"));
    assert.ok(source.includes("auth.jwt()->>'aud'"));
    assert.ok(source.includes("https://securetoken.google.com/am--tracker-41212"));
    assert.ok(source.includes("'am--tracker-41212'"));
  }
  assert.ok(migration.includes('alter column user_id type text'));
  assert.ok(!sql.includes('auth.uid()'));
});

test('Supabase schema enforces RLS before granting narrowly scoped anon/authenticated access', () => {
  for (const source of [sql, migration]) {
    assert.ok(source.includes('to anon, authenticated'));
    assert.ok(source.includes('to anon, authenticated'));
    assert.ok(source.includes('revoke all on public.sync_items from anon'));
    assert.ok(source.includes('grant select, insert, update, delete on public.sync_items to anon, authenticated'));
    assert.ok(source.indexOf('revoke all on public.sync_items from anon') < source.indexOf('grant select, insert, update, delete on public.sync_items to anon, authenticated'));
  }
  assert.ok(sql.includes('enable row level security'));
  assert.ok(sql.includes('force row level security'));
  assert.ok(migration.includes('grant select, insert, update, delete on public.sync_items to anon, authenticated'));
  for (const source of [sql, migration]) {
    assert.match(source, /for update to anon, authenticated\\s+using \\([\\s\\S]*?auth\\.jwt\\(\\)->>'iss'[\\s\\S]*?auth\\.jwt\\(\\)->>'aud'[\\s\\S]*?auth\\.jwt\\(\\)->>'sub'[\\s\\S]*?\\)\\s+with check \\([\\s\\S]*?auth\\.jwt\\(\\)->>'iss'[\\s\\S]*?auth\\.jwt\\(\\)->>'aud'[\\s\\S]*?auth\\.jwt\\(\\)->>'sub'/);
  }
});

test('Supabase Realtime publication and server watermark trigger are configured', () => {
  assert.ok(sql.includes('supabase_realtime'));
  assert.ok(sql.includes('alter publication supabase_realtime add table public.sync_items'));
  for (const source of [sql, migration]) {
    assert.ok(source.includes('create trigger sync_items_set_updated_at'));
    assert.ok(source.includes('as $body$'));
    assert.ok(source.includes('$body$;'));
  }
});

test('Supabase browser config contains only the public project URL and publishable key', () => {
  assert.ok(config.includes('https://gdplsxdbtfsscjaufglw.supabase.co'));
  assert.ok(config.includes('sb_publishable_'));
  assert.ok(config.includes('Object.freeze({'));
  assert.ok(!/sb_secret_[A-Za-z0-9]+/.test(config));
  assert.ok(!/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(config));
});

test('Setup guide documents Firebase JWT integration without exposing privileged keys', () => {
  assert.ok(guide.includes('existing Firebase Authentication account'));
  assert.ok(guide.includes('does not switch either app'));
  assert.ok(guide.includes('Do not disable Firebase'));
  assert.ok(guide.includes('custom claims are not required'));
  assert.ok(guide.includes('issuer'));
});
