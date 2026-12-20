import { Webhook } from "standardwebhooks";
import {
  buildOtpMessage,
  e164ToPhilippineLocal,
  isE164Phone,
  sendIprogSms,
} from "../_shared/iprogsms.ts";

function hookSuccess() {
  return new Response(JSON.stringify({}), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function hookError(message: string, httpCode: number) {
  console.error(`Send SMS hook error [${httpCode}]:`, message);
  return new Response(
    JSON.stringify({ error: { message, http_code: httpCode } }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

function normalizePhone(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\s/g, "");
  if (!trimmed) return null;
  const withPlus = trimmed.startsWith("+") ? trimmed : `+${trimmed}`;
  return isE164Phone(withPlus) ? withPlus : null;
}

function getWebhookHeaders(req: Request): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const key of ["webhook-id", "webhook-timestamp", "webhook-signature"]) {
    const value = req.headers.get(key);
    if (value) headers[key] = value;
  }
  return headers;
}

Deno.serve(async (req) => {
  if (req.method !== "POST") {
    return hookError("Method not allowed", 405);
  }

  const hookSecret = Deno.env.get("SEND_SMS_HOOK_SECRET")?.trim();
  if (!hookSecret) {
    return hookError("SMS hook is not configured", 500);
  }

  const payload = await req.text();
  const headers = getWebhookHeaders(req);
  const base64Secret = hookSecret.replace(/^v1,whsec_/, "");

  try {
    const wh = new Webhook(base64Secret);
    const verified = wh.verify(payload, headers) as {
      user?: { phone?: string };
      sms?: { otp?: string };
    };

    const phone = normalizePhone(verified.user?.phone);
    const otp = verified.sms?.otp?.trim();

    if (!phone || !otp) {
      console.error("Hook payload missing phone or otp");
      return hookError("Missing phone or OTP in hook payload", 400);
    }

    if (!/^\d{6,8}$/.test(otp)) {
      return hookError("Invalid OTP format", 400);
    }

    // Development bypass skips provider delivery.
    const devBypass = Deno.env.get("DEV_OTP_BYPASS")?.trim() === "true";
    if (devBypass) {
      console.log("Send SMS hook: development bypass skipped delivery");
      return hookSuccess();
    }

    // IPROG's send endpoint expects the PH local format (09XXXXXXXXX), not E.164.
    const localPhone = e164ToPhilippineLocal(phone);
    if (!localPhone) {
      return hookError("Invalid phone number format", 400);
    }

    const result = await sendIprogSms({
      phoneNumber: localPhone,
      message: buildOtpMessage(otp),
    });

    if (!result.ok) {
      return hookError("Failed to dispatch SMS via IPROG", 502);
    }

    return hookSuccess();
  } catch {
    return hookError("Failed to process SMS hook", 500);
  }
});
