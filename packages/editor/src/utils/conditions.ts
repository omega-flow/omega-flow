import type { Conditions } from "@omega-flow/types";

/**
 * Number of leaf rules in a condition node's `data.conditions`, for the
 * canvas summary. Reads the shared `Conditions` format (`groups[].conditions`)
 * and, for workflows saved before it, the legacy `{ all, any }` shape.
 */
export function countConditionRules(conditions: unknown): number {
  if (conditions === null || typeof conditions !== "object") {
    return 0;
  }
  const { groups } = conditions as Partial<Conditions>;
  if (Array.isArray(groups)) {
    return groups.reduce(
      (total, group) =>
        total + (Array.isArray(group?.conditions) ? group.conditions.length : 0),
      0
    );
  }
  const legacy = conditions as { all?: unknown; any?: unknown };
  return (
    (Array.isArray(legacy.all) ? legacy.all.length : 0) +
    (Array.isArray(legacy.any) ? legacy.any.length : 0)
  );
}
