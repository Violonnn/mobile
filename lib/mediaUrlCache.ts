import { supabase } from './supabase';
import { buildMediaCacheKey } from './mediaPolicy';

const SIGNED_URL_LIFETIME_SECONDS = 60 * 60;
const REFRESH_BUFFER_MS = 60 * 1000;
const PUBLIC_SIGNED_URL_LIFETIME_SECONDS = 60;
const PUBLIC_REFRESH_BUFFER_MS = 10 * 1000;
const SIGNING_BATCH_SIZE = 100;
const MAX_CACHED_SIGNED_URLS = 1024;
const CACHE_SWEEP_INTERVAL_MS = 15_000;

type CachedSignedUrl = {
  url: string;
  expiresAt: number;
};

const signedUrlCache = new Map<string, CachedSignedUrl>();
let cacheGeneration = 0;
let nextCacheSweepAt = 0;

export { buildMediaCacheKey } from './mediaPolicy';

function readCachedUrl(cacheKey: string, now: number, refreshBufferMs: number): string | null {
  const cached = signedUrlCache.get(cacheKey);
  if (!cached) return null;
  if (cached.expiresAt - refreshBufferMs <= now) {
    signedUrlCache.delete(cacheKey);
    return null;
  }
  return cached.url;
}

function sweepExpiredUrls(now: number): void {
  if (now < nextCacheSweepAt) return;
  nextCacheSweepAt = now + CACHE_SWEEP_INTERVAL_MS;
  for (const [key, cached] of signedUrlCache) {
    if (cached.expiresAt <= now) signedUrlCache.delete(key);
  }
}

/** Resolve only missing paths and reuse their signed URLs until near expiry. */
export async function resolveSignedMediaUrls(params: {
  bucket: string;
  storagePaths: string[];
  variant: string;
  refresh?: boolean;
}): Promise<{ urls: Map<string, string>; error: string | null }> {
  const uniquePaths = [...new Set(params.storagePaths.filter(Boolean))];
  const urls = new Map<string, string>();
  const missingPaths: string[] = [];
  const now = Date.now();
  sweepExpiredUrls(now);
  const isPublicPhotoVariant = params.variant.startsWith('public-photo');
  const signedUrlLifetimeSeconds = isPublicPhotoVariant
    ? PUBLIC_SIGNED_URL_LIFETIME_SECONDS
    : SIGNED_URL_LIFETIME_SECONDS;
  const refreshBufferMs = isPublicPhotoVariant
    ? PUBLIC_REFRESH_BUFFER_MS
    : REFRESH_BUFFER_MS;

  for (const storagePath of uniquePaths) {
    const cacheKey = buildMediaCacheKey(
      params.bucket,
      storagePath,
      params.variant,
    );
    if (params.refresh) signedUrlCache.delete(cacheKey);
    const cachedUrl = params.refresh ? null : readCachedUrl(cacheKey, now, refreshBufferMs);
    if (cachedUrl) {
      urls.set(storagePath, cachedUrl);
    } else {
      missingPaths.push(storagePath);
    }
  }

  if (missingPaths.length === 0) return { urls, error: null };

  const generation = cacheGeneration;
  let publicSigningFailure = false;
  for (let offset = 0; offset < missingPaths.length; offset += SIGNING_BATCH_SIZE) {
    const batch = missingPaths.slice(offset, offset + SIGNING_BATCH_SIZE);
    const expiresAt = Date.now() + signedUrlLifetimeSeconds * 1000;
    const { data, error } = await supabase.storage.from(params.bucket).createSignedUrls(batch, signedUrlLifetimeSeconds);
    if (generation !== cacheGeneration) {
      return { urls: new Map(), error: 'Media access changed. Refresh to try again.' };
    }
    if (error && !isPublicPhotoVariant) return { urls, error: error.message };

    const signedPaths = new Set<string>();
    const requestedPaths = new Set(batch);
    (data ?? []).forEach((signedRow, index) => {
      const responsePath = (signedRow as { path?: unknown }).path;
      const storagePath = typeof responsePath === 'string' ? responsePath : isPublicPhotoVariant ? null : batch[index];
      const rowError = (signedRow as { error?: unknown }).error;
      if (!storagePath || !requestedPaths.has(storagePath) || signedPaths.has(storagePath) || !signedRow.signedUrl || rowError) {
        if (isPublicPhotoVariant) publicSigningFailure = true;
        return;
      }

      const key = buildMediaCacheKey(params.bucket, storagePath, params.variant);
      signedUrlCache.delete(key);
      signedUrlCache.set(key, { url: signedRow.signedUrl, expiresAt });
      if (signedUrlCache.size > MAX_CACHED_SIGNED_URLS) {
        const oldestKey = signedUrlCache.keys().next().value;
        if (oldestKey !== undefined) signedUrlCache.delete(oldestKey);
      }
      urls.set(storagePath, signedRow.signedUrl);
      signedPaths.add(storagePath);
    });
    if (isPublicPhotoVariant && (error || signedPaths.size !== batch.length)) publicSigningFailure = true;
  }
  return {
    urls,
    error: publicSigningFailure ? 'Some approved photos could not be loaded. Refresh to try again.' : null,
  };
}

/** Signed URLs are temporary credentials and must not survive sign-out. */
export function clearSignedMediaUrlCache(): void {
  cacheGeneration += 1;
  signedUrlCache.clear();
  nextCacheSweepAt = 0;
}
