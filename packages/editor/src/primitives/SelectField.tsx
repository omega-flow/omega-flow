import React from "react";
import { Field } from "./Field";

export interface SelectOption {
  value: string;
  label: string;
  /**
   * Optional group heading. When any option carries one, the field renders
   * `<optgroup>`s in first-seen order; options without a group are listed
   * before the first group.
   */
  group?: string;
}

export interface SelectFieldProps {
  label: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  placeholder?: string;
  disabled?: boolean;
  error?: string;
  hint?: string;
}

const selectStyle: React.CSSProperties = {
  padding: "var(--of-field-padding, 8px 10px)",
  borderRadius: "var(--of-field-radius, 6px)",
  border: "1px solid var(--of-field-border, #D1D5DB)",
  fontSize: "var(--of-field-font-size, 13px)",
  outline: "none",
  transition: "border-color var(--of-transition-fast, 0.15s)",
  backgroundColor: "var(--of-field-bg, #fff)",
  color: "var(--of-color-text-primary, #111827)",
  cursor: "pointer",
};

function renderOption(option: SelectOption) {
  return (
    <option key={option.value} value={option.value}>
      {option.label}
    </option>
  );
}

/**
 * Bucket options by their `group`, preserving first-seen order. Ungrouped
 * options keep the `undefined` bucket, which renders bare (no optgroup).
 */
function groupOptions(
  options: SelectOption[]
): [string | undefined, SelectOption[]][] {
  const buckets = new Map<string | undefined, SelectOption[]>();
  for (const option of options) {
    const existing = buckets.get(option.group);
    if (existing) {
      existing.push(option);
    } else {
      buckets.set(option.group, [option]);
    }
  }
  return [...buckets.entries()];
}

/**
 * Select dropdown field with label. Options may be grouped — see
 * {@link SelectOption.group}.
 */
export function SelectField({
  label,
  value,
  options,
  onChange,
  placeholder,
  disabled,
  error,
  hint,
}: SelectFieldProps) {
  return (
    <Field label={label} error={error} hint={hint}>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        style={{
          ...selectStyle,
          borderColor: error
            ? "var(--of-field-border-error, #DC2626)"
            : "var(--of-field-border, #D1D5DB)",
          backgroundColor: disabled
            ? "var(--of-color-bg-disabled, #F3F4F6)"
            : "var(--of-field-bg, #fff)",
        }}
        onFocus={(e) => {
          if (!error)
            e.target.style.borderColor = "var(--of-field-border-focus, #3B82F6)";
        }}
        onBlur={(e) => {
          if (!error)
            e.target.style.borderColor = "var(--of-field-border, #D1D5DB)";
        }}
      >
        {placeholder && (
          <option value="" disabled>
            {placeholder}
          </option>
        )}
        {groupOptions(options).map(([group, groupOptions]) =>
          group === undefined ? (
            groupOptions.map(renderOption)
          ) : (
            <optgroup key={group} label={group}>
              {groupOptions.map(renderOption)}
            </optgroup>
          )
        )}
      </select>
    </Field>
  );
}
