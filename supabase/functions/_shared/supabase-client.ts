import type { SupabaseClient } from "@supabase/supabase-js";

// Shared helpers use the same default client type as the Edge Functions' createClient calls.
export type SupabaseFunctionClient = SupabaseClient;
