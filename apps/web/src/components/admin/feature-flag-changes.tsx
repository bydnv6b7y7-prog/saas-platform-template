const labels = {
  name: "Name", description: "Description", enabled: "Enabled", archived: "Archived",
  valueType: "Value type", onValue: "Enabled value", offValue: "Disabled value",
  rules: "Targeting rules",
};

/** Both the conflict view and the history drawer compare the same editable fields. */
export function FeatureFlagChanges({ before, after }: { before: unknown; after: unknown }) {
  const read = (value: unknown, key: string) => value && typeof value === "object" && key in value
    ? JSON.stringify((value as Record<string, unknown>)[key], null, 2) : undefined;
  const changes = Object.entries(labels).flatMap(([key, label]) => {
    const previous = read(before, key);
    const next = read(after, key);
    return previous === next ? [] : [{ label, previous, next }];
  });
  return (
    <dl className="mt-3 grid gap-3 rounded-lg bg-muted/40 p-3 text-xs">
      {changes.length === 0 && <div><dt>Values</dt><dd>Unchanged</dd></div>}
      {changes.map(({ label, previous, next }) => (
        <div key={label}>
          <dt className="font-semibold">{label}</dt>
          <dd className="mt-1 grid min-w-0 gap-1">
            {previous !== undefined && <div><span className="text-muted-foreground">Before</span>
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all">{previous}</pre></div>}
            <div><span className="text-muted-foreground">After</span>
              <pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all">{next ?? "Removed"}</pre></div>
          </dd>
        </div>
      ))}
    </dl>
  );
}
