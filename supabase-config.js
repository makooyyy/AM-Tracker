// Public Supabase project settings for the AM apps.
// The publishable key is intended for browser use. Row Level Security (RLS)
// is the security boundary. Never put a secret/service_role key in this file.
window.AM_SUPABASE_CONFIG = Object.freeze({
  url: "https://gdplsxdbtfsscjaufglw.supabase.co",
  publishableKey: "sb_publishable_8VTj0j3uvjg60HbaWwDPQw_SWuWwzFA",
  // Deliberately OFF until the SQL migration and read-only connection checks
  // have been completed in the Supabase dashboard.
  enabled: false,
  sdkUrl: "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/+esm"
});
