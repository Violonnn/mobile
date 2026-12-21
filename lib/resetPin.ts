import { supabase } from './supabase';
import { readEdgeFunctionErrorMessage } from './edgeFunctionErrors';
import { requestRegistrationOtp, type OtpRequestResult } from './registration';
import {
  completeDemoPinReset,
  endDemoResetSession,
  isDemoAuthEnabled,
  verifyDemoOtp,
} from './demoAuth';

export type ResetPinInput = {
  phone: string;
  pin: string;
  recoveryToken: string | null;
};

/**
 * Forgot-PIN OTP request. Reuses the shared OTP Edge Function with
 * purpose='password_reset'. The server always returns the same success shape,
 * so the caller can NEVER tell whether the phone is actually registered.
 */
export async function requestPasswordResetOtp(phone: string): Promise<OtpRequestResult> {
  return requestRegistrationOtp(phone, 'password_reset');
}

export async function verifyPasswordResetOtp(
  phone: string,
  token: string,
): Promise<{ error: string | null; recoveryToken: string | null }> {
  if (isDemoAuthEnabled()) return { ...await verifyDemoOtp(token), recoveryToken: null };
  const { data, error, response } = await supabase.functions.invoke('request-registration-otp', {
    body: { phone, purpose: 'password_reset', resetCode: token },
  });
  if (error) {
    return { recoveryToken: null, error: await readEdgeFunctionErrorMessage(error, response,
      'Invalid or expired OTP. Please request a new code.') };
  }
  if (typeof data?.recoveryToken !== 'string' || !data.recoveryToken) {
    return { recoveryToken: null, error: 'Could not verify your phone. Please request a new code.' };
  }
  return { recoveryToken: data.recoveryToken, error: null };
}

/** Send the in-memory recovery bearer to the reset endpoint. */
export async function submitNewPin(input: ResetPinInput): Promise<{ error: string | null }> {
  if (isDemoAuthEnabled()) return completeDemoPinReset();

  if (!input.recoveryToken) {
    return { error: 'Your session expired. Please verify your phone again.' };
  }

  const { data, error, response } = await supabase.functions.invoke('reset-pin', {
    headers: {
      Authorization: `Bearer ${input.recoveryToken}`,
    },
    body: {
      phone: input.phone,
      pin: input.pin,
    },
  });

  if (error) {
    const message = await readEdgeFunctionErrorMessage(
      error,
      response,
      'Could not reset your PIN. Please try again.',
    );
    return { error: message };
  }

  if (data?.error) {
    return { error: String(data.error) };
  }

  return { error: null };
}

/** Clear the app's local session after the server revokes the account sessions. */
export async function endResetSession(): Promise<void> {
  if (isDemoAuthEnabled()) return endDemoResetSession();
  await supabase.auth.signOut({ scope: 'local' });
}
