# DisasterLink Mobile — Security Checklist

This guide describes the controls in the checked-in app and migration chain. Verify the target project and applied migrations before relying on these controls in a deployed environment.

---

## What was fixed

| Gap | Fix |
|-----|-----|
| **RLS bypass** | Removed client INSERT/UPDATE on `profiles`. Only edge functions (service role) can write `pin_hash`. |
| **pin_hash leak** | Column-level grants + `profiles_public` view hide `pin_hash` from the mobile app. |
| **No login** | `/(auth)/login` screen + `verify-login` edge function with server-side bcrypt. |
| **Weak registration** | `complete-registration` trims input, validates max lengths, rejects extra JSON fields, returns generic errors. |
| **OTP abuse** | Documented Supabase Dashboard rate limits (client cooldown is UX only). |
| **PIN brute force** | `login_attempts` table locks a phone after 5 wrong PINs for 15 minutes. |
| **Advisor: mutable search_path** | `handle_profiles_updated_at` recreated with `set search_path = ''` (`20250616000000_fix_advisor_warnings.sql`). |
| **Advisor: public EXECUTE on `rls_auto_enable()`** | Same migration revokes EXECUTE from `public`, `anon`, `authenticated`. |

---

## Supabase Dashboard settings (required)

### 1. Phone OTP rate limits

Go to **Authentication → Rate Limits** (or **Auth → Settings** depending on dashboard version):

- Set a **max OTP sends per hour** per phone (e.g. 5–10).
- Enable **CAPTCHA** for OTP if available on your plan.
- The app's `OTP_MAX_SENDS_PER_SESSION` in `useRegistrationFlow.ts` is **not** a security control — it only improves UX.

### 2. Send SMS hook

Go to **Authentication → Hooks → Send SMS**:

- Point the hook URL to your deployed `iprogsms-hook` function (delivers OTP SMS via IPROG SMS).
- Copy the hook secret and set it as `SEND_SMS_HOOK_SECRET` via `supabase secrets set`.

### 3. Edge function secrets

```bash
supabase secrets set SEND_SMS_HOOK_SECRET="v1,whsec_..."
supabase secrets set IPROG_SMS_API_TOKEN="your-api-token"
# Note: the IPROG sender name is configured on the IPROG account, not via a secret.
# A custom approved sender name is required to reach Smart/TNT numbers
# (see https://www.iprogsms.com/sender-names).
```

`complete-registration` and `verify-login` use built-in env vars (`SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`).

### 4. Account paths and provider settings

Residents sign in with a phone number and PIN. Officials and administrators use
email and password, so the project's password protection settings apply to those
accounts when available. Confirm the target project's settings before rollout.
Resident PIN checks and rate limiting run in the Edge Functions and database.

Keep the Send SMS hook secret, IPROG API token, and service-role credentials in
the authorized server environment. The Expo client uses only its public backend
URL and key.

### 5. Verify the candidate environment

Use an authorized disposable Supabase stack to apply migrations and exercise Auth,
Storage and functions with synthetic fixtures. Before an approved deployment,
check migration order, function compatibility, the SMS hook, and the device
results. The CI workflows run checks on disposable services.

## Authentication and recovery

| User | Sign-in and recovery |
| --- | --- |
| Resident | Registration verifies phone OTP before profile completion and server-side PIN hashing. The `verify-login` function checks the PIN and rate limit before issuing an Auth link for a synthetic internal email address. The app exchanges that link proof for a session. |
| Resident using Forgot PIN | The recovery flow verifies fresh phone OTP, issues a short-lived one-use grant bound to the account and Auth session, and sends the new PIN to `reset-pin`. Completing recovery ends existing sessions. A recovery session has limited access until it completes. |
| BDRRMO, MDRRMO and Mayor | Sign in with email and password. The official portal checks current active access and assigned role or barangay. Official enrollment starts with an administrator-issued invite, verifies the invited phone, and completes through a server-tracked registration attempt. Activation and invite consumption share a database transaction. |
| Admin | Sign in with email and password. The admin portal verifies admin access on the server. Use the [invite recovery guide](docs/admin-invite-recovery.md) for partial official registrations and verify the recorded attempt before reconciliation. |

Resident clients never receive PIN hashes. Lockout and validation errors use
generic messages at the authentication boundary. Synthetic UI demo authentication
is limited to development builds with an explicit flag.

## Manual test steps

Use synthetic accounts on an authorized test backend.

### 1. Register end-to-end

1. Open app → **Get Started** → enter phone → OTP → profile → PIN.
2. Confirm success alert and row in Supabase **Table Editor → profiles**.

### 2. pin_hash is hidden from clients

In Supabase SQL editor (as authenticated user simulation) or from the app:

```javascript
// Should work — no pin_hash column
const { data } = await supabase.from('profiles_public').select('*').single();

// Should fail or omit pin_hash
const { error } = await supabase.from('profiles').select('pin_hash').single();
```

### 3. Direct client insert fails

```javascript
const { error } = await supabase.from('profiles').insert({
  id: user.id,
  phone: '+639...',
  pin_hash: 'hacked',
  // ...other fields
});
// Expect RLS / permission error
```

### 4. Login with correct PIN

1. Sign out (or fresh install).
2. **Login** → same phone + PIN → success → session in Auth.

### 5. Wrong PIN + rate limit

1. Enter wrong PIN 5 times → generic error each time.
2. 6th attempt → "Too many failed attempts. Try again in 15 minutes."
3. Correct PIN after lockout → still blocked until lockout expires.

---

## Security Advisor status

| Advisor item | Status |
|--------------|--------|
| Function Search Path Mutable (`handle_profiles_updated_at`) | Fixed in `20250616000000_fix_advisor_warnings.sql` |
| Public / signed-in EXECUTE on `rls_auto_enable()` | Revoked in same migration |
| Leaked Password Protection Disabled | Expected on Free plan (see Dashboard settings §4) |
| RLS Enabled No Policy on `login_attempts` | Intentional — service-role only, clients fully blocked |
| RLS Enabled No Policy on `registration_otp_sends` | Intentional — service-role only, clients fully blocked |

---

## Report, location and evidence access

| Actor | Access |
| --- | --- |
| Active Resident | Own source reports and permitted own evidence and activity. Another resident can see screened public posts through the public projection. |
| Active BDRRMO officer | Reports in their barangay and reports accessible through eligible lead or support assignments. Workflow functions enforce current assignment and authority. |
| Active MDRRMO officer | Municipal operational scope with workflow decisions gated by current incident responsibilities. |
| Active Mayor | Dedicated oversight summaries, permitted timeline and screened previews. Raw report rows, private originals, contact and internal notes are excluded. Mayor actions cannot change report review or incident disposition. |
| Active Admin | Administrative access for provisioning and account recovery. Applicable database policies grant administrative reads where defined. |
| Signed-out, revoked or suspended session | Protected source and signing paths require active authorization. Recheck the role and session on access changes. |

Public posts use screened content, approved derivatives and explicit location
sharing. Private evidence stays in restricted Storage. Signed URLs are temporary
capabilities. Withdrawal and sign-out invalidate access to fresh URLs and clear
affected client results. Verify the lifetime of an issued URL separately. The app
maintains offline media and queue records by resident. Receipt durability precedes
queued media deletion.

The checks in [report access privacy](supabase/tests/report_access_privacy.sql),
[active profile authorization](supabase/tests/active_profile_authorization.sql),
and [official workflow](supabase/tests/official_workflow_cutover.sql) exercise
allow and deny cases. Use the [device checklist](docs/physical-device-verification.md)
for shared-device recovery, supported-device results and issued-URL verification.
These checks apply to the specific candidate and environment tested.

## Follow-ups (not yet implemented)

- **Weak PIN blocklist.** `isValidPin` (`supabase/functions/_shared/validation.ts`)
  only enforces `^\d{6}$`. It does not reject obviously weak PINs (`000000`,
  `123456`, repeated digits, birth-year patterns). Adding a shared reject list
  used by `complete-registration` and `reset-pin` (with matching client UX) is
  the real analog to leaked-password protection for this PIN-based architecture.
  It complements — does not replace — server bcrypt and the `login_attempts`
  lockout.

---

## File map

| File | Purpose |
|------|---------|
| `supabase/migrations/20250614000000_security_profiles_rls.sql` | RLS lockdown, view, login_attempts |
| `supabase/migrations/20250616000000_fix_advisor_warnings.sql` | Advisor fixes: search_path + revoke rls_auto_enable |
| `supabase/functions/complete-registration/` | Registration profile + bcrypt PIN |
| `supabase/functions/verify-login/` | PIN login + session token |
| `lib/login.ts` | Client login API (no PIN comparison) |
| `lib/profile.ts` | Read `profiles_public` only |
| `app/(auth)/login.tsx` | Login UI |
