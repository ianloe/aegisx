import crypto from "crypto";
import fs from "fs/promises";
import path from "path";
import { Prisma, PrismaClient } from "@prisma/client";

type DbClient = PrismaClient | Prisma.TransactionClient;

export interface AuditInput {
  actorId?: string | null;
  actorEmail: string;
  action: string;
  entityType: string;
  entityId: string;
  beforeState?: unknown;
  afterState?: unknown;
}

function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== "object") {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    sorted[key] = canonicalize((value as Record<string, unknown>)[key]);
  }
  return sorted;
}

export function computeAuditEntryHash(params: {
  prevHash: string;
  actorId: string | null;
  actorEmail: string;
  action: string;
  entityType: string;
  entityId: string;
  beforeState: unknown;
  afterState: unknown;
  createdAt: Date;
}): string {
  const canonical = JSON.stringify(
    canonicalize({
      prevHash: params.prevHash,
      actorId: params.actorId,
      actorEmail: params.actorEmail,
      action: params.action,
      entityType: params.entityType,
      entityId: params.entityId,
      beforeState: params.beforeState ?? null,
      afterState: params.afterState ?? null,
      createdAt: params.createdAt.toISOString(),
    }),
  );
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

async function appendAuditInTx(tx: Prisma.TransactionClient, input: AuditInput) {
  // Serialize audit chain appends across concurrent transactions
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(948271)`;

  const latest = await tx.auditLogEntry.findFirst({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { entryHash: true },
  });
  const prevHash = latest?.entryHash ?? "GENESIS";
  const createdAt = new Date();
  const beforeState = input.beforeState ?? null;
  const afterState = input.afterState ?? null;

  const entryHash = computeAuditEntryHash({
    prevHash,
    actorId: input.actorId ?? null,
    actorEmail: input.actorEmail,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    beforeState,
    afterState,
    createdAt,
  });

  return tx.auditLogEntry.create({
    data: {
      actorId: input.actorId ?? null,
      actorEmail: input.actorEmail,
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId,
      beforeState: input.beforeState !== undefined ? (input.beforeState as Prisma.InputJsonValue) : Prisma.JsonNull,
      afterState: input.afterState !== undefined ? (input.afterState as Prisma.InputJsonValue) : Prisma.JsonNull,
      prevHash,
      entryHash,
      createdAt,
    },
  });
}

/**
 * Records an append-only, serialized, hash-chained audit log entry.
 */
export async function writeAuditLog(db: DbClient, input: AuditInput) {
  if ("$transaction" in db && typeof db.$transaction === "function") {
    return db.$transaction((tx) => appendAuditInTx(tx, input));
  }
  return appendAuditInTx(db as Prisma.TransactionClient, input);
}

function computeLegacy8715Hash(params: {
  prevHash: string;
  actorId: string | null;
  actorEmail: string;
  action: string;
  entityType: string;
  entityId: string;
  beforeState: unknown;
  afterState: unknown;
}): string {
  const canonical = JSON.stringify({
    prevHash: params.prevHash,
    actorId: params.actorId,
    actorEmail: params.actorEmail,
    action: params.action,
    entityType: params.entityType,
    entityId: params.entityId,
    beforeState: params.beforeState ?? null,
    afterState: params.afterState ?? null,
  });
  return crypto.createHash("sha256").update(canonical).digest("hex");
}

export interface AuditAnchorRecord {
  anchoredAt: string;
  entryId: string;
  entryHash: string;
  createdAt: string;
}

/**
 * Periodically anchors the latest audit entry ID and hash to an external sink
 * (append-only anchor log file and/or external HTTP collector).
 */
export async function anchorLatestAuditEntry(
  db: PrismaClient,
  options: {
    anchorFile?: string;
    anchorUrl?: string;
  } = {},
): Promise<AuditAnchorRecord | null> {
  const latest = await db.auditLogEntry.findFirst({
    where: { entryHash: { not: null } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, entryHash: true, createdAt: true },
  });
  if (!latest || !latest.entryHash) return null;

  const record: AuditAnchorRecord = {
    anchoredAt: new Date().toISOString(),
    entryId: latest.id,
    entryHash: latest.entryHash,
    createdAt: latest.createdAt.toISOString(),
  };

  const anchorFile = options.anchorFile ?? process.env.AUDIT_ANCHOR_FILE?.trim();
  if (anchorFile) {
    await fs.mkdir(path.dirname(anchorFile), { recursive: true });
    await fs.appendFile(anchorFile, `${JSON.stringify(record)}\n`, { encoding: "utf8", flag: "a" });
  }

  const anchorUrl = options.anchorUrl ?? process.env.AUDIT_ANCHOR_URL?.trim();
  if (anchorUrl) {
    try {
      const { safePinnedFetch } = await import("@/lib/security/url-guard");
      await safePinnedFetch(
        anchorUrl,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(record),
          timeoutMs: 5000,
        },
        { allowPrivateNetwork: process.env.ALLOW_LOCAL_WEBHOOKS === "true" },
      );
    } catch {
      // External collector unavailability should not crash the scheduler
    }
  }

  return record;
}

/**
 * Verifies the SHA-256 hash chain across all stored audit log entries (paginated),
 * and compares stored hashes against any recorded external anchor records.
 */
export async function verifyAuditLogChain(
  db: PrismaClient,
  batchSize = 1000,
  checkpointAfter: Date | undefined = process.env.AUDIT_CHECKPOINT_AT
    ? new Date(process.env.AUDIT_CHECKPOINT_AT)
    : undefined,
  anchorFilePath: string | undefined = process.env.AUDIT_ANCHOR_FILE?.trim(),
): Promise<{
  valid: boolean;
  checked: number;
  brokenEntryId?: string;
  anchorMismatch?: boolean;
}> {
  let previousChainedHash: string | null = null;
  let checked = 0;
  let skip = 0;
  const observedHashes = new Map<string, string>();
  const validCheckpoint =
    checkpointAfter && !Number.isNaN(checkpointAfter.getTime()) ? checkpointAfter : undefined;

  while (true) {
    const entries = await db.auditLogEntry.findMany({
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      skip,
      take: batchSize,
    });
    if (entries.length === 0) break;

    for (const entry of entries) {
      if (!entry.entryHash) {
        previousChainedHash = null;
        continue;
      }
      checked++;
      observedHashes.set(entry.id, entry.entryHash);
      if (previousChainedHash !== null && entry.prevHash !== previousChainedHash) {
        return { valid: false, checked, brokenEntryId: entry.id };
      }
      if (!validCheckpoint || entry.createdAt.getTime() >= validCheckpoint.getTime()) {
        const recomputedV2 = computeAuditEntryHash({
          prevHash: entry.prevHash ?? "GENESIS",
          actorId: entry.actorId,
          actorEmail: entry.actorEmail,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId,
          beforeState: entry.beforeState,
          afterState: entry.afterState,
          createdAt: entry.createdAt,
        });
        const recomputedLegacy = computeLegacy8715Hash({
          prevHash: entry.prevHash ?? "GENESIS",
          actorId: entry.actorId,
          actorEmail: entry.actorEmail,
          action: entry.action,
          entityType: entry.entityType,
          entityId: entry.entityId,
          beforeState: entry.beforeState,
          afterState: entry.afterState,
        });
        if (recomputedV2 !== entry.entryHash && recomputedLegacy !== entry.entryHash) {
          return { valid: false, checked, brokenEntryId: entry.id };
        }
      }
      previousChainedHash = entry.entryHash;
    }

    if (entries.length < batchSize) break;
    skip += entries.length;
  }

  if (anchorFilePath) {
    try {
      const raw = await fs.readFile(anchorFilePath, "utf8");
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const anchor = JSON.parse(trimmed) as AuditAnchorRecord;
        if (!anchor.entryId || !anchor.entryHash) continue;
        if (validCheckpoint && anchor.createdAt) {
          const anchorTime = new Date(anchor.createdAt).getTime();
          if (!Number.isNaN(anchorTime) && anchorTime < validCheckpoint.getTime()) {
            continue;
          }
        }
        const storedHash = observedHashes.get(anchor.entryId);
        if (!storedHash || storedHash !== anchor.entryHash) {
          return {
            valid: false,
            checked,
            brokenEntryId: anchor.entryId,
            anchorMismatch: true,
          };
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
        return { valid: false, checked, anchorMismatch: true };
      }
    }
  }

  return { valid: true, checked };
}
