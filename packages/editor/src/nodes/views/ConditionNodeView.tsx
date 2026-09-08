import React from "react";
import type { NodeProps } from "@xyflow/react";
import { BaseNodeView } from "./BaseNodeView";
import { useTranslation } from "../../i18n";
import { countConditionRules } from "../../utils/conditions";
import {
  conditionSourceHandles,
  defaultTargetHandles,
  resolveHandleLabels,
} from "../handles";

const CONDITION_COLOR = "var(--of-node-condition-color, #FF9800)";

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
      sourceHandles={resolveHandleLabels(conditionSourceHandles, t)}
      targetHandles={defaultTargetHandles}
    >
      {ruleLabel ?? <em>{t("nodes.condition.noRules")}</em>}
    </BaseNodeView>
  );
}
