import { prisma } from "@/lib/prisma";

export interface AssetTypeOption {
  code: string;
  label: string;
}

export const ASSET_TYPES_CONFIG_KEY = "ASSET_TYPES";

export const DEFAULT_ASSET_TYPES: AssetTypeOption[] = [
  { code: "COPILOT", label: "Copilot" },
  { code: "MODEL", label: "Model" },
  { code: "RAG_ASSISTANT", label: "RAG Assistant" },
  { code: "AUTONOMOUS_AGENT", label: "Autonomous Agent" },
  { code: "VENDOR_FEATURE", label: "Vendor Feature" },
  { code: "OTHER", label: "Other" },
];

export function normalizeAssetTypeCode(raw: string): string {
  return raw
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

export async function getAssetTypes(): Promise<AssetTypeOption[]> {
  const row = await prisma.governanceConfig.findUnique({
    where: { key: ASSET_TYPES_CONFIG_KEY },
  });
  const rawList = (row?.valueJson as { items?: unknown } | null)?.items;
  if (!Array.isArray(rawList) || rawList.length === 0) {
    return DEFAULT_ASSET_TYPES;
  }
  const parsed = rawList
    .filter(
      (item): item is AssetTypeOption =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as AssetTypeOption).code === "string" &&
        typeof (item as AssetTypeOption).label === "string",
    )
    .map((item) => ({
      code: normalizeAssetTypeCode(item.code),
      label: item.label.trim(),
    }))
    .filter((item) => item.code.length > 0 && item.label.length > 0);

  return parsed.length > 0 ? parsed : DEFAULT_ASSET_TYPES;
}
