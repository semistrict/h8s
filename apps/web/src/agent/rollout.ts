export function rolloutId(input: unknown) {
  if (typeof input !== "string" || !input.trim() || input.length > 180 ||
      ["undefined", "null"].includes(input.trim().toLowerCase())) {
    throw new Error("Use the rollout ID from the deployment request.");
  }
  return input.trim();
}
