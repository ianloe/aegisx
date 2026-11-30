import crypto from "crypto";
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

/**
 * Verifies the SHA-256 hash chain across stored audit log entries.
 */
export async function verifyAuditLogChain(db: PrismaClient, limit = 1000): Promise<{
  valid: boolean;
  checked: number;
  brokenEntryId?: string;
}> {
  const newestFirst = await db.auditLogEntry.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
  });
  const entries = newestFirst.reverse();

  let previousChainedHash: string | null = null;
  let checked = 0;
  for (const entry of entries) {
    if (!entry.entryHash) {
      previousChainedHash = null;
      continue;
    }
    checked++;
    if (previousChainedHash !== null && entry.prevHash !== previousChainedHash) {
      return { valid: false, checked, brokenEntryId: entry.id };
    }
    const recomputed = computeAuditEntryHash({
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
    if (recomputed !== entry.entryHash) {
      return { valid: false, checked, brokenEntryId: entry.id };
    }
    previousChainedHash = entry.entryHash;
  }

  return { valid: true, checked };
}
