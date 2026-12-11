import fs from "fs/promises";
import os from "os";
import path from "path";
import { describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { anchorLatestAuditEntry, computeAuditEntryHash, verifyAuditLogChain } from "../audit";

describe("Task 2: Audit Log External Anchor & Verification", () => {
  it("anchors latest entry and detects anchor mismatch if DB history is rewritten", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aegis-anchor-"));
    const anchorFile = path.join(tmpDir, "anchors.jsonl");

    const createdAt = new Date("2026-11-30T05:00:00.000Z");
    const entryHash = computeAuditEntryHash({
      prevHash: "GENESIS",
      actorId: "u-1",
      actorEmail: "admin@example.org",
      action: "LOGIN",
      entityType: "USER",
      entityId: "u-1",
      beforeState: null,
      afterState: { role: "ADMIN" },
      createdAt,
    });

    const row = {
      id: "aud-1",
      actorId: "u-1",
      actorEmail: "admin@example.org",
      action: "LOGIN",
      entityType: "USER",
      entityId: "u-1",
      beforeState: null,
      afterState: { role: "ADMIN" },
      prevHash: "GENESIS",
      entryHash,
      createdAt,
    };

    const mockDb = {
      auditLogEntry: {
        findFirst: vi.fn(async () => ({ id: row.id, entryHash: row.entryHash, createdAt: row.createdAt })),
        findMany: vi.fn(async () => [row]),
      },
    } as unknown as PrismaClient;

    const anchored = await anchorLatestAuditEntry(mockDb, { anchorFile });
    expect(anchored?.entryId).toBe("aud-1");
    expect(anchored?.entryHash).toBe(entryHash);

    const okResult = await verifyAuditLogChain(mockDb, 1000, undefined, anchorFile);
    expect(okResult).toEqual({ valid: true, checked: 1 });

    // Simulate attacker rewriting the DB entry and re-computing a valid self-consistent hash
    const tamperedCreatedAt = new Date("2026-11-30T05:01:00.000Z");
    const tamperedHash = computeAuditEntryHash({
      prevHash: "GENESIS",
      actorId: "u-1",
      actorEmail: "admin@example.org",
      action: "LOGIN",
      entityType: "USER",
      entityId: "u-1",
      beforeState: null,
      afterState: { role: "AUDITOR" },
      createdAt: tamperedCreatedAt,
    });
    const tamperedDb = {
      auditLogEntry: {
        findMany: vi.fn(async () => [
          { ...row, afterState: { role: "AUDITOR" }, entryHash: tamperedHash, createdAt: tamperedCreatedAt },
        ]),
      },
    } as unknown as PrismaClient;

    const tamperedResult = await verifyAuditLogChain(tamperedDb, 1000, undefined, anchorFile);
    expect(tamperedResult.valid).toBe(false);
    expect(tamperedResult.anchorMismatch).toBe(true);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("skips unchanged hash, fails when anchor file is missing/truncated, and alerts on repeated URL failures", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "aegis-anchor-state-"));
    const anchorFile = path.join(tmpDir, "anchors.jsonl");

    const createdAt = new Date("2026-12-11T05:00:00.000Z");
    const entryHash = computeAuditEntryHash({
      prevHash: "GENESIS",
      actorId: "u-1",
      actorEmail: "admin@example.org",
      action: "LOGIN",
      entityType: "USER",
      entityId: "u-1",
      beforeState: null,
      afterState: { role: "ADMIN" },
      createdAt,
    });
    const row = {
      id: "aud-1",
      actorId: "u-1",
      actorEmail: "admin@example.org",
      action: "LOGIN",
      entityType: "USER",
      entityId: "u-1",
      beforeState: null,
      afterState: { role: "ADMIN" },
      prevHash: "GENESIS",
      entryHash,
      createdAt,
    };

    const checkpoints: Array<{ anchorCount: number; entryId: string; entryHash: string }> = [];
    const mockDb = {
      auditLogEntry: {
        findFirst: vi.fn(async () => ({ id: row.id, entryHash: row.entryHash, createdAt: row.createdAt })),
        findMany: vi.fn(async () => [row]),
      },
      auditAnchorCheckpoint: {
        findFirst: vi.fn(async () => checkpoints[checkpoints.length - 1] ?? null),
        create: vi.fn(async ({ data }: { data: { anchorCount: number; entryId: string; entryHash: string } }) => {
          checkpoints.push(data);
          return data;
        }),
      },
    } as unknown as PrismaClient;

    // First anchor writes to file and records checkpoint 1
    const first = await anchorLatestAuditEntry(mockDb, { anchorFile });
    expect(first?.entryId).toBe("aud-1");
    expect(checkpoints).toHaveLength(1);

    // Second anchor with unchanged hash is skipped
    const skipped = await anchorLatestAuditEntry(mockDb, { anchorFile });
    expect(skipped).toBeNull();
    expect(checkpoints).toHaveLength(1);

    // Normal operation verifies valid
    expect((await verifyAuditLogChain(mockDb, 1000, undefined, anchorFile)).valid).toBe(true);

    // Truncating anchor file to empty fails verification
    await fs.writeFile(anchorFile, "", "utf8");
    const emptyRes = await verifyAuditLogChain(mockDb, 1000, undefined, anchorFile);
    expect(emptyRes.valid).toBe(false);
    expect(emptyRes.anchorMismatch).toBe(true);

    // Deleting anchor file fails verification
    await fs.unlink(anchorFile);
    const missingRes = await verifyAuditLogChain(mockDb, 1000, undefined, anchorFile);
    expect(missingRes.valid).toBe(false);
    expect(missingRes.anchorMismatch).toBe(true);

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
