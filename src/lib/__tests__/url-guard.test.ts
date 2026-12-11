import http from "http";
import { describe, expect, it } from "vitest";
import {
  isCloudMetadataIp,
  isPrivateOrReservedIp,
  safePinnedFetch,
  validateSafeHttpUrl,
} from "../security/url-guard";

describe("Task 8: Outbound IPv6 embedded-IPv4 checks & response cap", () => {
  it("blocks NAT64, 6to4, IPv4-compatible, IPv4-translated, Teredo, ISATAP, and reserved IPv6 prefixes", () => {
    const blockedMetadata = [
      "64:ff9b::169.254.169.254",
      "64:ff9b:1::a9fe:a9fe",
      "2002:a9fe:a9fe::1",
      "::169.254.169.254",
      "::ffff:0:169.254.169.254",
      "fd00:0ec2:0:0:0:0:0:254",
    ];
    for (const ip of blockedMetadata) {
      expect(isCloudMetadataIp(ip)).toBe(true);
      expect(validateSafeHttpUrl(`http://[${ip}]/latest/meta-data`).valid).toBe(false);
    }

    const blockedPrivate = [
      "::",
      "100::1",
      "2001:db8::1",
      "64:ff9b::10.0.0.1",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::c0a8:0101",
      "2002:7f00:0001::1",
      "2002:0a00:0001::1",
      "::127.0.0.1",
      "::10.0.0.1",
      "2001:0000:4136:e378:8000:63bf:80ff:fffe", // Teredo client 127.0.0.1 (inverted 7f00:0001)
      "2001:0000:4136:e378:8000:63bf:f5ff:fffe", // Teredo client 10.0.0.1
      "fe80::5efe:192.168.1.10", // ISATAP
      "2001:db8::5efe:10.0.0.1", // ISATAP
    ];
    for (const ip of blockedPrivate) {
      expect(isPrivateOrReservedIp(ip)).toBe(true);
      expect(validateSafeHttpUrl(`http://[${ip}]/`).valid).toBe(false);
    }

    // Public IPv6 and public NAT64/6to4 should remain allowed
    expect(isPrivateOrReservedIp("2606:4700:4700::1111")).toBe(false);
    expect(isPrivateOrReservedIp("64:ff9b::8.8.8.8")).toBe(false);
    expect(validateSafeHttpUrl("https://[2606:4700:4700::1111]/").valid).toBe(true);
  });

  it("caps response body size in safePinnedFetch and aborts oversized responses", async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/plain" });
      res.end("x".repeat(64 * 1024));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as { port: number };

    try {
      const ok = await safePinnedFetch(
        `http://127.0.0.1:${addr.port}/small`,
        {},
        { allowPrivateNetwork: true, maxResponseBytes: 128 * 1024 },
      );
      expect(ok.ok).toBe(true);
      expect(ok.text.length).toBe(64 * 1024);

      await expect(
        safePinnedFetch(
          `http://127.0.0.1:${addr.port}/large`,
          {},
          { allowPrivateNetwork: true, maxResponseBytes: 1024 },
        ),
      ).rejects.toThrow(/exceeded maximum size/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
