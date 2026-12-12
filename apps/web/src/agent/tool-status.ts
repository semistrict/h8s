// Shared by the audit trail and chat. Several integration tools return a
// structured application error even when the RPC itself completed normally.
export function toolFailed(value: unknown) {
  if (!value || typeof value !== "object") return false;
  const result = value as Record<string, unknown>;
  return !!(result.error || result.inspectionFailed || result.ok === false || result.started === false);
}

export function failedOutput(parts?: readonly { type: string; text?: string }[]) {
  const part = parts?.[0];
  if (part?.type !== "text" || !part.text?.startsWith("{")) return false;
  try {
    return toolFailed(JSON.parse(part.text));
  } catch {
    return false;
  }
}

export type ToolSummary = {
  name: string;
  status: "running" | "done" | "failed" | "interrupted";
  durationMs?: number;
  provider?: string;
  nested?: boolean;
};

export function integrationProvider(value: unknown) {
  return value === "cloudflare" || value === "google" || value === "github" ? value : undefined;
}
