import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mockAuthenticateCredentials, mockUserFindUnique, mockAuditCreate, mockChallengeCreate, mockChallengeDeleteMany } =
  vi.hoisted(() => ({
    mockAuthenticateCredentials: vi.fn(),
    mockUserFindUnique: vi.fn(),
    mockAuditCreate: vi.fn(),
    mockChallengeCreate: vi.fn(),
    mockChallengeDeleteMany: vi.fn(),
  }));

vi.mock("../auth/provider", () => ({
  authProvider: {
    authenticateCredentials: mockAuthenticateCredentials,
  },
}));

vi.mock("../auth/session", () => ({
  setSessionCookie: vi.fn(async () => {}),
}));

vi.mock("../prisma", () => ({
  prisma: {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        $executeRaw: vi.fn(async () => 1),
        auditLogEntry: { findFirst: vi.fn(async () => null), create: mockAuditCreate },
      }),
    ),
    user: { findUnique: mockUserFindUnique },
    authChallenge: {
      create: mockChallengeCreate,
      deleteMany: mockChallengeDeleteMany,
    },
  },
}));

import { POST as postLogin } from "../../app/api/auth/login/route";
import { POST as postPasskeyOptions } from "../../app/api/auth/passkey/options/route";
import { checkRateLimit, reserveRateLimit } from "../auth/rate-limit";

describe("Task 1: Login & Passkey Rate Limits", () => {
  const prevTrustProxy = process.env.TRUST_PROXY;

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.TRUST_PROXY = "true";
    mockUserFindUnique.mockResolvedValue({ mfaEnabled: false, mfaSecret: null, lastTotpStep: null });
    mockAuditCreate.mockResolvedValue({ id: "aud-1" });
    mockChallengeCreate.mockResolvedValue({ id: "ch-1" });
    mockChallengeDeleteMany.mockResolvedValue({ count: 0 });
  });

  afterEach(() => {
    if (prevTrustProxy === undefined) delete process.env.TRUST_PROXY;
    else process.env.TRUST_PROXY = prevTrustProxy;
  });

  it("blocks correct password once per-(email, ip) failure limit is exceeded, without locking other IPs", async () => {
    const email = `alice-${Date.now()}@example.org`;
    mockAuthenticateCredentials.mockResolvedValue(null);

    for (let i = 0; i < 10; i++) {
      const res = await postLogin(
        new Request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "x-real-ip": "10.10.1.1" },
          body: JSON.stringify({ email, password: "wrong" }),
        }),
      );
      expect(res.status).toBe(401);
    }

    // 11th attempt from same IP with the CORRECT password must still be refused with 429
    mockAuthenticateCredentials.mockResolvedValue({
      id: "u-alice",
      email,
      name: "Alice",
      role: "ASSET_OWNER",
      businessUnitId: "bu-1",
    });
    const blocked = await postLogin(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "x-real-ip": "10.10.1.1" },
        body: JSON.stringify({ email, password: "correct-password" }),
      }),
    );
    expect(blocked.status).toBe(429);

    // Same account from a DIFFERENT IP must still succeed
    const otherIp = await postLogin(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "x-real-ip": "10.10.2.2" },
        body: JSON.stringify({ email, password: "correct-password" }),
      }),
    );
    expect(otherIp.status).toBe(200);
  }, 15000);

  it("blocks one IP trying many accounts and floods of passkey options under TRUST_PROXY=true", async () => {
    mockAuthenticateCredentials.mockResolvedValue(null);
    const attackerIp = `10.20.${Math.floor(Math.random() * 200)}.1`;

    for (let i = 0; i < 10; i++) {
      const res = await postLogin(
        new Request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "x-real-ip": attackerIp },
          body: JSON.stringify({ email: `victim-${i}-${Date.now()}@example.org`, password: "wrong" }),
        }),
      );
      expect(res.status).toBe(401);
    }

    const res11 = await postLogin(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "x-real-ip": attackerIp },
        body: JSON.stringify({ email: `victim-11-${Date.now()}@example.org`, password: "wrong" }),
      }),
    );
    expect(res11.status).toBe(429);

    const passkeyIp = `10.30.${Math.floor(Math.random() * 200)}.1`;
    for (let i = 0; i < 30; i++) {
      const r = await postPasskeyOptions(
        new Request("https://aegis.example.org/api/auth/passkey/options", {
          method: "POST",
          headers: { host: "aegis.example.org", "x-real-ip": passkeyIp },
          body: JSON.stringify({}),
        }),
      );
      expect(r.status).toBe(200);
    }
    const r31 = await postPasskeyOptions(
      new Request("https://aegis.example.org/api/auth/passkey/options", {
        method: "POST",
        headers: { host: "aegis.example.org", "x-real-ip": passkeyIp },
        body: JSON.stringify({}),
      }),
    );
    expect(r31.status).toBe(429);
  }, 15000);

  it("enforces atomic reservation under parallel requests and preserves long-window buckets on prune", async () => {
    const email = `parallel-${Date.now()}@example.org`;
    const resolvers: Array<() => void> = [];
    mockAuthenticateCredentials.mockImplementation(
      () =>
        new Promise<null>((res) => {
          resolvers.push(() => res(null));
        }),
    );

    const pending: Promise<Response>[] = [];
    for (let i = 0; i < 28; i++) {
      pending.push(
        postLogin(
          new Request("http://localhost/api/auth/login", {
            method: "POST",
            headers: { "x-real-ip": `10.40.0.${i + 1}` },
            body: JSON.stringify({ email, password: "wrong" }),
          }),
        ),
      );
    }
    // Let all 28 enter authenticateCredentials / reserveRateLimit
    await new Promise((r) => setTimeout(r, 50));
    // 25 should have entered authenticateCredentials; 3 should already have been rejected before verify
    expect(mockAuthenticateCredentials).toHaveBeenCalledTimes(25);
    resolvers.forEach((r) => r());
    const responses = await Promise.all(pending);
    expect(responses.filter((r) => r.status === 429).length).toBe(3);

    // Long-window bucket preservation when short-window bucket triggers prune
    const now = 1_700_000_000_000;
    const longKey = `long-${now}`;
    expect(reserveRateLimit(longKey, 1, 15 * 60 * 1000, now - 10 * 60 * 1000).allowed).toBe(true);
    expect(checkRateLimit(`short-${now}`, 1, 1000, now).allowed).toBe(true);
    // Long bucket (10m old in 15m window) must still be active and block
    expect(reserveRateLimit(longKey, 1, 15 * 60 * 1000, now).allowed).toBe(false);
  }, 15000);

  it("allows 20 successful sign-ins from one NAT IP and enforces 150-parallel cap with escalating lock and audit", async () => {
    const natIp = `198.51.100.${Math.floor(Math.random() * 200) + 1}`;
    for (let i = 0; i < 20; i++) {
      mockAuthenticateCredentials.mockResolvedValueOnce({
        id: `u-nat-${i}`,
        email: `nat-${i}@example.org`,
        name: `NAT User ${i}`,
        role: "ASSET_OWNER",
        businessUnitId: "bu-1",
      });
      const okRes = await postLogin(
        new Request("http://localhost/api/auth/login", {
          method: "POST",
          headers: { "x-real-ip": natIp },
          body: JSON.stringify({ email: `nat-${i}@example.org`, password: "valid" }),
        }),
      );
      expect(okRes.status).toBe(200);
    }

    // 150 parallel attempts against one account from distinct IPs must verify at most 25 passwords
    mockAuthenticateCredentials.mockClear();
    mockAuditCreate.mockClear();
    const targetEmail = `target-${Date.now()}@example.org`;
    mockAuthenticateCredentials.mockResolvedValue(null);

    const parallelReqs: Promise<Response>[] = [];
    for (let i = 0; i < 150; i++) {
      parallelReqs.push(
        postLogin(
          new Request("http://localhost/api/auth/login", {
            method: "POST",
            headers: { "x-real-ip": `172.16.${Math.floor(i / 250)}.${(i % 250) + 1}` },
            body: JSON.stringify({ email: targetEmail, password: "wrong" }),
          }),
        ),
      );
    }
    const parallelRes = await Promise.all(parallelReqs);
    expect(mockAuthenticateCredentials).toHaveBeenCalledTimes(25);
    expect(parallelRes.filter((r) => r.status === 429).length).toBe(125);
    expect(mockAuditCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "LOGIN_RATE_LIMITED",
          entityId: targetEmail,
        }),
      }),
    );

    // Correct password is still refused with 429 and a short (<= 60s) escalating Retry-After
    mockAuthenticateCredentials.mockResolvedValueOnce({
      id: "u-target",
      email: targetEmail,
      name: "Target",
      role: "ASSET_OWNER",
      businessUnitId: "bu-1",
    });
    const refused = await postLogin(
      new Request("http://localhost/api/auth/login", {
        method: "POST",
        headers: { "x-real-ip": "172.17.0.1" },
        body: JSON.stringify({ email: targetEmail, password: "correct-password" }),
      }),
    );
    expect(refused.status).toBe(429);
    const retryAfter = Number(refused.headers.get("Retry-After") || "0");
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
  }, 15000);
});
