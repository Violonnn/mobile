import type { Href } from 'expo-router';
import { supabase } from './supabase';
import { fetchActiveOfficialAccess } from './officialRegistration';
import { isAuthorizationFailure } from './adminInvitePolicy';

/** Destinations after a valid session is resolved by role/status. */
export type PortalDestination = Href;
export type PortalAccessResult =
  | { status: 'allowed'; destination: PortalDestination }
  | { status: 'denied' | 'unavailable' };

/**
 * Resolve where an authenticated user belongs.
 * Active officials land on the official incident-operations workspace (/official).
 * Admins land on /admin. Residents land on the resident home shell.
 */
export async function checkPortalDestination(
  expectedOwnerId?: string,
  signal?: AbortSignal,
): Promise<PortalAccessResult> {
  try {
    const { data, error } = await supabase.auth.getSession();
    if (error) return { status: isAuthorizationFailure(error.code, error.status) ? 'denied' : 'unavailable' };
    const ownerId = data.session?.user.id;
    if (!ownerId || (expectedOwnerId && expectedOwnerId !== ownerId) || signal?.aborted) return { status: 'denied' };

    const adminQuery = supabase.rpc('am_i_admin');
    const { data: isAdmin, error: adminError, status: adminStatus } = await (signal ? adminQuery.abortSignal(signal) : adminQuery);
    if (signal?.aborted) return { status: 'unavailable' };
    if (adminError) return { status: isAuthorizationFailure(adminError.code, adminStatus) ? 'denied' : 'unavailable' };
    if (isAdmin) return { status: 'allowed', destination: '/admin' };

    const { scope, error: officialError, denied } = await fetchActiveOfficialAccess(signal);
    if (signal?.aborted) return { status: 'unavailable' };
    if (officialError) return { status: denied ? 'denied' : 'unavailable' };
    if (scope) return { status: 'allowed', destination: '/official' };

    const profileQuery = supabase.from('app_profiles_public').select('status, role').eq('id', ownerId);
    const { data: profile, error: profileError, status } = await (signal ? profileQuery.abortSignal(signal) : profileQuery).maybeSingle();
    if (profileError) return { status: isAuthorizationFailure(profileError.code, status) ? 'denied' : 'unavailable' };
    if (profile && (profile.status !== 'active' || profile.role !== 'resident')) return { status: 'denied' };

    // A missing shared profile still maps to resident, as in current_app_role().
    return { status: 'allowed', destination: '/(main)/home' };
  } catch {
    return { status: 'unavailable' };
  }
}

export async function resolveSessionDestination(): Promise<PortalDestination | null> {
  const result = await checkPortalDestination();
  return result.status === 'allowed' ? result.destination : null;
}

export type ActiveAdminAccessResult =
  | { status: 'allowed'; userId: string }
  | { status: 'denied' }
  | { status: 'error'; message: string };

function readPostgresErrorDetails(error: unknown): {
  code: string | null;
} {
  if (!error || typeof error !== 'object') return { code: null };
  const record = error as { code?: unknown };
  return {
    code: typeof record.code === 'string' ? record.code : null,
  };
}

/** Keep network failures retryable while treating explicit access denials as denied. */
export async function checkActiveAdminAccess(): Promise<ActiveAdminAccessResult> {
  try {
    const { data: sessionData, error: sessionError } = await supabase.auth.getSession();
    if (sessionError) {
      const details = readPostgresErrorDetails(sessionError);
      if (isAuthorizationFailure(details.code, null)) {
        return { status: 'denied' };
      }
      return {
        status: 'error',
        message: 'Could not check administrator access. Check your connection and retry.',
      };
    }

    let session = sessionData.session;
    if (!session) return { status: 'denied' };

    const expiresAt = session.expires_at ?? 0;
    if (expiresAt * 1000 - Date.now() < 60_000) {
      const { data: refreshedData, error: refreshError } =
        await supabase.auth.refreshSession();
      if (!refreshError && refreshedData.session) session = refreshedData.session;
    }

    const { data: isAdmin, error: adminError, status: adminStatus } =
      await supabase.rpc('am_i_admin');
    if (adminError) {
      const details = readPostgresErrorDetails(adminError);
      if (isAuthorizationFailure(details.code, adminStatus)) {
        return { status: 'denied' };
      }
      return {
        status: 'error',
        message: 'Could not check administrator access. Check your connection and retry.',
      };
    }

    if (!isAdmin) return { status: 'denied' };
    return { status: 'allowed', userId: session.user.id };
  } catch {
    return {
      status: 'error',
      message: 'Could not check administrator access. Check your connection and retry.',
    };
  }
}

/** True when the current session is an active administrator. */
export async function requireActiveAdmin(): Promise<boolean> {
  const result = await checkActiveAdminAccess();
  return result.status === 'allowed';
}
