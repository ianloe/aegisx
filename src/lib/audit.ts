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

let consecutiveAnchorFailures = 0;

export function resetAnchorFailureCountForTests() {
  consecutiveAnchorFailures = 0;
}

/**
 * Periodically anchors the latest audit entry ID and hash to an external sink
 * (append-only anchor log file and/or external HTTP collector), skipping when
 * the latest hash has not changed.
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

  const checkpointModel = (db as unknown as {
    auditAnchorCheckpoint?: {
      findFirst: (args: unknown) => Promise<{ anchorCount: number; entryId: string; entryHash: string } | null>;
      create: (args: unknown) => Promise<unknown>;
    };
  }).auditAnchorCheckpoint;

  const lastCheckpoint = checkpointModel
    ? await checkpointModel.findFirst({
        orderBy: { anchorCount: "desc" },
        select: { anchorCount: true, entryId: true, entryHash: true },
      })
    : null;

  if (lastCheckpoint && lastCheckpoint.entryId === latest.id && lastCheckpoint.entryHash === latest.entryHash) {
    return null;
  }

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

  if (checkpointModel) {
    await checkpointModel.create({
      data: {
        anchorCount: (lastCheckpoint?.anchorCount ?? 0) + 1,
        entryId: record.entryId,
        entryHash: record.entryHash,
        anchoredAt: new Date(record.anchoredAt),
      },
    });
  }

  const anchorUrl = options.anchorUrl ?? process.env.AUDIT_ANCHOR_URL?.trim();
  if (anchorUrl) {
    let deliveryError: string | null = null;
    try {
      const { safePinnedFetch } = await import("@/lib/security/url-guard");
      const res = await safePinnedFetch(
        anchorUrl,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(record),
          timeoutMs: 5000,
        },
        { allowPrivateNetwork: process.env.ALLOW_LOCAL_WEBHOOKS === "true" },
      );
      if (!res.ok) {
        deliveryError = `HTTP ${res.status}`;
      }
    } catch (err) {
      deliveryError = err instanceof Error ? err.message : String(err);
    }

    if (deliveryError) {
      consecutiveAnchorFailures += 1;
      const { log } = await import("@/lib/logger");
      log("error", "External audit anchor delivery failed", {
        anchorUrl,
        entryId: record.entryId,
        consecutiveFailures: consecutiveAnchorFailures,
        error: deliveryError,
      });
      if (consecutiveAnchorFailures >= 3) {
        try {
          const { dispatchAlert } = await import("@/lib/governance/alerts");
          await dispatchAlert(db, {
            eventType: "AUDIT_ANCHOR_FAILURE",
            title: "External Audit Anchor Delivery Failing",
            message: `Audit anchor delivery to ${anchorUrl} has failed ${consecutiveAnchorFailures} consecutive times (${deliveryError}).`,
            severity: "CRITICAL",
            entityType: "AUDIT_LOG",
            entityId: record.entryId,
          });
        } catch {
          // Do not crash scheduler if alert dispatch fails
        }
      }
    } else {
      consecutiveAnchorFailures = 0;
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
  anchorUrl: string | undefined = process.env.AUDIT_ANCHOR_URL?.trim(),
): Promise<{
  valid: boolean;
  checked: number;
  brokenEntryId?: string;
  anchorMismatch?: boolean;
  reason?: string;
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

  const checkpointModel = (db as unknown as {
    auditAnchorCheckpoint?: {
      findFirst: (args: unknown) => Promise<{ anchorCount: number; entryId: string; entryHash: string } | null>;
    };
  }).auditAnchorCheckpoint;
  const lastCheckpoint = checkpointModel
    ? await checkpointModel.findFirst({
        orderBy: { anchorCount: "desc" },
        select: { anchorCount: true, entryId: true, entryHash: true },
      })
    : null;

  if (anchorFilePath) {
    try {
      const raw = await fs.readFile(anchorFilePath, "utf8");
      const records: AuditAnchorRecord[] = [];
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const anchor = JSON.parse(trimmed) as AuditAnchorRecord;
        if (!anchor.entryId || !anchor.entryHash) continue;
        records.push(anchor);
      }

      if (lastCheckpoint && lastCheckpoint.anchorCount > 0) {
        if (records.length === 0) {
          return {
            valid: false,
            checked,
            anchorMismatch: true,
            reason: "Audit anchor file is empty after anchoring has started.",
          };
        }
        if (records.length < lastCheckpoint.anchorCount) {
          return {
            valid: false,
            checked,
            anchorMismatch: true,
            reason: `Audit anchor file has ${records.length} record(s), fewer than the ${lastCheckpoint.anchorCount} recorded anchor(s).`,
          };
        }
      }

      for (const anchor of records) {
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
            reason: "Audit anchor file hash mismatch against stored audit log.",
          };
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        if (lastCheckpoint && lastCheckpoint.anchorCount > 0) {
          return {
            valid: false,
            checked,
            anchorMismatch: true,
            reason: "Audit anchor file is missing after anchoring has started.",
          };
        }
      } else {
        return {
          valid: false,
          checked,
          anchorMismatch: true,
          reason: "Unable to read or parse audit anchor file.",
        };
      }
    }
  }

  if (anchorUrl) {
    try {
      const { safePinnedFetch } = await import("@/lib/security/url-guard");
      const res = await safePinnedFetch(
        anchorUrl,
        { method: "GET", timeoutMs: 5000 },
        { allowPrivateNetwork: process.env.ALLOW_LOCAL_WEBHOOKS === "true" },
      );
      if (res.ok && res.text) {
        const parsed = JSON.parse(res.text) as
          | AuditAnchorRecord
          | AuditAnchorRecord[]
          | { anchors?: AuditAnchorRecord[] };
        const remoteRecords = Array.isArray(parsed)
          ? parsed
          : Array.isArray((parsed as { anchors?: AuditAnchorRecord[] }).anchors)
          ? (parsed as { anchors: AuditAnchorRecord[] }).anchors
          : (parsed as AuditAnchorRecord).entryId
          ? [parsed as AuditAnchorRecord]
          : [];
        for (const anchor of remoteRecords) {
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
              reason: "External anchor collector hash mismatch against stored audit log.",
            };
          }
        }
      }
    } catch {
      // Collector may not support GET read-back; do not fail verification on read-back unavailability.
    }
  }

  return { valid: true, checked };
}
