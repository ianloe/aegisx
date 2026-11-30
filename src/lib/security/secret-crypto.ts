import crypto from "crypto";

const PREFIX = "enc:v1:";

function getRawSecretMaterial(): string {
  const encKey = process.env.ENCRYPTION_KEY?.trim();
  if (encKey) {
    if (process.env.NODE_ENV === "production" && (encKey.length < 32 || encKey.includes("CHANGE_ME"))) {
      throw new Error("ENCRYPTION_KEY must be at least 32 characters and not a placeholder in production.");
    }
    return encKey;
  }
  const sessSecret = process.env.SESSION_SECRET?.trim();
  if (sessSecret) {
    if (process.env.NODE_ENV === "production" && (sessSecret.length < 32 || sessSecret.includes("CHANGE_ME"))) {
      throw new Error("SESSION_SECRET must be at least 32 characters and not a placeholder in production.");
    }
    return sessSecret;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("ENCRYPTION_KEY or SESSION_SECRET must be set in production.");
  }
  return "dev-only-insecure-session-secret-do-not-use-in-prod";
}

export function validateSecretConfig(): void {
  getRawSecretMaterial();
  const sessSecret = process.env.SESSION_SECRET?.trim();
  if (
    process.env.NODE_ENV === "production" &&
    (!sessSecret || sessSecret.length < 32 || sessSecret.includes("CHANGE_ME"))
  ) {
    throw new Error("SESSION_SECRET must be at least 32 characters and not a placeholder in production.");
  }
}

function getKey(): Buffer {
  return crypto.createHash("sha256").update(`aegis-secret-encryption-v1:${getRawSecretMaterial()}`).digest();
}

function getLegacyKey(): Buffer {
  return crypto.createHash("sha256").update(getRawSecretMaterial()).digest();
}

function decryptWithKey(rest: string, key: Buffer): string {
  const parts = rest.split(".");
  if (parts.length !== 3) return "";
  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, "base64url");
  const tag = Buffer.from(tagB64, "base64url");
  const data = Buffer.from(dataB64, "base64url");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
}

export function encryptSecret(plaintext: string): string {
  const trimmed = plaintext.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith(PREFIX)) return trimmed;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getKey(), iv);
  const encrypted = Buffer.concat([cipher.update(trimmed, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${encrypted.toString("base64url")}`;
}

export function decryptSecret(stored: string | null | undefined): string {
  if (!stored) return "";
  if (!stored.startsWith(PREFIX)) {
    return stored;
  }
  const rest = stored.slice(PREFIX.length);
  try {
    return decryptWithKey(rest, getKey());
  } catch {
    try {
      return decryptWithKey(rest, getLegacyKey());
    } catch {
      return "";
    }
  }
}
