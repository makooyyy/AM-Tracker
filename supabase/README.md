# Supabase setup for AM-Tracker

AM-Tracker uses the existing Firebase Authentication account as its identity provider for Supabase. You do not need a second Supabase Auth account or a different email/password.

## Database setup

The Supabase project uses the `sync_items` table. The UUID-to-text migration in [firebase-auth-migration.sql](firebase-auth-migration.sql) was applied to the existing project; do not run it again unless you have checked the current schema and made a fresh backup. For a brand-new Supabase project, use [schema.sql](schema.sql).

## Firebase authentication

1. In Supabase Dashboard open **Authentication → Sign In / Providers → Third-Party Auth**.
2. Add **Firebase** and enter the Firebase Project ID `am--tracker-41212`.
3. Continue signing in through the existing Firebase Authentication flow. `supabase-auth.js` passes the current Firebase ID token through Supabase's `accessToken` option and checks project issuer, audience, UID and expiry before sending it.
4. The integration supports Firebase's default JWT role (`anon`) and `authenticated`; it does not require a Firebase Admin SDK, custom claims or Cloud Functions.
5. RLS policies require the Firebase issuer `https://securetoken.google.com/am--tracker-41212`, audience `am--tracker-41212`, and subject matching the row's Firebase UID. A request with only the public publishable key cannot read or modify user rows.

Never put Firebase Admin credentials, a Supabase secret/service_role key or a database password in browser code or Git. The publishable key is intended for client-side use; RLS is the security boundary.

## Tracker adapter

`supabase-remote.js` adapts the existing Tracker sync engine to the `sync_items` table. It maps Tracker records such as titles, awards, progress, profile and activity log into typed rows, preserves deletion markers, paginates reads and scopes all operations to the signed-in Firebase UID. `sync.js` selects the backend explicitly from `supabase-config.js`; it does not silently fall back to another cloud backend after an error. The Supabase SDK is loaded only when the configured backend is enabled.

## Current configuration and operation

The shared Supabase configuration is enabled for AM-Tracker. After the app loads with the existing signed-in Firebase account, local changes are queued and synchronized with the Supabase project. The profile includes manual synchronization and diagnostic checks. A successful diagnostic test does not replace checking the visible sync status in the app.

The Supabase project and table may contain records created during earlier integration testing. Removing the Reader interface from this repository does not erase cloud data. Do not delete rows, drop the table, or rerun SQL migrations as part of this rollback.

## Security and recovery

- Row Level Security is enabled and forced.
- Every row is isolated by Firebase UID and verified issuer/audience claims.
- Do not disable Firebase Authentication; it remains the sign-in provider.
- Keep a fresh JSON backup of AM-Tracker before any future migration or backend change.
- Do not delete Firestore or change the Supabase feature flag without first verifying the current cloud state and a recovery path.
