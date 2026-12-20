import type { SupabaseFunctionClient } from "./supabase-client.ts";

/** Keep the login message aligned with the duration in apply_pin_login_attempt. */
export const LOCKOUT_MINUTES = 15;

/**
 * Returns true when the phone is locked out.
 * WHY: Slow down brute-force PIN guessing even if the app UI looks fine.
 */
export async function isPhoneLockedOut(
  adminClient: SupabaseFunctionClient,
  phone: string,
): Promise<boolean> {
  const { data, error } = await adminClient
    .from("login_attempts")
    .select("locked_until")
    .eq("phone", phone)
    .maybeSingle();

  if (error) throw new Error("Could not read PIN attempt state");
  if (!data?.locked_until) return false;

  const lockedUntil = Date.parse(data.locked_until);
  if (!Number.isFinite(lockedUntil)) throw new Error("Invalid PIN lock expiry");
  return lockedUntil > Date.now();
}

/** Apply the result only for the verified credential revision on an unlocked phone. */
export async function applyPinLoginAttempt(
  adminClient: SupabaseFunctionClient,
  phone: string,
  pinMatches: boolean,
  profile: { id: string; pin_revision: number } | null,
): Promise<"applied" | "locked" | "stale"> {
  const { data, error } = await adminClient.rpc("apply_pin_login_attempt", {
    p_phone: phone,
    p_pin_matches: pinMatches,
    p_profile_id: profile?.id ?? null,
    p_pin_revision: profile?.pin_revision ?? null,
  });
  if (error || (data !== "applied" && data !== "locked" && data !== "stale")) {
    throw new Error("Could not apply PIN attempt");
  }
  return data;
}
