-- User session revocation version
ALTER TABLE "User" ADD COLUMN IF NOT EXISTS "sessionVersion" INTEGER NOT NULL DEFAULT 1;

-- Boundary breach closure fields
ALTER TABLE "BoundaryBreach" ADD COLUMN IF NOT EXISTS "closedAt" TIMESTAMP(3);
ALTER TABLE "BoundaryBreach" ADD COLUMN IF NOT EXISTS "closedById" TEXT;
ALTER TABLE "BoundaryBreach" ADD COLUMN IF NOT EXISTS "closureNotes" TEXT;
ALTER TABLE "BoundaryBreach" ADD COLUMN IF NOT EXISTS "closureEvidenceUrl" TEXT;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'BoundaryBreach_closedById_fkey'
  ) THEN
    ALTER TABLE "BoundaryBreach"
      ADD CONSTRAINT "BoundaryBreach_closedById_fkey"
      FOREIGN KEY ("closedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;

-- Audit log hash chaining + immutability trigger
ALTER TABLE "AuditLogEntry" ADD COLUMN IF NOT EXISTS "prevHash" TEXT;
ALTER TABLE "AuditLogEntry" ADD COLUMN IF NOT EXISTS "entryHash" TEXT;

CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'AuditLogEntry is append-only and cannot be modified or deleted.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_log_immutable ON "AuditLogEntry";
CREATE TRIGGER trg_audit_log_immutable
  BEFORE UPDATE OR DELETE ON "AuditLogEntry"
  FOR EACH ROW
  EXECUTE FUNCTION prevent_audit_log_mutation();

-- Telemetry API key scoping, expiry, and benefit limits
ALTER TABLE "TelemetryApiKey" ADD COLUMN IF NOT EXISTS "allowedAssetCodes" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "TelemetryApiKey" ADD COLUMN IF NOT EXISTS "expiresAt" TIMESTAMP(3);
ALTER TABLE "TelemetryApiKey" ADD COLUMN IF NOT EXISTS "maxBenefitAmount" DOUBLE PRECISION;

-- Default BOM, MCP, and A2A records to unapproved
ALTER TABLE "AiBomComponent" ALTER COLUMN "isApproved" SET DEFAULT false;
ALTER TABLE "McpServerPolicy" ALTER COLUMN "isApproved" SET DEFAULT false;
ALTER TABLE "A2aPeerLink" ALTER COLUMN "isApproved" SET DEFAULT false;

-- Monotonic sequences for Asset, Risk, and Incident codes
CREATE SEQUENCE IF NOT EXISTS asset_code_seq START 1;
SELECT setval(
  'asset_code_seq',
  GREATEST(
    1,
    COALESCE((SELECT MAX(NULLIF(regexp_replace("assetCode", '\D', '', 'g'), '')::int) FROM "AIAsset" WHERE "assetCode" ~ '^AI-\d+$'), 0)
  ),
  COALESCE((SELECT COUNT(*) FROM "AIAsset" WHERE "assetCode" ~ '^AI-\d+$'), 0) > 0
);

CREATE SEQUENCE IF NOT EXISTS risk_code_seq START 1;
SELECT setval(
  'risk_code_seq',
  GREATEST(
    1,
    COALESCE((SELECT MAX(NULLIF(regexp_replace("riskCode", '\D', '', 'g'), '')::int) FROM "Risk" WHERE "riskCode" ~ '^RSK-\d+$'), 0)
  ),
  COALESCE((SELECT COUNT(*) FROM "Risk" WHERE "riskCode" ~ '^RSK-\d+$'), 0) > 0
);

CREATE SEQUENCE IF NOT EXISTS incident_code_seq START 1;
SELECT setval(
  'incident_code_seq',
  GREATEST(
    1,
    COALESCE((SELECT MAX(NULLIF(regexp_replace("incidentCode", '\D', '', 'g'), '')::int) FROM "Incident" WHERE "incidentCode" ~ '^INC-\d+$'), 0)
  ),
  COALESCE((SELECT COUNT(*) FROM "Incident" WHERE "incidentCode" ~ '^INC-\d+$'), 0) > 0
);
