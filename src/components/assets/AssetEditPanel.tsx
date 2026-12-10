"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input, Select, Textarea } from "@/components/ui/input";
import { formatEnumLabel } from "@/lib/utils";

interface BusinessUnitOption {
  id: string;
  code: string;
  name: string;
  country: string;
}

interface UserOption {
  id: string;
  name: string;
}

interface EditableAsset {
  id: string;
  assetCode: string;
  name: string;
  description: string;
  assetType: string;
  businessUnitId: string;
  country: string;
  ownerId: string | null;
  overseerId: string | null;
  escalationPath: string | null;
  lifecycleStage: string;
  autonomyLevel: string;
  dataSensitivity: string;
  jurisdictions: string[];
  sourcingType: string;
  vendorName: string | null;
  isAgent: boolean;
}

export function AssetEditPanel({
  asset,
  businessUnits,
  users,
  canEditRestrictedFields,
  initialOpen = false,
}: {
  asset: EditableAsset;
  businessUnits: BusinessUnitOption[];
  users: UserOption[];
  canEditRestrictedFields: boolean;
  initialOpen?: boolean;
}) {
  const router = useRouter();
  const [open, setOpen] = useState(initialOpen);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  const [form, setForm] = useState({
    name: asset.name,
    description: asset.description,
    assetType: asset.assetType,
    businessUnitId: asset.businessUnitId,
    country: asset.country,
    jurisdictionsText: asset.jurisdictions.join(", "),
    ownerId: asset.ownerId || "",
    overseerId: asset.overseerId || "",
    escalationPath: asset.escalationPath || "",
    dataSensitivity: asset.dataSensitivity,
    sourcingType: asset.sourcingType,
    vendorName: asset.vendorName || "",
    isAgent: asset.isAgent,
    markRolesReviewed: false,
  });

  useEffect(() => {
    setOpen(initialOpen);
  }, [initialOpen]);

  useEffect(() => {
    setForm({
      name: asset.name,
      description: asset.description,
      assetType: asset.assetType,
      businessUnitId: asset.businessUnitId,
      country: asset.country,
      jurisdictionsText: asset.jurisdictions.join(", "),
      ownerId: asset.ownerId || "",
      overseerId: asset.overseerId || "",
      escalationPath: asset.escalationPath || "",
      dataSensitivity: asset.dataSensitivity,
      sourcingType: asset.sourcingType,
      vendorName: asset.vendorName || "",
      isAgent: asset.isAgent,
      markRolesReviewed: false,
    });
  }, [asset]);

  function handleClose() {
    setError(null);
    setOpen(false);
    router.replace(`/assets/${asset.id}`);
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    setSuccess(null);

    if (form.ownerId && form.overseerId && form.ownerId === form.overseerId) {
      setError("The Accountable Owner and Human Overseer must be distinct individuals.");
      return;
    }

    const jurisdictions = form.jurisdictionsText
      .split(",")
      .map((j) => j.trim())
      .filter(Boolean);

    const payload: Record<string, unknown> = {
      name: form.name.trim(),
      description: form.description.trim(),
      assetType: form.assetType,
      country: form.country.trim(),
      jurisdictions: jurisdictions.length > 0 ? jurisdictions : [form.country.trim()],
      escalationPath: form.escalationPath.trim() || null,
      sourcingType: form.sourcingType,
      vendorName: form.sourcingType === "VENDOR" ? form.vendorName.trim() || null : null,
    };

    if (canEditRestrictedFields) {
      payload.businessUnitId = form.businessUnitId;
      payload.ownerId = form.ownerId || null;
      payload.overseerId = form.overseerId || null;
      payload.dataSensitivity = form.dataSensitivity;
      payload.isAgent = form.isAgent;
    }

    if (form.markRolesReviewed) {
      payload.rolesLastReviewedAt = new Date().toISOString();
    }

    setSaving(true);
    try {
      const res = await fetch(`/api/assets/${asset.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || "Failed to update AI asset.");
        return;
      }
      setSuccess(`Updated ${asset.assetCode} successfully.`);
      setOpen(false);
      router.replace(`/assets/${asset.id}`);
      router.refresh();
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-3">
      {success && (
        <div className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/60 dark:text-emerald-300">
          {success}
        </div>
      )}

      {open && (
        <Card className="border-primary/40">
          <CardHeader>
            <CardTitle>Edit AI Asset ({asset.assetCode})</CardTitle>
            <CardDescription>
              Update asset details, business unit, accountable owner, overseer, and escalation path.
              Lifecycle Stage ({formatEnumLabel(asset.lifecycleStage)}) and Autonomy Level (
              {formatEnumLabel(asset.autonomyLevel)}) are governed by Stage-Gate Requests below.
            </CardDescription>
          </CardHeader>
          <CardContent>
            {error && (
              <div className="mb-4 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800 dark:border-red-900 dark:bg-red-950/60 dark:text-red-300">
                {error}
              </div>
            )}
            {!canEditRestrictedFields && (
              <div className="mb-4 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/60 dark:text-amber-300">
                Business Unit, Accountable Owner, Human Overseer, Data Sensitivity, and AI Agent flag can only be changed by Governance Office or Administrator.
              </div>
            )}

            <form onSubmit={handleSubmit} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div>
                  <label className="text-xs font-medium block mb-1">Asset Name</label>
                  <Input
                    required
                    minLength={2}
                    value={form.name}
                    onChange={(e) => setForm({ ...form, name: e.target.value })}
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Asset Type</label>
                  <Select
                    value={form.assetType}
                    onChange={(e) => setForm({ ...form, assetType: e.target.value })}
                  >
                    <option value="COPILOT">Copilot</option>
                    <option value="MODEL">Model</option>
                    <option value="RAG_ASSISTANT">RAG Assistant</option>
                    <option value="AUTONOMOUS_AGENT">Autonomous Agent</option>
                    <option value="VENDOR_FEATURE">Vendor Feature</option>
                    <option value="OTHER">Other</option>
                  </Select>
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Business Unit</label>
                  <Select
                    disabled={!canEditRestrictedFields}
                    value={form.businessUnitId}
                    onChange={(e) => {
                      const bu = businessUnits.find((b) => b.id === e.target.value);
                      setForm({
                        ...form,
                        businessUnitId: e.target.value,
                        country: bu?.country || form.country,
                      });
                    }}
                  >
                    {businessUnits.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name} ({b.country})
                      </option>
                    ))}
                  </Select>
                </div>

                <div>
                  <label className="text-xs font-medium block mb-1">Country</label>
                  <Input
                    required
                    minLength={2}
                    value={form.country}
                    onChange={(e) => setForm({ ...form, country: e.target.value })}
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Jurisdictions (comma-separated)</label>
                  <Input
                    value={form.jurisdictionsText}
                    onChange={(e) => setForm({ ...form, jurisdictionsText: e.target.value })}
                    placeholder="e.g. Singapore, Malaysia"
                  />
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Data Sensitivity</label>
                  <Select
                    disabled={!canEditRestrictedFields}
                    value={form.dataSensitivity}
                    onChange={(e) => setForm({ ...form, dataSensitivity: e.target.value })}
                  >
                    <option value="PUBLIC">Public</option>
                    <option value="INTERNAL">Internal</option>
                    <option value="CONFIDENTIAL">Confidential</option>
                    <option value="RESTRICTED">Restricted</option>
                  </Select>
                </div>

                <div>
                  <label className="text-xs font-medium block mb-1">Accountable Owner</label>
                  <Select
                    disabled={!canEditRestrictedFields}
                    value={form.ownerId}
                    onChange={(e) => setForm({ ...form, ownerId: e.target.value })}
                  >
                    <option value="">Unassigned</option>
                    {users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Human Overseer</label>
                  <Select
                    disabled={!canEditRestrictedFields}
                    value={form.overseerId}
                    onChange={(e) => setForm({ ...form, overseerId: e.target.value })}
                  >
                    <option value="">Unassigned</option>
                    {users.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.name}
                      </option>
                    ))}
                  </Select>
                </div>
                <div>
                  <label className="text-xs font-medium block mb-1">Sourcing</label>
                  <Select
                    value={form.sourcingType}
                    onChange={(e) => setForm({ ...form, sourcingType: e.target.value })}
                  >
                    <option value="IN_HOUSE">In-house</option>
                    <option value="VENDOR">Vendor</option>
                  </Select>
                </div>
              </div>

              {form.sourcingType === "VENDOR" && (
                <div>
                  <label className="text-xs font-medium block mb-1">Vendor Name</label>
                  <Input
                    value={form.vendorName}
                    onChange={(e) => setForm({ ...form, vendorName: e.target.value })}
                    placeholder="e.g. Helios AI Systems"
                  />
                </div>
              )}

              <div>
                <label className="text-xs font-medium block mb-1">Escalation Path</label>
                <Input
                  value={form.escalationPath}
                  onChange={(e) => setForm({ ...form, escalationPath: e.target.value })}
                  placeholder="e.g. Human Overseer -> BU Risk Lead -> Governance Office"
                />
              </div>

              <div>
                <label className="text-xs font-medium block mb-1">Description &amp; Intended Scope</label>
                <Textarea
                  required
                  minLength={4}
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-4">
                  <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!canEditRestrictedFields}
                      checked={form.isAgent}
                      onChange={(e) => setForm({ ...form, isAgent: e.target.checked })}
                      className="rounded border-border"
                    />
                    <span>Flag as AI Agent</span>
                  </label>
                  <label className="inline-flex items-center gap-2 text-xs font-medium cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.markRolesReviewed}
                      onChange={(e) => setForm({ ...form, markRolesReviewed: e.target.checked })}
                      className="rounded border-border"
                    />
                    <span>Mark roles reviewed today</span>
                  </label>
                </div>

                <div className="flex gap-2">
                  <Button type="button" variant="outline" size="sm" onClick={handleClose} disabled={saving}>
                    Cancel
                  </Button>
                  <Button type="submit" size="sm" disabled={saving}>
                    {saving ? "Saving..." : "Save Changes"}
                  </Button>
                </div>
              </div>
            </form>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
