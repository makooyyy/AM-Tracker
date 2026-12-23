// Public Supabase project settings for the AM apps.
// The publishable key is intended for browser use. Row Level Security (RLS)
// is the security boundary. Never put a secret/service_role key in this file.
window.AM_SUPABASE_CONFIG = Object.freeze({
  url: "https://gdplsxdbtfsscjaufglw.supabase.co",
  publishableKey: "sb_publishable_8VTj0j3uvjg60HbaWwDPQw_SWuWwzFA",
  // Enabled after the owner-approved backup, auth, read and controlled-write checks.
  // Firebase remains the identity provider and recovery source during rollout.
  enabled: true,
  sdkUrl: "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.121.0/+esm"
});
