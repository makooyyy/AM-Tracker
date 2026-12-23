# Supabase setup for AM Tracker + AM Reader

This repository contains the public project URL and publishable key in
`supabase-config.js`. A publishable key is designed to be exposed in a
browser; it does not bypass database security. Never add a database password,
secret key, or `service_role` key to the repository or client code.

## Initial database setup

1. Open the Supabase project dashboard.
2. Open **SQL Editor** and create a new query.
3. Copy and run the contents of [schema.sql](schema.sql).
4. Confirm that `public.sync_items` exists, RLS is enabled, and the table is
   included in the `supabase_realtime` publication.

The schema stores all Tracker and Reader records in one table, partitioned by
authenticated user, record kind, and item ID. Supported kinds include titles,
awards, progress, profile, activity log, Reader titles, Reader notifications,
settings, and sync metadata. This is intentionally a single-account,
multi-device design, not a shared-library or invitation system.

## Important migration status

The current production apps still use Firebase Auth + Firestore for Tracker
cloud sync, while Reader data is local and can bridge to Tracker in one browser.
This setup only prepares the Supabase database; it does not switch either app
or copy any existing data. Do not delete or disable Firebase.

Next steps are to decide the account migration path, add and test a Supabase
remote adapter, migrate existing Tracker records with verification, then
connect Reader and enable Realtime. Existing local and Firebase data must remain
recoverable until the migration is verified.

## Security

- Sign-in is required; anonymous access is not granted.
- RLS restricts every row to `auth.uid() = user_id`.
- Never use the Supabase secret/service_role key in a browser.
- Do not run data migration until the Supabase Auth account exists and the
  migration/rollback procedure is tested.
