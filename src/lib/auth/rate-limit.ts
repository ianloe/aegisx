interface Bucket {
  timestamps: number[];
  windowMs: number;
}

const buckets = new Map<string, Bucket>();
const lockouts = new Map<string, { lockedUntil: number; strikes: number; lastStrikeAt: number }>();
const MAX_BUCKETS = 10_000;

/**
 * Checks if a key is currently in an escalating lockout window.
 */
export function peekEscalatingLock(
  key: string,
  nowMs = Date.now(),
): { locked: boolean; retryAfterSeconds: number; strikes: number } {
  const entry = lockouts.get(key);
  if (!entry) return { locked: false, retryAfterSeconds: 0, strikes: 0 };
  if (entry.lockedUntil > nowMs) {
    return {
      locked: true,
      retryAfterSeconds: Math.max(1, Math.ceil((entry.lockedUntil - nowMs) / 1000)),
      strikes: entry.strikes,
    };
  }
  return { locked: false, retryAfterSeconds: 0, strikes: entry.strikes };
}

/**
 * Applies a short, escalating lockout (default: 60s -> 180s -> 300s) instead of
 * a single long hard lock, returning the Retry-After duration in seconds.
 */
export function triggerEscalatingLock(
  key: string,
  durationsMs: number[] = [60_000, 180_000, 300_000],
  nowMs = Date.now(),
): { retryAfterSeconds: number; strikes: number; newlyTriggered: boolean } {
  const existing = lockouts.get(key);
  if (existing && existing.lockedUntil > nowMs) {
    return {
      retryAfterSeconds: Math.max(1, Math.ceil((existing.lockedUntil - nowMs) / 1000)),
      strikes: existing.strikes,
      newlyTriggered: false,
    };
  }
  // Reset strike count if no strike occurred in the last 30 minutes
  const strikes =
    existing && nowMs - existing.lastStrikeAt < 30 * 60 * 1000 ? existing.strikes + 1 : 1;
  const idx = Math.min(strikes - 1, durationsMs.length - 1);
  const duration = durationsMs[idx] ?? 60_000;
  lockouts.set(key, {
    lockedUntil: nowMs + duration,
    strikes,
    lastStrikeAt: nowMs,
  });
  return {
    retryAfterSeconds: Math.max(1, Math.ceil(duration / 1000)),
    strikes,
    newlyTriggered: true,
  };
}

function pruneExpiredBuckets(nowMs: number): void {
  for (const [k, b] of buckets) {
    const cutoff = nowMs - b.windowMs;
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
 * Atomically reserves an attempt slot before an async check (preventing parallel race bypasses).
 * Call `releaseRateLimit` if the check succeeds and should not count as a failure.
 */
export function reserveRateLimit(
  key: string,
  maxAttempts = 10,
  windowMs = 5 * 60 * 1000,
  nowMs = Date.now(),
): { allowed: boolean; retryAfterSeconds: number; reservationToken: number | null } {
  if (buckets.size > MAX_BUCKETS) {
    pruneExpiredBuckets(nowMs);
  }
  const bucket = buckets.get(key) ?? { timestamps: [], windowMs };
  bucket.windowMs = Math.max(bucket.windowMs, windowMs);
  const cutoff = nowMs - windowMs;
  bucket.timestamps = bucket.timestamps.filter((t) => t > cutoff);

  if (bucket.timestamps.length >= maxAttempts) {
    const oldest = bucket.timestamps[0] ?? nowMs;
    const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    buckets.set(key, bucket);
    return { allowed: false, retryAfterSeconds, reservationToken: null };
  }

  bucket.timestamps.push(nowMs);
  buckets.set(key, bucket);
  return { allowed: true, retryAfterSeconds: 0, reservationToken: nowMs };
}

export function releaseRateLimit(key: string, reservationToken: number | null): void {
  if (reservationToken === null) return;
  const bucket = buckets.get(key);
  if (!bucket) return;
  const idx = bucket.timestamps.indexOf(reservationToken);
  if (idx !== -1) {
    bucket.timestamps.splice(idx, 1);
  }
  if (bucket.timestamps.length === 0) {
    buckets.delete(key);
  }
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
  const res = reserveRateLimit(key, maxAttempts, windowMs, nowMs);
  return { allowed: res.allowed, retryAfterSeconds: res.retryAfterSeconds };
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
