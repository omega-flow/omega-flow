import React from "react";
import { useWorkflowEditorContext } from "../context/WorkflowEditorContext";
import { useTranslation } from "../i18n";
import { SelectField, DurationField, FieldGroup } from "../primitives";
import type { OptionsPanelProps } from "../context/types";
import type {
  WorkflowFrequency,
  WorkflowFrequencyType,
} from "@omega-flow/types";

/** Frequency types that take a minimum interval between starts. */
const typesWithInterval: WorkflowFrequencyType[] = ["every_rematch", "every_match"];

const panelStyle: React.CSSProperties = {
  backgroundColor: "var(--of-panel-bg, #fff)",
  borderRadius: "var(--of-panel-radius, 8px)",
  padding: "var(--of-panel-padding, 12px)",
  boxShadow: "var(--of-panel-shadow, 0 2px 8px rgba(0,0,0,0.1))",
  minWidth: "220px",
};

const titleStyle: React.CSSProperties = {
  fontSize: "var(--of-panel-title-size, 12px)",
  fontWeight: "var(--of-font-weight-semibold, 600)" as React.CSSProperties["fontWeight"],
  color: "var(--of-panel-title-color, #374151)",
  marginBottom: "var(--of-spacing-5, 12px)",
  textTransform: "uppercase",
  letterSpacing: "0.5px",
};

const fieldsetStyle: React.CSSProperties = {
  border: "none",
  margin: 0,
  padding: 0,
  minWidth: 0,
};

/**
 * Panel for editing workflow options like frequency.
 */
export function OptionsPanel({
  className,
  showFrequency = true,
  customOptions,
}: OptionsPanelProps) {
  const { options, setOptions, readOnly } = useWorkflowEditorContext();
  const t = useTranslation();

  const frequencyOptions = [
    { value: "one_time", label: t("panels.options.frequencyOneTime") },
    { value: "every_rematch", label: t("panels.options.frequencyEveryRematch") },
    { value: "every_match", label: t("panels.options.frequencyEveryMatch") },
  ];

  const handleFrequencyTypeChange = (type: string) => {
    const newFrequency: WorkflowFrequency = {
      type: type as WorkflowFrequencyType,
    };
    if (type === "every_rematch") {
      newFrequency.interval = options.frequency?.interval ?? 3600;
    } else if (type === "every_match" && options.frequency?.interval) {
      // every_match starts an instance per matching event: no throttle unless
      // one was already set.
      newFrequency.interval = options.frequency.interval;
    }
    setOptions({ ...options, frequency: newFrequency });
  };

  const handleIntervalChange = (ms: number) => {
    if (options.frequency) {
      const intervalInSeconds = Math.round(ms / 1000);
      setOptions({
        ...options,
        frequency: { ...options.frequency, interval: intervalInSeconds },
      });
    }
  };

  return (
    <div style={panelStyle} className={className}>
      <div style={titleStyle}>{t("panels.options.title")}</div>

      <fieldset disabled={readOnly} style={fieldsetStyle}>
      {showFrequency && (
        <FieldGroup label={t("panels.options.frequencyGroup")}>
          <SelectField
            label={t("panels.options.frequencyTypeLabel")}
            value={options.frequency?.type ?? "one_time"}
            options={frequencyOptions}
            onChange={handleFrequencyTypeChange}
            hint={t("panels.options.frequencyTypeHint")}
          />

          {options.frequency &&
            typesWithInterval.includes(options.frequency.type) && (
            <DurationField
              label={t("panels.options.intervalLabel")}
              value={(options.frequency.interval ?? 0) * 1000}
              onChange={handleIntervalChange}
              hint={t("panels.options.intervalHint")}
            />
          )}
        </FieldGroup>
      )}

      {customOptions}
      </fieldset>
    </div>
  );
}
