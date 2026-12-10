-- Convert AIAsset.assetType from fixed enum to editable TEXT
ALTER TABLE "AIAsset" ALTER COLUMN "assetType" DROP DEFAULT;
ALTER TABLE "AIAsset" ALTER COLUMN "assetType" TYPE TEXT USING "assetType"::text;
ALTER TABLE "AIAsset" ALTER COLUMN "assetType" SET DEFAULT 'COPILOT';
DROP TYPE IF EXISTS "AssetType";

-- Seed default ASSET_TYPES list into GovernanceConfig
INSERT INTO "GovernanceConfig" ("id", "key", "valueJson", "description", "updatedAt")
VALUES (
    'gov_cfg_asset_types',
    'ASSET_TYPES',
    '{"items":[{"code":"COPILOT","label":"Copilot"},{"code":"MODEL","label":"Model"},{"code":"RAG_ASSISTANT","label":"RAG Assistant"},{"code":"AUTONOMOUS_AGENT","label":"Autonomous Agent"},{"code":"VENDOR_FEATURE","label":"Vendor Feature"},{"code":"OTHER","label":"Other"}]}'::jsonb,
    'Configurable AI Asset Types shown in the AI Asset Register',
    CURRENT_TIMESTAMP
)
ON CONFLICT ("key") DO NOTHING;
