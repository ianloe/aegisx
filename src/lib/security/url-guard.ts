import dns from "dns/promises";
import http from "http";
import https from "https";
import net from "net";

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 ("this" network)
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / IMDS)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // Multicast / reserved
  return false;
}

function parseIpv6Hextets(raw: string): number[] | null {
  const bare = raw.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (net.isIP(bare) !== 6) return null;

  const doubleColonParts = bare.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (i === tokens.length - 1 && tok.includes(".")) {
        if (net.isIP(tok) !== 4) return null;
        const octets = tok.split(".").map(Number);
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  const left = parseSide(doubleColonParts[0]);
  if (!left) return null;

  if (doubleColonParts.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parseSide(doubleColonParts[1]);
  if (!right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function hextetsToIpv4(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function extractEmbeddedIpv4s(h: number[]): string[] {
  const embedded: string[] = [];
  const zeros0to3 = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0;
  const zeros0to4 = zeros0to3 && h[4] === 0;

  // IPv4-mapped ::ffff:0:0/96
  if (zeros0to4 && h[5] === 0xffff) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (zeros0to3 && h[4] === 0xffff && h[5] === 0) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }
  // IPv4-compatible ::/96 (excluding :: and ::1)
  if (zeros0to4 && h[5] === 0 && !(h[6] === 0 && (h[7] === 0 || h[7] === 1))) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }
  // NAT64 well-known 64:ff9b::/96
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }
  // NAT64 local-use 64:ff9b:1::/48
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }
  // 6to4 2002::/16
  if (h[0] === 0x2002) {
    embedded.push(hextetsToIpv4(h[1], h[2]));
  }
  // Teredo 2001::/32 (server IPv4 in h[2..3], inverted client IPv4 in h[6..7])
  if (h[0] === 0x2001 && h[1] === 0x0000) {
    embedded.push(hextetsToIpv4(h[2], h[3]));
    embedded.push(hextetsToIpv4(h[6] ^ 0xffff, h[7] ^ 0xffff));
  }
  // ISATAP (u/g bits masked, 0x5efe in h[5])
  if ((h[4] & 0xfcff) === 0x0000 && h[5] === 0x5efe) {
    embedded.push(hextetsToIpv4(h[6], h[7]));
  }

  return embedded;
}

export function isCloudMetadataIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  if (net.isIP(bare) === 4) {
    return bare === "169.254.169.254" || bare.startsWith("169.254.");
  }
  const h = parseIpv6Hextets(bare);
  if (!h) return false;
  // AWS IPv6 IMDS fd00:ec2::254
  if (
    h[0] === 0xfd00 &&
    h[1] === 0x0ec2 &&
    h[2] === 0 &&
    h[3] === 0 &&
    h[4] === 0 &&
    h[5] === 0 &&
    h[6] === 0 &&
    h[7] === 0x0254
  ) {
    return true;
  }
  return extractEmbeddedIpv4s(h).some((v4) => isCloudMetadataIp(v4));
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const bare = ip.replace(/^\[|\]$/g, "").split("%")[0].toLowerCase();
  const version = net.isIP(bare);
  if (version === 4) {
    return isPrivateOrReservedIpv4(bare);
  }
  if (version === 6) {
    const h = parseIpv6Hextets(bare);
    if (!h) return true;
    const isAllZeroExceptLast =
      h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0;
    // ::/128 (unspecified) and ::1/128 (loopback)
    if (isAllZeroExceptLast && (h[7] === 0 || h[7] === 1)) {
      return true;
    }
    // 100::/64 (discard-only RFC 6666)
    if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) {
      return true;
    }
    // 2001:db8::/32 (documentation RFC 3849)
    if (h[0] === 0x2001 && h[1] === 0x0db8) {
      return true;
    }
    // Link-local fe80::/10, Unique local fc00::/7, Multicast ff00::/8
    if ((h[0] & 0xffc0) === 0xfe80 || (h[0] & 0xfe00) === 0xfc00 || (h[0] & 0xff00) === 0xff00) {
      return true;
    }
    if (extractEmbeddedIpv4s(h).some((v4) => isPrivateOrReservedIpv4(v4))) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Validates outbound URLs against SSRF targets (cloud metadata services,
 * non-HTTP(S) schemes, embedded credentials, and optionally private/loopback addresses).
 */
export function validateSafeHttpUrl(
  rawUrl: string,
  options: { allowPrivateNetwork?: boolean } = {},
): { valid: boolean; url?: URL; error?: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, error: "Invalid URL format." };
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return { valid: false, error: "Only http:// and https:// URLs are permitted." };
  }

  if (parsed.username || parsed.password) {
    return { valid: false, error: "URLs with embedded credentials are not permitted." };
  }

  const host = parsed.hostname.toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, "");

  // Always block cloud metadata endpoints (AWS/GCP/Azure IMDS)
  if (
    bareHost === "metadata.google.internal" ||
    bareHost === "metadata" ||
    isCloudMetadataIp(bareHost)
  ) {
    return { valid: false, error: "Cloud metadata addresses are blocked." };
  }

  if (!options.allowPrivateNetwork) {
    if (
      bareHost === "localhost" ||
      bareHost.endsWith(".localhost") ||
      bareHost.endsWith(".local") ||
      bareHost.endsWith(".internal") ||
      (net.isIP(bareHost) !== 0 && isPrivateOrReservedIp(bareHost))
    ) {
      return { valid: false, error: "Private or loopback network URLs are blocked." };
    }
  }

  return { valid: true, url: parsed };
}

/**
 * Performs DNS resolution check in addition to static URL validation to prevent
 * DNS-rebinding or hostname-aliased SSRF (e.g. nip.io resolving to 169.254.169.254).
 */
export async function validateSafeOutboundUrl(
  rawUrl: string,
  options: { allowPrivateNetwork?: boolean } = {},
): Promise<{ valid: boolean; url?: URL; pinnedAddress?: string; error?: string }> {
  const staticCheck = validateSafeHttpUrl(rawUrl, options);
  if (!staticCheck.valid || !staticCheck.url) {
    return staticCheck;
  }

  const bareHost = staticCheck.url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (net.isIP(bareHost) !== 0) {
    return { ...staticCheck, pinnedAddress: bareHost };
  }

  try {
    const records = await dns.lookup(bareHost, { all: true });
    if (records.length === 0) {
      return { valid: false, error: "DNS lookup returned no addresses." };
    }
    for (const rec of records) {
      if (isCloudMetadataIp(rec.address)) {
        return { valid: false, error: "Cloud metadata addresses are blocked." };
      }
      if (!options.allowPrivateNetwork && isPrivateOrReservedIp(rec.address)) {
        return { valid: false, error: "Private or loopback network URLs are blocked." };
      }
    }
    return { ...staticCheck, pinnedAddress: records[0].address };
  } catch {
    return { valid: false, error: "Unable to resolve outbound hostname." };
  }
}

/**
 * Performs an outbound HTTP(S) request pinned to the DNS-validated IP address
 * (preventing DNS rebinding), preserving TLS SNI/certificate hostname verification
 * and never following redirects.
 */
export async function safePinnedFetch(
  rawUrl: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    maxResponseBytes?: number;
  } = {},
  options: { allowPrivateNetwork?: boolean; maxResponseBytes?: number } = {},
): Promise<{ ok: boolean; status: number; text: string }> {
  const check = await validateSafeOutboundUrl(rawUrl, options);
  if (!check.valid || !check.url || !check.pinnedAddress) {
    throw new Error(check.error || "Outbound URL rejected.");
  }

  const targetUrl = check.url;
  const pinnedIp = check.pinnedAddress;
  const family = net.isIP(pinnedIp) === 6 ? 6 : 4;
  const isHttps = targetUrl.protocol === "https:";
  const transport = isHttps ? https : http;
  const port = targetUrl.port ? Number(targetUrl.port) : isHttps ? 443 : 80;
  const maxResponseBytes = options.maxResponseBytes ?? init.maxResponseBytes ?? 2 * 1024 * 1024;

  return new Promise((resolve, reject) => {
    let settled = false;
    const req = transport.request(
      {
        hostname: targetUrl.hostname,
        port,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: init.method || "GET",
        headers: init.headers,
        servername: isHttps ? targetUrl.hostname : undefined,
        lookup: (_hostname, _opts, cb) => {
          cb(null, pinnedIp, family);
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status >= 300 && status < 400) {
          res.resume();
          settled = true;
          resolve({ ok: false, status, text: "Redirects are disabled for outbound requests." });
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer) => {
          if (settled) return;
          totalBytes += chunk.byteLength;
          if (totalBytes > maxResponseBytes) {
            settled = true;
            const err = new Error(`Outbound response exceeded maximum size of ${maxResponseBytes} bytes.`);
            res.destroy();
            req.destroy();
            reject(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ ok: status >= 200 && status < 300, status, text });
        });
      },
    );

    const timeoutMs = init.timeoutMs ?? 8000;
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Outbound request timed out after ${timeoutMs}ms.`));
    });
    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    if (init.body !== undefined) {
      req.write(init.body);
    }
    req.end();
  });
}

export function maskSecretValue(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 10) return "****";
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}
