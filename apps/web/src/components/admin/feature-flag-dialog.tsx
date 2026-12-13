import type { FeatureFlagSnapshot } from "@northwind/api/feature-flags";
import {
  DEFAULT_FEATURE_FLAG_RULES,
  defaultValuesForFlagType,
  FEATURE_FLAG_REASON_MAX_LENGTH,
  featureFlagCreateInputSchema,
  featureFlagUpdateInputSchema,
  type FeatureFlagPlan,
  type FeatureFlagPlatform,
  type FeatureFlagValueType,
} from "@northwind/env/feature-flags";
import { Button } from "@northwind/ui/components/button";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@northwind/ui/components/dialog";
import { Input } from "@northwind/ui/components/input";
import { Label } from "@northwind/ui/components/label";
import { Switch } from "@northwind/ui/components/switch";
import { Textarea } from "@northwind/ui/components/textarea";
import { useMutation } from "@tanstack/react-query";
import { LoaderCircle } from "lucide-react";
import { type FormEvent, useState } from "react";

import { FeatureFlagChanges } from "./feature-flag-changes";
import { useTRPC, useTRPCClient } from "@/utils/trpc";

export type FeatureFlagDialogAction =
  | { type: "create" }
  | { type: "edit"; flag: FeatureFlagSnapshot };

function formatValueForInput(valueType: FeatureFlagValueType, value: unknown): string {
  if (valueType === "json") {
    try {
      return JSON.stringify(value ?? {}, null, 2);
    } catch {
      return "{}";
    }
  }
  return value == null ? "" : String(value);
}

function parseValueFromInput(
  valueType: FeatureFlagValueType,
  raw: string,
): { ok: true; value: unknown } | { ok: false; message: string } {
  switch (valueType) {
    case "boolean":
      return { ok: true, value: raw === "true" };
    case "string":
      return { ok: true, value: raw };
    case "number": {
      if (raw.trim() === "") return { ok: false, message: "Enter a number." };
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) return { ok: false, message: "Enter a valid finite number." };
      return { ok: true, value: parsed };
    }
    case "json": {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return { ok: false, message: "Enter a JSON object (e.g. {\"variant\":\"a\"})." };
        }
        return { ok: true, value: parsed };
      } catch {
        return { ok: false, message: "Enter valid JSON." };
      }
    }
  }
}

function parseUserIdList(raw: string): string[] {
  return [...new Set(raw.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean))];
}

export function FeatureFlagDialog({
  action,
  onSaved,
  onClose,
  restoreFocus,
}: {
  action: FeatureFlagDialogAction;
  onSaved: (message: string) => Promise<void>;
  onClose: () => void;
  restoreFocus: () => HTMLElement | null;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const [existing, setBaseline] = useState(action.type === "edit" ? action.flag : null);
  const [conflict, setConflict] = useState<FeatureFlagSnapshot | null>(null);
  const initialType: FeatureFlagValueType = existing?.valueType ?? "boolean";
  const defaults = defaultValuesForFlagType(initialType);

  const [open, setOpen] = useState(true);
  const [key, setKey] = useState(existing?.key ?? "");
  const [name, setName] = useState(existing?.name ?? "");
  const [description, setDescription] = useState(existing?.description ?? "");
  const [valueType, setValueType] = useState<FeatureFlagValueType>(initialType);
  const [enabled, setEnabled] = useState(existing?.enabled ?? false);
  const [onValueText, setOnValueText] = useState(
    formatValueForInput(initialType, existing ? existing.onValue : defaults.onValue),
  );
  const [offValueText, setOffValueText] = useState(
    formatValueForInput(initialType, existing ? existing.offValue : defaults.offValue),
  );
  const [rolloutPercentage, setRolloutPercentage] = useState(
    String(existing?.rules.rolloutPercentage ?? DEFAULT_FEATURE_FLAG_RULES.rolloutPercentage),
  );
  const [allowedPlans, setAllowedPlans] = useState<FeatureFlagPlan[]>(
    existing?.rules.allowedPlans ?? [],
  );
  const [allowedPlatforms, setAllowedPlatforms] = useState<FeatureFlagPlatform[]>(
    existing?.rules.allowedPlatforms ?? [],
  );
  const [minAppVersion, setMinAppVersion] = useState(existing?.rules.minAppVersion ?? "");
  const [allowUserIdsText, setAllowUserIdsText] = useState(
    existing?.rules.allowUserIds.join("\n") ?? "",
  );
  const [denyUserIdsText, setDenyUserIdsText] = useState(
    existing?.rules.denyUserIds.join("\n") ?? "",
  );
  const [reason, setReason] = useState("");
  const [clientError, setClientError] = useState<string | null>(null);

  const createMutation = useMutation(
    trpc.featureFlags.create.mutationOptions({
      onSuccess: async () => {
        await onSaved("Feature flag created.");
        setOpen(false);
      },
      onError: (error) => setClientError(error.message),
    }),
  );

  const updateMutation = useMutation(
    trpc.featureFlags.update.mutationOptions({
      onSuccess: async () => {
        await onSaved("Feature flag updated.");
        setOpen(false);
      },
      onError: async (error) => {
        if (!existing || error.data?.code !== "CONFLICT") return setClientError(error.message);
        try {
          const current = await client.featureFlags.get.query({ key: existing.key });
          setConflict(current);
          setClientError(null);
        } catch {
          setClientError("Your draft is intact. Could not load the latest revision. Try again.");
        }
      },
    }),
  );

  const pending = createMutation.isPending || updateMutation.isPending;

  const handleTypeChange = (nextType: FeatureFlagValueType) => {
    setValueType(nextType);
    const nextDefaults = defaultValuesForFlagType(nextType);
    setOnValueText(formatValueForInput(nextType, nextDefaults.onValue));
    setOffValueText(formatValueForInput(nextType, nextDefaults.offValue));
    setClientError(null);
  };

  const toggleItem = <T extends string>(list: T[], item: T, setList: (next: T[]) => void) => {
    setList(list.includes(item) ? list.filter((value) => value !== item) : [...list, item]);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (pending || conflict) return;
    setClientError(null);

    const parsedOn = parseValueFromInput(valueType, onValueText);
    if (!parsedOn.ok) {
      setClientError(`Enabled value: ${parsedOn.message}`);
      return;
    }
    const parsedOff = parseValueFromInput(valueType, offValueText);
    if (!parsedOff.ok) {
      setClientError(`Disabled value: ${parsedOff.message}`);
      return;
    }
    const rolloutNum = Number(rolloutPercentage);
    if (!Number.isInteger(rolloutNum) || rolloutNum < 0 || rolloutNum > 100) {
      setClientError("Rollout percentage must be a whole number between 0 and 100.");
      return;
    }

    const basePayload = {
      key: key.trim(),
      name: name.trim(),
      description: description.trim(),
      valueType,
      enabled,
      onValue: parsedOn.value,
      offValue: parsedOff.value,
      rules: {
        allowUserIds: parseUserIdList(allowUserIdsText),
        denyUserIds: parseUserIdList(denyUserIdsText),
        allowedPlans,
        allowedPlatforms,
        minAppVersion: minAppVersion.trim() || null,
        rolloutPercentage: rolloutNum,
      },
      ...(reason.trim() ? { reason: reason.trim() } : {}),
    };

    if (existing) {
      const checked = featureFlagUpdateInputSchema.safeParse({
        ...basePayload,
        expectedRevision: existing.revision,
      });
      if (!checked.success) {
        setClientError(checked.error.issues[0]!.message);
        return;
      }
      updateMutation.mutate(checked.data);
    } else {
      const checked = featureFlagCreateInputSchema.safeParse(basePayload);
      if (!checked.success) {
        setClientError(checked.error.issues[0]!.message);
        return;
      }
      createMutation.mutate(checked.data);
    }
  };

  return (
    <Dialog
      open={open}
      disablePointerDismissal
      onOpenChange={(nextOpen) => {
        if (!pending) setOpen(nextOpen);
      }}
      onOpenChangeComplete={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <DialogContent finalFocus={restoreFocus} className="max-w-2xl">
        <DialogTitle className="text-xl font-semibold tracking-tight">
          {existing ? `Edit ${existing.key}` : "Create feature flag"}
        </DialogTitle>
        <DialogDescription className="mt-1 text-sm text-muted-foreground">
          Evaluated server-side through OpenFeature. Targeting rules and allowlists never leave the server.
        </DialogDescription>

        <form onSubmit={handleSubmit} className="mt-5 space-y-5" aria-busy={pending}>
          <fieldset disabled={pending} className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="ff-key">Flag key</Label>
                <Input
                  id="ff-key"
                  required
                  disabled={Boolean(existing)}
                  value={key}
                  onChange={(event) => setKey(event.target.value)}
                  placeholder="assistant.voice_mode"
                  className="font-mono text-sm"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="ff-name">Display name</Label>
                <Input
                  id="ff-name"
                  required
                  maxLength={120}
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder="Voice Mode"
                />
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ff-description">Description</Label>
              <Input
                id="ff-description"
                maxLength={500}
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder="Controls access to voice input in the assistant."
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-border bg-muted/20 p-4">
              <div>
                <p className="text-sm font-medium">Master kill-switch</p>
                <p className="text-xs text-muted-foreground">
                  {existing?.archived
                    ? "This flag is archived. Restore it before enabling it."
                    : "When off, every caller immediately receives the disabled value regardless of rules."}
                </p>
              </div>
              <Switch
                aria-label="Master kill-switch"
                checked={enabled}
                disabled={existing?.archived}
                onCheckedChange={(checked) => setEnabled(checked)}
              />
            </div>

            <div className="grid gap-4 sm:grid-cols-3">
              <div className="space-y-1.5">
                <Label htmlFor="ff-type">Value type</Label>
                <select
                  id="ff-type"
                  value={valueType}
                  onChange={(event) =>
                    handleTypeChange(event.target.value as FeatureFlagValueType)
                  }
                  className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                >
                  <option value="boolean">Boolean</option>
                  <option value="string">String</option>
                  <option value="number">Number</option>
                  <option value="json">JSON object</option>
                </select>
              </div>

              {valueType === "boolean" ? (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="ff-on-bool">Enabled value</Label>
                    <select
                      id="ff-on-bool"
                      value={onValueText}
                      onChange={(event) => setOnValueText(event.target.value)}
                      className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm"
                    >
                      <option value="true">true</option>
                      <option value="false">false</option>
                    </select>
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ff-off-bool">Disabled value</Label>
                    <select
                      id="ff-off-bool"
                      value={offValueText}
                      onChange={(event) => setOffValueText(event.target.value)}
                      className="h-11 w-full rounded-xl border border-input bg-background px-3 text-sm"
                    >
                      <option value="false">false</option>
                      <option value="true">true</option>
                    </select>
                  </div>
                </>
              ) : valueType === "json" ? (
                <div className="grid gap-3 sm:col-span-2 sm:grid-cols-2">
                  <div className="space-y-1.5">
                    <Label htmlFor="ff-on-json">Enabled JSON</Label>
                    <Textarea
                      id="ff-on-json"
                      rows={3}
                      value={onValueText}
                      onChange={(event) => setOnValueText(event.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ff-off-json">Disabled JSON</Label>
                    <Textarea
                      id="ff-off-json"
                      rows={3}
                      value={offValueText}
                      onChange={(event) => setOffValueText(event.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>
                </div>
              ) : (
                <>
                  <div className="space-y-1.5">
                    <Label htmlFor="ff-on-val">Enabled value</Label>
                    <Input
                      id="ff-on-val"
                      type={valueType === "number" ? "number" : "text"}
                      value={onValueText}
                      onChange={(event) => setOnValueText(event.target.value)}
                    />
                  </div>
                  <div className="space-y-1.5">
                    <Label htmlFor="ff-off-val">Disabled value</Label>
                    <Input
                      id="ff-off-val"
                      type={valueType === "number" ? "number" : "text"}
                      value={offValueText}
                      onChange={(event) => setOffValueText(event.target.value)}
                    />
                  </div>
                </>
              )}
            </div>

            <div className="space-y-4 rounded-xl border border-border p-4">
              <p className="text-sm font-semibold">Targeting rules</p>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="ff-rollout">Rollout percentage (0–100%)</Label>
                  <div className="flex items-center gap-3">
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={1}
                      aria-label="Rollout slider"
                      value={Number(rolloutPercentage) || 0}
                      onChange={(event) => setRolloutPercentage(event.target.value)}
                      className="flex-1 accent-primary"
                    />
                    <Input
                      id="ff-rollout"
                      type="number"
                      min={0}
                      max={100}
                      step={1}
                      value={rolloutPercentage}
                      onChange={(event) => setRolloutPercentage(event.target.value)}
                      className="w-20 tabular-nums"
                    />
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor="ff-min-version">Minimum app version (optional)</Label>
                  <Input
                    id="ff-min-version"
                    value={minAppVersion}
                    onChange={(event) => setMinAppVersion(event.target.value)}
                    placeholder="1.2.0"
                    className="font-mono text-sm"
                  />
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    Allowed plans (empty = all)
                  </p>
                  <div className="flex flex-wrap gap-3 text-sm">
                    {(["free", "pro"] as const).map((plan) => (
                      <label key={plan} className="flex cursor-pointer items-center gap-2 capitalize">
                        <input
                          type="checkbox"
                          className="size-4 accent-primary"
                          checked={allowedPlans.includes(plan)}
                          onChange={() => toggleItem(allowedPlans, plan, setAllowedPlans)}
                        />
                        {plan}
                      </label>
                    ))}
                  </div>
                </div>

                <div className="space-y-2">
                  <p className="text-xs font-medium text-muted-foreground">
                    Allowed platforms (empty = all)
                  </p>
                  <div className="flex flex-wrap gap-3 text-sm">
                    {(["web", "ios", "api"] as const).map((platform) => (
                      <label key={platform} className="flex cursor-pointer items-center gap-2 uppercase">
                        <input
                          type="checkbox"
                          className="size-4 accent-primary"
                          checked={allowedPlatforms.includes(platform)}
                          onChange={() =>
                            toggleItem(allowedPlatforms, platform, setAllowedPlatforms)
                          }
                        />
                        {platform}
                      </label>
                    ))}
                  </div>
                </div>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="ff-allow-users">Allow user IDs (one per line or comma)</Label>
                  <Textarea
                    id="ff-allow-users"
                    rows={2}
                    value={allowUserIdsText}
                    onChange={(event) => setAllowUserIdsText(event.target.value)}
                    placeholder="user_abc123"
                    className="font-mono text-xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="ff-deny-users">Deny user IDs (overrides allowlist)</Label>
                  <Textarea
                    id="ff-deny-users"
                    rows={2}
                    value={denyUserIdsText}
                    onChange={(event) => setDenyUserIdsText(event.target.value)}
                    placeholder="user_xyz789"
                    className="font-mono text-xs"
                  />
                </div>
              </div>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor="ff-reason">Change note (optional, recorded in audit log)</Label>
              <Input
                id="ff-reason"
                maxLength={FEATURE_FLAG_REASON_MAX_LENGTH}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
                placeholder="Enable 25% beta rollout for Pro users"
              />
            </div>
          </fieldset>

          {existing && conflict && (
            <div className="rounded-xl border p-4 text-sm">
              <p role="alert" className="font-medium">Revision {conflict.revision} was saved while you were editing. Your draft is intact.</p>
              <p className="mt-1 text-muted-foreground">
                Review changes since revision {existing.revision}. Saving your full draft will replace these values.
              </p>
              {conflict.archived && <p className="mt-2">Keeping this draft will leave the archived flag disabled.</p>}
              <FeatureFlagChanges before={existing} after={conflict} />
              <Button type="button" variant="outline" className="mt-3" onClick={() => {
                if (conflict.archived) setEnabled(false);
                setBaseline(conflict);
                setConflict(null);
              }}>Keep draft against revision {conflict.revision}</Button>
            </div>
          )}
          {clientError ? (
            <p role="alert" className="rounded-xl bg-destructive/10 p-3 text-sm text-destructive">
              {clientError}
            </p>
          ) : null}

          <div className="flex justify-end gap-2 pt-2">
            <DialogClose render={<Button variant="outline" />} disabled={pending}>
              Cancel
            </DialogClose>
            <Button type="submit" disabled={pending || !!conflict}>
              {pending ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
              {pending ? "Saving…" : existing ? "Save changes" : "Create flag"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
