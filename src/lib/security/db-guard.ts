import type { PrismaClient } from "@prisma/client";
import { log } from "@/lib/logger";

export interface DbPrivilegeRow {
  currentUser: string;
  isSuperuser: boolean;
  auditTableOwner: string | null;
}

/**
 * Verifies at production start-up that the runtime database connection does not
 * use a PostgreSQL superuser or the owner of `AuditLogEntry`, unless explicitly
 * opted out via `ALLOW_OWNER_DB_CONNECTION=true` for local evaluation.
 */
export async function assertNonOwnerDatabaseConnection(db: Pick<PrismaClient, "$queryRaw">): Promise<void> {
  if (process.env.ALLOW_OWNER_DB_CONNECTION === "true") {
    log("warn", "ALLOW_OWNER_DB_CONNECTION=true is set; skipping non-owner database role check.");
    return;
  }

  const rows = await db.$queryRaw<DbPrivilegeRow[]>`
    SELECT
      current_user::text AS "currentUser",
      r.rolsuper AS "isSuperuser",
      t.tableowner::text AS "auditTableOwner"
    FROM pg_roles r
    LEFT JOIN pg_tables t
      ON t.schemaname = 'public' AND t.tablename = 'AuditLogEntry'
    WHERE r.rolname = current_user
    LIMIT 1
  `;

  const row = rows[0];
  if (!row) {
    throw new Error("Refusing to start: unable to verify PostgreSQL current_user privileges.");
  }
  if (row.isSuperuser) {
    throw new Error(
      `Refusing to start: database role "${row.currentUser}" is a PostgreSQL superuser. Connect as the least-privilege app role (e.g. aegisx_app) or set ALLOW_OWNER_DB_CONNECTION=true for local evaluation.`,
    );
  }
  if (row.auditTableOwner && row.currentUser === row.auditTableOwner) {
    throw new Error(
      `Refusing to start: database role "${row.currentUser}" owns AuditLogEntry and can bypass trg_audit_log_immutable. Connect as the least-privilege app role (e.g. aegisx_app) or set ALLOW_OWNER_DB_CONNECTION=true for local evaluation.`,
    );
  }
}
