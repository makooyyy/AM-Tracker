const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const sql = fs.readFileSync(path.join(root, 'supabase/schema.sql'), 'utf8');
const migration = fs.readFileSync(path.join(root, 'supabase/firebase-auth-migration.sql'), 'utf8');
const config = fs.readFileSync(path.join(root, 'supabase-config.js'), 'utf8');
const guide = fs.readFileSync(path.join(root, 'supabase/README.md'), 'utf8');
const trackerHtml = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const trackerSync = fs.readFileSync(path.join(root, 'sync.js'), 'utf8');
const readerHtml = fs.readFileSync(path.join(root, 'reader/index.html'), 'utf8');
const readerApp = fs.readFileSync(path.join(root, 'reader/app.js'), 'utf8');
const readerSync = fs.readFileSync(path.join(root, 'reader/supabase-sync.js'), 'utf8');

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
  assert.ok(sql.includes('enable row level security'));
  assert.ok(sql.includes('force row level security'));
  for (const source of [sql, migration]) {
    assert.ok(source.includes('to anon, authenticated'));
    assert.ok(source.includes('revoke all on public.sync_items from anon'));
    assert.ok(source.includes('grant select, insert, update, delete on public.sync_items to anon, authenticated'));
    assert.ok(source.indexOf('revoke all on public.sync_items from anon') <
      source.indexOf('grant select, insert, update, delete on public.sync_items to anon, authenticated'));
    const updatePolicy = source.match(/create policy "Users can update their own sync items"[\s\S]*?;\n/);
    assert.ok(updatePolicy, 'missing update policy');
    assert.equal((updatePolicy[0].match(/auth\.jwt\(\)->>'iss'/g) || []).length, 2);
    assert.equal((updatePolicy[0].match(/auth\.jwt\(\)->>'aud'/g) || []).length, 2);
    assert.equal((updatePolicy[0].match(/auth\.jwt\(\)->>'sub'/g) || []).length, 2);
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
  assert.match(config, /enabled:\s*true/);
  assert.ok(config.includes('@supabase/supabase-js@2.121.0'));
  assert.ok(!/sb_secret_[A-Za-z0-9]+/.test(config));
  assert.ok(!/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(config));
});

test('Setup guide documents Firebase JWT integration without exposing privileged keys', () => {
  assert.ok(guide.includes('existing Firebase Authentication account'));
  assert.ok(guide.includes('shared switch in `supabase-config.js` is now enabled'));
  assert.ok(guide.includes('Do not disable Firebase'));
  assert.ok(guide.includes('custom claims'));
  assert.ok(guide.includes('Cloud Functions'));
  assert.ok(guide.includes('anon'));
  assert.ok(guide.includes('issuer'));
});

test('Both apps load the shared Supabase modules behind the enabled shared switch', () => {
  assert.ok(trackerHtml.indexOf('supabase-config.js') < trackerHtml.indexOf('sync.js'));
  assert.ok(trackerHtml.includes('supabase-auth.js'));
  assert.ok(trackerHtml.includes('supabase-remote.js'));
  assert.ok(trackerSync.includes('function supabaseEnabled()'));
  assert.ok(trackerSync.includes('return import(config.sdkUrl'));
  assert.ok(trackerSync.includes('The selected backend is explicit; never silently fall back.'));
  assert.ok(readerHtml.includes('./supabase-sync.js'));
  assert.ok(readerApp.includes('startReaderCloudSync();'));
  assert.ok(readerSync.includes('config.enabled !== true'));
  assert.ok(readerSync.includes('canSwitchAccount'));
});
