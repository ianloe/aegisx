interface Bucket {
  timestamps: number[];
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 10_000;

function pruneExpiredBuckets(windowMs: number, nowMs: number): void {
  const cutoff = nowMs - windowMs;
  for (const [k, b] of buckets) {
    const active = b.timestamps.filter((t) => t > cutoff);
    if (active.length === 0) {
      buckets.delete(k);
    } else {
      b.timestamps = active;
    }
  }
}

/**
 * Checks whether a rate-limit key has already reached its cap without recording a new attempt.
 */
export function peekRateLimit(
  key: string,
  maxAttempts = 10,
  windowMs = 5 * 60 * 1000,
  nowMs = Date.now(),
): { allowed: boolean; retryAfterSeconds: number } {
  const bucket = buckets.get(key);
  if (!bucket) return { allowed: true, retryAfterSeconds: 0 };
  const cutoff = nowMs - windowMs;
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);
  if (bucket.timestamps.length >= maxAttempts) {
    const oldest = bucket.timestamps[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    return { allowed: false, retryAfterSeconds };
  }
  return { allowed: true, retryAfterSeconds: 0 };
}

/**
 * In-memory sliding-window rate limiter for auth endpoints.
 */
export function checkRateLimit(
  key: string,
  maxAttempts = 10,
  windowMs = 5 * 60 * 1000,
  nowMs = Date.now(),
): { allowed: boolean; retryAfterSeconds: number } {
  if (buckets.size > MAX_BUCKETS) {
    pruneExpiredBuckets(windowMs, nowMs);
  }
  const bucket = buckets.get(key) ?? { timestamps: [] };
  const cutoff = nowMs - windowMs;
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

  if (bucket.timestamps.length >= maxAttempts) {
    const oldest = bucket.timestamps[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    buckets.set(key, bucket);
    return { allowed: false, retryAfterSeconds };
  }

  bucket.timestamps.push(nowMs);
  buckets.set(key, bucket);
  return { allowed: true, retryAfterSeconds: 0 };
}

export function getClientIp(request: Request): string | null {
  if (process.env.TRUST_PROXY === "true") {
    const xRealIp = request.headers.get("x-real-ip")?.trim();
    if (xRealIp) return xRealIp;
    const xff = request.headers.get("x-forwarded-for");
    if (xff) {
      const parts = xff.split(",").map((s) => s.trim()).filter(Boolean);
      const lastHop = parts[parts.length - 1];
      if (lastHop) return lastHop;
    }
  }
  return null;
}
