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
});
