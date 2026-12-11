import { NextResponse } from "next/server";
import {
  AutonomyLevel,
  DataSensitivity,
  LifecycleStage,
  SourcingType,
} from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { requireApiSession } from "@/lib/auth/session";
import { canAccessAssetForWrite } from "@/lib/rbac";
import { parseCsv } from "@/lib/csv";
import { writeAuditLog } from "@/lib/audit";
import { getAssetTypes } from "@/lib/governance/asset-types";

const VALID_LIFECYCLE = new Set(Object.values(LifecycleStage));
const VALID_AUTONOMY = new Set(Object.values(AutonomyLevel));
const VALID_SENSITIVITY = new Set(Object.values(DataSensitivity));
const VALID_SOURCING = new Set(Object.values(SourcingType));

export async function POST(request: Request) {
  const auth = await requireApiSession("assets:write");
  if (auth.error) return auth.error;

  let body: { csv?: unknown; dryRun?: unknown };
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const csvText = String(body.csv || "");
  const dryRun = Boolean(body.dryRun);

  if (!csvText.trim()) {
    return NextResponse.json({ error: "CSV content is empty." }, { status: 400 });
  }
  if (csvText.length > 5 * 1024 * 1024) {
    return NextResponse.json({ error: "CSV payload exceeds maximum size of 5 MB." }, { status: 400 });
  }

  const { rows } = parseCsv(csvText);
  if (rows.length === 0) {
    return NextResponse.json({ error: "No data rows found in CSV." }, { status: 400 });
  }
  if (rows.length > 5000) {
    return NextResponse.json({ error: "CSV import is limited to 5,000 rows per request." }, { status: 400 });
  }

  const [businessUnits, users, existingAssets, configuredAssetTypes] = await Promise.all([
    prisma.businessUnit.findMany(),
    prisma.user.findMany({ select: { id: true, email: true } }),
    prisma.aIAsset.findMany(),
    getAssetTypes(),
  ]);
  const VALID_TYPES = new Set(configuredAssetTypes.map((t) => t.code));
  const buByCode = new Map(businessUnits.map((b) => [b.code.toUpperCase(), b]));
  const userByEmail = new Map(users.map((u) => [u.email.toLowerCase(), u.id]));
  const existingByCode = new Map(existingAssets.map((a) => [a.assetCode, a]));

  const errors: Array<{ row: number; message: string }> = [];
  const validRows: Array<{
    assetCode: string;
    name: string;
    description: string;
    assetType: string;
    businessUnitId: string;
    country: string;
    ownerId: string | null;
    overseerId: string | null;
    escalationPath: string | null;
    lifecycleStage: LifecycleStage;
    autonomyLevel: AutonomyLevel;
    dataSensitivity: DataSensitivity;
    jurisdictions: string[];
    sourcingType: SourcingType;
    vendorName: string | null;
    isAgent: boolean;
    hasOwnerCol: boolean;
    hasOverseerCol: boolean;
    hasEscalationCol: boolean;
    hasVendorCol: boolean;
    hasDescriptionCol: boolean;
    hasCountryCol: boolean;
    hasJurisdictionsCol: boolean;
    hasIsAgentCol: boolean;
  }> = [];

  rows.forEach((r, idx) => {
    const rowNum = idx + 2;
    const assetCode = r.assetCode?.trim();
    const name = r.name?.trim();
    const existing = assetCode ? existingByCode.get(assetCode) : undefined;

    if (!assetCode || !name) {
      errors.push({ row: rowNum, message: "assetCode and name are required." });
      return;
    }

    if (existing && !canAccessAssetForWrite(auth.session, existing)) {
      errors.push({
        row: rowNum,
        message: `Forbidden: you do not own or belong to the business unit for existing asset "${assetCode}".`,
      });
      return;
    }

    const buCodeRaw = (r.businessUnitCode || "").trim().toUpperCase();
    const bu = buCodeRaw ? buByCode.get(buCodeRaw) : existing ? businessUnits.find((b) => b.id === existing.businessUnitId) : undefined;
    if (!bu) {
      errors.push({ row: rowNum, message: `Unknown businessUnitCode: ${r.businessUnitCode || "(empty)"}` });
      return;
    }
    if (auth.session.role === "ASSET_OWNER" && (!auth.session.businessUnitId || bu.id !== auth.session.businessUnitId)) {
      errors.push({
        row: rowNum,
        message: `Forbidden: Asset Owners can only import assets for their own business unit.`,
      });
      return;
    }

    const rawLifecycle = r.lifecycleStage?.trim().toUpperCase();
    const rawAutonomy = r.autonomyLevel?.trim().toUpperCase();

    if (rawLifecycle && !VALID_LIFECYCLE.has(rawLifecycle as LifecycleStage)) {
      errors.push({ row: rowNum, message: `Invalid lifecycleStage: ${rawLifecycle}` });
      return;
    }
    if (rawAutonomy && !VALID_AUTONOMY.has(rawAutonomy as AutonomyLevel)) {
      errors.push({ row: rowNum, message: `Invalid autonomyLevel: ${rawAutonomy}` });
      return;
    }

    if (existing) {
      if (rawLifecycle && rawLifecycle !== existing.lifecycleStage) {
        errors.push({
          row: rowNum,
          message: `Cannot change lifecycleStage on existing asset "${assetCode}" via CSV import; use a Stage-Gate request.`,
        });
        return;
      }
      if (rawAutonomy && rawAutonomy !== existing.autonomyLevel) {
        errors.push({
          row: rowNum,
          message: `Cannot change autonomyLevel on existing asset "${assetCode}" via CSV import; use a Stage-Gate request.`,
        });
        return;
      }
      if (auth.session.role === "ASSET_OWNER") {
        const csvSens = r.dataSensitivity?.trim().toUpperCase();
        const csvAgent = r.isAgent?.trim().toLowerCase();
        if (
          (csvSens && csvSens !== existing.dataSensitivity) ||
          (csvAgent && (csvAgent === "true") !== existing.isAgent) ||
          r.ownerEmail?.trim() ||
          r.overseerEmail?.trim()
        ) {
          errors.push({
            row: rowNum,
            message: `Forbidden: Asset Owners cannot change sensitivity, isAgent, owner, or overseer via CSV import.`,
          });
          return;
        }
      }
    } else if (auth.session.role === "ASSET_OWNER") {
      if ((rawLifecycle && rawLifecycle !== "IDEA") || (rawAutonomy && rawAutonomy !== "ASSISTIVE")) {
        errors.push({
          row: rowNum,
          message: `New assets imported via CSV by Asset Owners must start at IDEA and ASSISTIVE; use Stage-Gate for promotion.`,
        });
        return;
      }
    }

    const assetType = r.assetType?.trim().toUpperCase() || existing?.assetType || "COPILOT";
    const lifecycleStage = existing
      ? existing.lifecycleStage
      : auth.session.role === "ADMIN" || auth.session.role === "GOVERNANCE_OFFICE"
        ? ((rawLifecycle as LifecycleStage) || LifecycleStage.IDEA)
        : LifecycleStage.IDEA;
    const autonomyLevel = existing
      ? existing.autonomyLevel
      : auth.session.role === "ADMIN" || auth.session.role === "GOVERNANCE_OFFICE"
        ? ((rawAutonomy as AutonomyLevel) || AutonomyLevel.ASSISTIVE)
        : AutonomyLevel.ASSISTIVE;
    const dataSensitivity = (r.dataSensitivity?.trim().toUpperCase() || existing?.dataSensitivity || "INTERNAL") as DataSensitivity;
    const sourcingType = (r.sourcingType?.trim().toUpperCase() || existing?.sourcingType || "IN_HOUSE") as SourcingType;

    if (!VALID_TYPES.has(assetType)) {
      errors.push({ row: rowNum, message: `Invalid assetType: ${assetType}` });
      return;
    }
    if (!VALID_SENSITIVITY.has(dataSensitivity)) {
      errors.push({ row: rowNum, message: `Invalid dataSensitivity: ${dataSensitivity}` });
      return;
    }
    if (!VALID_SOURCING.has(sourcingType)) {
      errors.push({ row: rowNum, message: `Invalid sourcingType: ${sourcingType}` });
      return;
    }

    const hasOwnerCol = Boolean(r.ownerEmail?.trim());
    const hasOverseerCol = Boolean(r.overseerEmail?.trim());
    const hasEscalationCol = Boolean(r.escalationPath?.trim());
    const hasVendorCol = Boolean(r.vendorName?.trim());
    const hasDescriptionCol = Boolean(r.description?.trim());
    const hasCountryCol = Boolean(r.country?.trim());
    const hasJurisdictionsCol = Boolean(r.jurisdictions?.trim());
    const hasIsAgentCol = Boolean(r.isAgent?.trim());

    validRows.push({
      assetCode,
      name,
      description: r.description?.trim() || existing?.description || name,
      assetType,
      businessUnitId: bu.id,
      country: r.country?.trim() || existing?.country || bu.country,
      ownerId: hasOwnerCol ? userByEmail.get(r.ownerEmail.trim().toLowerCase()) ?? existing?.ownerId ?? null : existing?.ownerId ?? null,
      overseerId: hasOverseerCol ? userByEmail.get(r.overseerEmail.trim().toLowerCase()) ?? existing?.overseerId ?? null : existing?.overseerId ?? null,
      escalationPath: hasEscalationCol ? r.escalationPath.trim() : existing?.escalationPath ?? null,
      lifecycleStage,
      autonomyLevel,
      dataSensitivity,
      jurisdictions: hasJurisdictionsCol
        ? r.jurisdictions.split(";").map((s) => s.trim()).filter(Boolean)
        : existing?.jurisdictions ?? [bu.country],
      sourcingType,
      vendorName: sourcingType === "VENDOR" ? (hasVendorCol ? r.vendorName.trim() : existing?.vendorName ?? null) : null,
      isAgent: hasIsAgentCol ? r.isAgent.trim().toLowerCase() === "true" : existing?.isAgent ?? false,
      hasOwnerCol,
      hasOverseerCol,
      hasEscalationCol,
      hasVendorCol,
      hasDescriptionCol,
      hasCountryCol,
      hasJurisdictionsCol,
      hasIsAgentCol,
    });
  });

  if (dryRun) {
    return NextResponse.json({
      dryRun: true,
      totalRows: rows.length,
      validCount: validRows.length,
      errors,
      preview: validRows.slice(0, 10),
    });
  }

  if (errors.length > 0) {
    return NextResponse.json({ error: "CSV contains validation errors.", errors }, { status: 400 });
  }

  const importedCount = await prisma.$transaction(async (tx) => {
    for (const item of validRows) {
      const existing = existingByCode.get(item.assetCode);
      if (existing) {
        await tx.aIAsset.update({
          where: { assetCode: item.assetCode },
          data: {
            name: item.name,
            ...(item.hasDescriptionCol ? { description: item.description } : {}),
            assetType: item.assetType,
            businessUnitId: item.businessUnitId,
            ...(item.hasCountryCol ? { country: item.country } : {}),
            ...(item.hasOwnerCol ? { ownerId: item.ownerId } : {}),
            ...(item.hasOverseerCol ? { overseerId: item.overseerId } : {}),
            ...(item.hasEscalationCol ? { escalationPath: item.escalationPath } : {}),
            dataSensitivity: item.dataSensitivity,
            ...(item.hasJurisdictionsCol ? { jurisdictions: item.jurisdictions } : {}),
            sourcingType: item.sourcingType,
            ...(item.hasVendorCol ? { vendorName: item.vendorName } : {}),
            ...(item.hasIsAgentCol ? { isAgent: item.isAgent } : {}),
          },
        });
      } else {
        await tx.aIAsset.create({
          data: {
            assetCode: item.assetCode,
            name: item.name,
            description: item.description,
            assetType: item.assetType,
            businessUnitId: item.businessUnitId,
            country: item.country,
            ownerId: item.ownerId,
            overseerId: item.overseerId,
            escalationPath: item.escalationPath,
            lifecycleStage: item.lifecycleStage,
            autonomyLevel: item.autonomyLevel,
            dataSensitivity: item.dataSensitivity,
            jurisdictions: item.jurisdictions,
            sourcingType: item.sourcingType,
            vendorName: item.vendorName,
            isAgent: item.isAgent,
          },
        });
      }
    }
    await writeAuditLog(tx, {
      actorId: auth.session.id,
      actorEmail: auth.session.email,
      action: "IMPORT_ASSETS_CSV",
      entityType: "AI_ASSET",
      entityId: "BULK_IMPORT",
      afterState: { importedCount: validRows.length },
    });
    return validRows.length;
  });

  return NextResponse.json({ importedCount });
}
