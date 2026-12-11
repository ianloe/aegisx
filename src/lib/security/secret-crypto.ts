import crypto from "crypto";

const PREFIX = "enc:v1:";

function getEncryptionMaterial(): string {
  const encKey = process.env.ENCRYPTION_KEY?.trim();
  if (encKey) {
    if (process.env.NODE_ENV === "production" && (encKey.length < 32 || encKey.includes("CHANGE_ME"))) {
      throw new Error("ENCRYPTION_KEY must be at least 32 characters and not a placeholder in production.");
    }
    return encKey;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("ENCRYPTION_KEY must be set in production for encrypting secrets.");
  }
  const sessSecret = process.env.SESSION_SECRET?.trim();
  if (sessSecret) {
    return sessSecret;
  }
  return "dev-only-insecure-session-secret-do-not-use-in-prod";
}

export function validateSecretConfig(): void {
  getEncryptionMaterial();
  const sessSecret = process.env.SESSION_SECRET?.trim();
  if (
    process.env.NODE_ENV === "production" &&
    (!sessSecret || sessSecret.length < 32 || sessSecret.includes("CHANGE_ME"))
  ) {
    throw new Error("SESSION_SECRET must be at least 32 characters and not a placeholder in production.");
  }
}

function deriveV1Key(material: string): Buffer {
  return crypto.createHash("sha256").update(`aegis-secret-encryption-v1:${material}`).digest();
}

function deriveLegacyKey(material: string): Buffer {
  return crypto.createHash("sha256").update(material).digest();
}

function getKey(): Buffer {
  return deriveV1Key(getEncryptionMaterial());
}

function getDecryptionKeys(): Buffer[] {
  const keys: Buffer[] = [];
  const encKey = process.env.ENCRYPTION_KEY?.trim();
  if (encKey) {
    keys.push(deriveV1Key(encKey), deriveLegacyKey(encKey));
  }
  const prevKeys = (process.env.ENCRYPTION_KEY_PREVIOUS || "")
    .split(",")
    .map((k) => k.trim())
    .filter(Boolean);
  for (const prev of prevKeys) {
    if (prev !== encKey) {
      keys.push(deriveV1Key(prev), deriveLegacyKey(prev));
    }
  }
  // Decryption-only fallback for existing installations upgrading from SESSION_SECRET
  const sessSecret = process.env.SESSION_SECRET?.trim();
  if (sessSecret && sessSecret !== encKey) {
    keys.push(deriveV1Key(sessSecret), deriveLegacyKey(sessSecret));
  }
  if (keys.length === 0) {
    const devFallback = getEncryptionMaterial();
    keys.push(deriveV1Key(devFallback), deriveLegacyKey(devFallback));
  }
  return keys;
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
  for (const key of getDecryptionKeys()) {
    try {
      return decryptWithKey(rest, key);
    } catch {
      // Try next fallback key (legacy derivation or prior SESSION_SECRET before ENCRYPTION_KEY rotation)
    }
  }
  return "";
}
