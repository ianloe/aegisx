-- CreateTable
CREATE TABLE "AuditAnchorCheckpoint" (
    "id" TEXT NOT NULL,
    "anchorCount" INTEGER NOT NULL,
    "entryId" TEXT NOT NULL,
    "entryHash" TEXT NOT NULL,
    "anchoredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AuditAnchorCheckpoint_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "AuditAnchorCheckpoint_anchoredAt_idx" ON "AuditAnchorCheckpoint"("anchoredAt");

-- CreateIndex
CREATE INDEX "AuditAnchorCheckpoint_anchorCount_idx" ON "AuditAnchorCheckpoint"("anchorCount");

-- Restrict AuditAnchorCheckpoint to insert-only for the runtime app role (aegisx_app)
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aegisx_app') THEN
    REVOKE ALL PRIVILEGES ON TABLE "AuditAnchorCheckpoint" FROM aegisx_app;
    GRANT SELECT, INSERT ON TABLE "AuditAnchorCheckpoint" TO aegisx_app;
  END IF;
END
$$;
