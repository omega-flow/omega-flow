import React from "react";
import type { NodeProps } from "@xyflow/react";
import { BaseNodeView } from "./BaseNodeView";
import { useTranslation } from "../../i18n";
import { countConditionRules } from "../../utils/conditions";

const CONDITION_COLOR = "var(--of-node-condition-color, #FF9800)";
const TRUE_HANDLE_COLOR = "var(--of-handle-positive-color, #2E7D32)";
const FALSE_HANDLE_COLOR = "var(--of-handle-negative-color, #C62828)";

export function ConditionNodeView({ id, data, selected }: NodeProps) {
  const t = useTranslation();
  const nodeData = data as Record<string, unknown>;
  const ruleCount = countConditionRules(nodeData.conditions);

  const ruleLabel =
    ruleCount === 0
      ? null
      : ruleCount === 1
        ? t("nodes.condition.ruleCountSingular")
        : t("nodes.condition.ruleCount", { count: String(ruleCount) });

  return (
    <BaseNodeView
      id={id}
      data={nodeData}
      selected={selected}
      label={t("nodes.condition.label")}
      color={CONDITION_COLOR}
      icon="?"
      sourceHandles={[
        { id: "true", label: t("nodes.condition.handleTrue"), color: TRUE_HANDLE_COLOR },
        { id: "false", label: t("nodes.condition.handleFalse"), color: FALSE_HANDLE_COLOR },
      ]}
      targetHandles={[{ id: "input" }]}
    >
      {ruleLabel ?? <em>{t("nodes.condition.noRules")}</em>}
    </BaseNodeView>
  );
}
