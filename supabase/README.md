# Supabase setup for AM Tracker + AM Reader

The project uses the existing Firebase Authentication account as the identity provider for Supabase. You do not need to create a second Supabase Auth account or change the email/password used by AM-Tracker.

## Database setup

The original UUID-based schema has already been applied to this project. In Supabase SQL Editor, run **[firebase-auth-migration.sql](firebase-auth-migration.sql)** once to convert `user_id` to text and replace the RLS policies. It preserves existing rows. For a brand-new project, use [schema.sql](schema.sql) instead.

## Connect Firebase Auth to Supabase

1. In Supabase Dashboard open **Authentication → Sign In / Providers → Third-Party Auth**.
2. Add **Firebase** and enter the Firebase Project ID `am--tracker-41212`.
3. Keep signing in through the existing Firebase Auth flow. The shared `supabase-auth.js` helper passes the current Firebase ID token through Supabase's `accessToken` option and checks the token's project issuer, audience, UID and expiry before sending it.
4. This implementation deliberately supports Firebase's default JWT role (`anon`) as well as `authenticated`. It does **not** require a Firebase Admin SDK, custom claims, Cloud Functions or a billing-plan change.
5. The `anon` database role is not granted open table access: every SELECT/INSERT/UPDATE/DELETE policy requires all three claims to match this project: issuer `https://securetoken.google.com/am--tracker-41212`, audience `am--tracker-41212`, and subject equal to the row's Firebase UID. A request with only the public publishable key has no matching claims and sees/writes no rows.

Supabase's hosted Firebase integration validates the registered Firebase project and JWT signature. The client-side checks are only an additional fail-fast guard, not a replacement for server verification or RLS. Never put Firebase Admin credentials, a Supabase secret/service_role key, or database password in browser code or Git.

## Adapter implementation status

The repository contains two adapters: `supabase-remote.js` for the existing Tracker sync engine and `reader/supabase-remote.js` for Reader records. Both are now wired behind the shared `AM_SUPABASE_CONFIG.enabled` switch. Tracker maps internal `t` / `log` kinds to `title` / `activity_log`, preserving JSON, tombstones and epoch. Reader uses only `reader_title` and `reader_notification`, keeping its data separate from Tracker title documents; it supports per-record merge rules, tombstones, paginated reads and Realtime notifications. Both adapters scope requests to the Firebase UID and have unit tests. The new `supabase-auth.js` helper validates the Firebase token's project/subject/expiry and supplies it to Supabase through `accessToken`. Tracker selects the Supabase adapter only when `enabled: true`; otherwise it keeps the Firebase adapter. Reader's `reader/supabase-sync.js` uses the same Firebase account and stores only Reader titles and notifications. It tracks local deletions as tombstones, merges by record timestamp, and avoids repeated Realtime upserts. The Supabase JavaScript SDK is loaded lazily only when the switch is enabled.

The `updated_at` trigger is required because the sync engine uses the database timestamp as its incremental-pull watermark. It is included in both SQL setup paths; the regression suite checks that both SQL functions use valid dollar-quoted bodies.

## Read-only connection check

Both apps expose a manual check in their account/sync screens. SDKs load only after the user presses the button. The check validates the current Firebase token's project, UID and expiry, then performs one SELECT against `sync_items` filtered to that UID. It does not subscribe to Realtime, change the feature flag, or insert/update/delete rows.

A successful empty result confirms the API/schema query was accepted, but cannot independently prove that RLS exposes rows when the table is empty. A visible row confirms row visibility for that UID.

## Controlled write/read/delete check

After the read-only check, either app offers an explicit, confirmation-gated test. It inserts one uniquely named temporary `sync_meta` row for the signed-in Firebase UID, reads it back, deletes it, and verifies that it is gone. It never uses existing title, profile, progress, or notification records. The test is manual and does not enable background sync. If cleanup cannot be verified, stop and inspect the indicated temporary row before proceeding.

## Current migration status

On 2026-12-23, the signed-in account passed the read-only `sync_items` check in both Tracker and Reader. Tracker also passed the controlled temporary `sync_meta` insert/read/delete check, including verified cleanup. The table returned no rows for this UID after cleanup, so real Tracker and Reader data has not been migrated to Supabase.

The app integration remains disabled by default in `supabase-config.js` (`enabled: false`). Tracker continues using Firebase/Firestore and Reader remains local-first; Supabase is not yet the active sync backend. Fresh local exports were created before migration. The remaining step is the controlled first migration of the existing libraries, followed by a read-back comparison and cross-app verification. Do not enable the Supabase backend until that migration is explicitly authorized and verified. Do not disable Firebase or delete Firestore.

## Security and recovery

- RLS is enabled and forced. The Postgres `anon` role receives table privileges only behind policies that require a valid Firebase-project issuer, audience and matching UID; unauthenticated publishable-key requests do not satisfy those policies.
- The same Firebase UID isolates the user's rows across Tracker and Reader.
- Realtime is enabled on `sync_items`; clients still need to subscribe and fetch current rows.
- Never expose service credentials in client code.
- Keep a verified backup and rollback path before any data migration.
