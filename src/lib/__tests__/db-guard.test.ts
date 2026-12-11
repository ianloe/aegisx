import { afterEach, describe, expect, it, vi } from "vitest";
import { assertNonOwnerDatabaseConnection } from "../security/db-guard";

describe("Task 1: Non-owner database connection guard", () => {
  const prevAllowOwner = process.env.ALLOW_OWNER_DB_CONNECTION;

  afterEach(() => {
    if (prevAllowOwner === undefined) delete process.env.ALLOW_OWNER_DB_CONNECTION;
    else process.env.ALLOW_OWNER_DB_CONNECTION = prevAllowOwner;
  });

  it("refuses to start when connected as a PostgreSQL superuser", async () => {
    delete process.env.ALLOW_OWNER_DB_CONNECTION;
    const mockDb = {
      $queryRaw: vi.fn().mockResolvedValue([
        { currentUser: "postgres", isSuperuser: true, auditTableOwner: "aegisx" },
      ]),
    };
    await expect(assertNonOwnerDatabaseConnection(mockDb)).rejects.toThrow(/superuser/i);
  });

  it("refuses to start when connected as the owner of AuditLogEntry", async () => {
    delete process.env.ALLOW_OWNER_DB_CONNECTION;
    const mockDb = {
      $queryRaw: vi.fn().mockResolvedValue([
        { currentUser: "aegisx", isSuperuser: false, auditTableOwner: "aegisx" },
      ]),
    };
    await expect(assertNonOwnerDatabaseConnection(mockDb)).rejects.toThrow(/owns AuditLogEntry/i);
  });

  it("allows start-up when connected as non-owner non-superuser aegisx_app", async () => {
    delete process.env.ALLOW_OWNER_DB_CONNECTION;
    const mockDb = {
      $queryRaw: vi.fn().mockResolvedValue([
        { currentUser: "aegisx_app", isSuperuser: false, auditTableOwner: "aegisx" },
      ]),
    };
    await expect(assertNonOwnerDatabaseConnection(mockDb)).resolves.toBeUndefined();
  });

  it("allows owner connection only when ALLOW_OWNER_DB_CONNECTION=true", async () => {
    process.env.ALLOW_OWNER_DB_CONNECTION = "true";
    const mockDb = {
      $queryRaw: vi.fn(),
    };
    await expect(assertNonOwnerDatabaseConnection(mockDb)).resolves.toBeUndefined();
    expect(mockDb.$queryRaw).not.toHaveBeenCalled();
  });
});
