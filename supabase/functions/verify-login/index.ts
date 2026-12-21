/// <reference path="../types/bcryptjs.d.ts" />

// The pinned bcrypt package does not ship TypeScript declarations.
import { createClient } from "@supabase/supabase-js";
import bcrypt from "bcryptjs";
import { GENERIC_SERVER_ERROR, jsonResponse } from "../_shared/http.ts";
import {
  applyPinLoginAttempt,
  isPhoneLockedOut,
  LOCKOUT_MINUTES,
} from "../_shared/login-rate-limit.ts";
import { loginEmailForUserId } from "../_shared/login-email.ts";
import {
  isValidE164Phone,
  isValidPin,
  rejectExtraKeys,
  trimText,
} from "../_shared/validation.ts";

const BCRYPT_ROUNDS = 12;

/**
 * Same message for wrong phone, wrong PIN, or missing profile.
 * WHY: Do not tell attackers which phone numbers are registered.
 */
const GENERIC_LOGIN_ERROR = "Invalid phone number or PIN. Please try again.";

const LOCKOUT_ERROR = `Too many failed attempts. Try again in ${LOCKOUT_MINUTES} minutes.`;

// Dummy hash so bcrypt.compare runs even when no profile exists (similar timing).
const DUMMY_PIN_HASH = bcrypt.hashSync("__invalid__", BCRYPT_ROUNDS);

type LoginPayload = {
  phone?: string;
  pin?: string;
};

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return jsonResponse({ error: "Method not allowed" }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!supabaseUrl || !serviceRoleKey) {
    console.error("verify-login: missing Supabase env vars");
    return jsonResponse({ error: GENERIC_SERVER_ERROR }, 500);
  }

  let rawPayload: LoginPayload;
  try {
    rawPayload = await req.json();
  } catch {
    return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 400);
  }

  const extraFieldsError = rejectExtraKeys(rawPayload as Record<string, unknown>, [
    "phone",
    "pin",
  ]);
  if (extraFieldsError) {
    return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 400);
  }

  const phone = trimText(rawPayload.phone);
  const pin = typeof rawPayload.pin === "string" ? rawPayload.pin : "";

  if (!phone || !pin || !isValidE164Phone(phone) || !isValidPin(pin)) {
    return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 400);
  }

  const adminClient = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let userId: string;
  let pinRevision: number;
  try {
    if (await isPhoneLockedOut(adminClient, phone)) {
      return jsonResponse({ error: LOCKOUT_ERROR }, 429);
    }

    const { data: profile, error } = await adminClient
      .from("profiles")
      .select("id, pin_hash, pin_revision")
      .eq("phone", phone)
      .maybeSingle();
    if (error) throw new Error("Could not read PIN profile");

    const hashToCompare = profile?.pin_hash ?? DUMMY_PIN_HASH;
    const pinMatches = bcrypt.compareSync(pin, hashToCompare);
    const outcome = await applyPinLoginAttempt(adminClient, phone, Boolean(profile && pinMatches), profile);
    if (outcome === "locked") {
      return jsonResponse({ error: LOCKOUT_ERROR }, 429);
    }
    if (outcome === "stale" || !profile || !pinMatches) {
      return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 401);
    }
    userId = profile.id;
    pinRevision = profile.pin_revision;
  } catch {
    console.error("verify-login: PIN verification unavailable");
    return jsonResponse({ error: GENERIC_SERVER_ERROR }, 500);
  }

  let tokenHash: string;
  try {
    // Supabase generateLink is email-based. We set a hidden login email at registration.
    const loginEmail = loginEmailForUserId(userId);
    const { data: authUser, error: lookupError } = await adminClient.auth.admin.getUserById(userId);
    if (lookupError) throw new Error("Could not look up Auth user");

    if (!authUser.user?.email) {
      const { error: updateError } = await adminClient.auth.admin.updateUserById(userId, {
        email: loginEmail,
        email_confirm: true,
      });
      if (updateError) throw new Error("Could not set login email");
    }

    const { data: linkData, error: linkError } = await adminClient.auth.admin.generateLink({
      type: "magiclink",
      email: authUser.user?.email ?? loginEmail,
    });
    const generatedTokenHash = linkData?.properties?.hashed_token;
    if (linkError || !generatedTokenHash) throw new Error("Could not generate login link");
    tokenHash = generatedTokenHash;
  } catch {
    console.error("verify-login: Auth link unavailable");
    return jsonResponse({ error: GENERIC_SERVER_ERROR }, 500);
  }

  // Auth link generation is outside the attempt transaction. Recheck before returning the token.
  try {
    const { data, error } = await adminClient.from("profiles")
      .select("pin_revision")
      .eq("id", userId)
      .maybeSingle();
    if (error) throw new Error("Could not recheck PIN revision");
    if (!data || data.pin_revision !== pinRevision) {
      return jsonResponse({ error: GENERIC_LOGIN_ERROR }, 401);
    }
  } catch {
    console.error("verify-login: PIN revision unavailable");
    return jsonResponse({ error: GENERIC_SERVER_ERROR }, 500);
  }

  return jsonResponse({ success: true, token_hash: tokenHash }, 200);
});
