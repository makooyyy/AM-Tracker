# Supabase setup for AM Tracker + AM Reader

The project uses the existing Firebase Authentication account as the identity provider for Supabase. You do not need to create a second Supabase Auth account or change the email/password used by AM-Tracker.

## Database setup

The original UUID-based schema has already been applied to this project. In Supabase SQL Editor, run **[firebase-auth-migration.sql](firebase-auth-migration.sql)** once to convert `user_id` to text and replace the RLS policies. It preserves existing rows. For a brand-new project, use [schema.sql](schema.sql) instead.

## Connect Firebase Auth to Supabase

1. In Supabase Dashboard open **Authentication → Sign In / Providers → Third-Party Auth**.
2. Add **Firebase** and enter the Firebase Project ID used by AM-Tracker.
3. In Firebase Authentication, ensure the ID token includes the `role: "authenticated"` custom claim for the user. This is required for Supabase's `authenticated` database role.
4. Keep signing in through the existing Firebase Auth flow. The apps will pass the current Firebase ID token to the Supabase client as its access token.
5. Verify the JWT subject is the Firebase UID. RLS compares `user_id` with `auth.jwt()->>'sub'`.

Supabase's hosted Firebase integration validates the registered Firebase project. Never put Firebase Admin credentials, a Supabase secret/service_role key, or database password in browser code or Git.

## Adapter implementation status

The repository contains two isolated adapters: `supabase-remote.js` for the existing Tracker sync engine and `reader/supabase-remote.js` for Reader records. Tracker maps internal `t` / `log` kinds to `title` / `activity_log`, preserving JSON, tombstones and epoch. Reader uses only `reader_title` and `reader_notification`, keeping its data separate from Tracker title documents; it supports per-record merge rules, tombstones, paginated reads and Realtime notifications. Both adapters scope requests to the Firebase UID and have unit tests. Neither adapter is loaded by the production apps yet.

The `updated_at` trigger is required because the sync engine uses the database timestamp as its incremental-pull watermark. It is included in both SQL setup paths; the regression suite checks that both SQL functions use valid dollar-quoted bodies.

## Current migration status

This PR only prepares the database and documents the Firebase Auth integration. It does not switch either app, write user data, migrate Firestore records, or enable Realtime listeners. Firebase Auth and Firestore remain the production system until a tested remote adapter and verified migration are released. Do not disable Firebase or delete Firestore.

## Security and recovery

- RLS is enabled and forced; anonymous access is revoked.
- The same Firebase UID isolates the user's rows across Tracker and Reader.
- Realtime is enabled on `sync_items`; clients still need to subscribe and fetch current rows.
- Never expose service credentials in client code.
- Keep a verified backup and rollback path before any data migration.
