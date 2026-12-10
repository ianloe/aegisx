-- Backfill unscoped legacy telemetry keys with explicit wildcard scope
UPDATE "TelemetryApiKey"
SET "allowedAssetCodes" = ARRAY['*']::TEXT[]
WHERE cardinality("allowedAssetCodes") = 0;
