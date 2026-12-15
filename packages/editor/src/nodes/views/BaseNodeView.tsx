import React from "react";
import {
  Handle,
  Position,
  useNodeConnections,
  type NodeProps,
} from "@xyflow/react";
import type { HandleDefinition } from "../types";
import { useOptionalWorkflowEditorContext } from "../../context/WorkflowEditorContext";
import { resolveBadge } from "../../utils/runPath";
import { useTranslation } from "../../i18n";

export interface BaseNodeViewProps {
  id: string;
  data: Record<string, unknown>;
  selected?: boolean;
  label: string;
  color?: string;
  icon?: React.ReactNode;
  sourceHandles?: HandleDefinition[];
  targetHandles?: HandleDefinition[];
  children?: React.ReactNode;
}

const baseStyle: React.CSSProperties = {
  padding: "var(--of-spacing-4, 10px) 15px",
  borderRadius: "var(--of-radius-lg, 8px)",
  border: "2px solid",
  backgroundColor: "var(--of-node-bg, #fff)",
  minWidth: "150px",
  fontSize: "var(--of-font-size-sm, 12px)",
  fontFamily: "var(--of-font-family-base, system-ui, sans-serif)",
};

const headerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: "var(--of-spacing-2, 6px)",
  fontWeight: "var(--of-font-weight-semibold, 600)" as React.CSSProperties["fontWeight"],
  marginBottom: "var(--of-spacing-1, 4px)",
  color: "var(--of-color-text-primary, #111827)",
};

const contentStyle: React.CSSProperties = {
  color: "var(--of-node-content-color, #666)",
  fontSize: "var(--of-font-size-xs, 11px)",
};

const handleStyle: React.CSSProperties = {
  width: "var(--of-handle-size, 10px)",
  height: "var(--of-handle-size, 10px)",
  borderRadius: "50%",
};

/** Handles are spread evenly across the edge they sit on. */
function handleOffset(index: number, total: number): string {
  return `${((index + 1) / (total + 1)) * 100}%`;
}

const pendingLabelStyle: React.CSSProperties = {
  position: "absolute",
  top: "calc(100% + var(--of-handle-size, 10px) / 2 + 3px)",
  transform: "translateX(-50%)",
  padding: "0 4px",
  borderRadius: "4px",
  backgroundColor: "var(--of-edge-label-bg, #fff)",
  fontSize: "var(--of-edge-label-size, 11px)",
  fontWeight: "var(--of-font-weight-medium, 500)" as React.CSSProperties["fontWeight"],
  lineHeight: 1.4,
  whiteSpace: "nowrap",
  pointerEvents: "none",
};

/**
 * Names the outputs of a branching node that are not connected yet, below
 * their dots, so the user can tell "True" from "False" before dragging a
 * connection. Once a branch is connected its name moves onto the edge
 * (see useEdges), so a finished fork shows each name exactly once.
 */
function PendingBranchLabels({
  handles,
  color,
}: {
  handles: HandleDefinition[];
  color: string;
}) {
  const connections = useNodeConnections({ handleType: "source" });
  const connected = new Set(connections.map((c) => c.sourceHandle ?? null));
  return (
    <>
      {handles.map((handle, index) =>
        handle.label && !connected.has(handle.id) ? (
          <span
            key={handle.id}
            data-pending-branch-label={handle.id}
            aria-hidden="true"
            style={{
              ...pendingLabelStyle,
              left: handleOffset(index, handles.length),
              color: handle.color ?? color,
            }}
          >
            {handle.label}
          </span>
        ) : null
      )}
    </>
  );
}

const badgeStyle: React.CSSProperties = {
  position: "absolute",
  top: "-9px",
  right: "-9px",
  minWidth: "18px",
  height: "18px",
  padding: "0 5px",
  borderRadius: "9px",
  backgroundColor: "var(--of-badge-bg, #111827)",
  color: "var(--of-badge-color, #FFFFFF)",
  fontSize: "var(--of-badge-font-size, 10px)",
  fontWeight: "var(--of-font-weight-semibold, 600)" as React.CSSProperties["fontWeight"],
  lineHeight: "18px",
  textAlign: "center",
  whiteSpace: "nowrap",
  boxSizing: "border-box",
  pointerEvents: "none",
};

const currentMarkerStyle: React.CSSProperties = {
  position: "absolute",
  top: "-9px",
  left: "-9px",
  height: "18px",
  padding: "0 6px",
  borderRadius: "9px",
  backgroundColor: "var(--of-path-current-color, #D97706)",
  color: "#fff",
  fontSize: "var(--of-badge-font-size, 10px)",
  fontWeight: "var(--of-font-weight-semibold, 600)" as React.CSSProperties["fontWeight"],
  lineHeight: "18px",
  whiteSpace: "nowrap",
  pointerEvents: "none",
};

/**
 * Run-view decoration of one node, read from the editor context: its badge
 * and where it stands on the highlighted run path. Outside a
 * WorkflowEditorProvider (standalone use) there is none.
 */
function useNodeDecoration(id: string) {
  const context = useOptionalWorkflowEditorContext();
  const badge = resolveBadge(context?.nodeBadges, id);
  const highlight = context?.highlightPath;
  const pathState: "current" | "visited" | "dimmed" | null = highlight
    ? highlight.currentNodeId === id
      ? "current"
      : highlight.visitedNodeIds.includes(id)
        ? "visited"
        : "dimmed"
    : null;
  return { badge, pathState };
}

/**
 * Base component for rendering nodes on the canvas.
 * Provides consistent styling and handle rendering.
 * A user-defined node name (`data.name`) takes precedence over the type label.
 */
export function BaseNodeView({
  id,
  data,
  label,
  color = "#666",
  icon,
  sourceHandles = [],
  targetHandles = [],
  selected,
  children,
}: BaseNodeViewProps) {
  const displayLabel =
    typeof data?.name === "string" && data.name.trim() !== ""
      ? data.name.trim()
      : label;
  const t = useTranslation();
  const { badge, pathState } = useNodeDecoration(id);
  const pathRing =
    pathState === "current"
      ? "0 0 0 3px var(--of-path-current-color, #D97706)"
      : pathState === "visited"
        ? "0 0 0 2px var(--of-path-color, #2563EB)"
        : null;
  return (
    <div
      data-path-state={pathState ?? undefined}
      style={{
        ...baseStyle,
        position: "relative",
        borderColor: color,
        boxShadow:
          pathRing ??
          (selected
            ? `0 0 0 2px ${color}40`
            : "var(--of-node-shadow, 0 2px 4px rgba(0,0,0,0.1))"),
        ...(pathState === "dimmed"
          ? { opacity: "var(--of-path-dimmed-opacity, 0.4)" as unknown as number }
          : {}),
      }}
    >
      {pathState === "current" && (
        <span data-current-node-marker style={currentMarkerStyle}>
          {t("nodes.run.current")}
        </span>
      )}
      {badge !== null && badge !== "" && (
        <span data-node-badge style={badgeStyle}>
          {badge}
        </span>
      )}
      {/* Target handles (inputs) */}
      {targetHandles.map((handle, index) => (
        <Handle
          key={handle.id}
          type="target"
          position={Position.Top}
          id={handle.id}
          title={handle.label}
          aria-label={handle.label}
          style={{
            ...handleStyle,
            backgroundColor: handle.color ?? color,
            left: handleOffset(index, targetHandles.length),
          }}
        />
      ))}

      {/* Header */}
      <div style={headerStyle}>
        {icon && <span style={{ color }}>{icon}</span>}
        <span>{displayLabel}</span>
      </div>

      {/* Content */}
      {children && <div style={contentStyle}>{children}</div>}

      {/* Source handles (outputs). A branching node names its unconnected
          outputs below the dots; connected ones are named on their edge
          (useEdges). The name is always the hover / screen-reader label. */}
      {sourceHandles.map((handle, index) => (
        <Handle
          key={handle.id}
          type="source"
          position={Position.Bottom}
          id={handle.id}
          title={handle.label}
          aria-label={handle.label}
          style={{
            ...handleStyle,
            backgroundColor: handle.color ?? color,
            left: handleOffset(index, sourceHandles.length),
          }}
        />
      ))}
      {sourceHandles.length > 1 && (
        <PendingBranchLabels handles={sourceHandles} color={color} />
      )}
    </div>
  );
}

/**
 * Creates a ReactFlow-compatible node component from BaseNodeView configuration
 */
export function createNodeView(config: {
  label: string;
  color: string;
  icon: string;
  sourceHandles: HandleDefinition[];
  targetHandles: HandleDefinition[];
  renderContent: (data: Record<string, unknown>) => React.ReactNode;
}): React.ComponentType<NodeProps> {
  return function NodeView({ id, data, selected }: NodeProps) {
    return (
      <BaseNodeView
        id={id}
        data={data as Record<string, unknown>}
        selected={selected}
        label={config.label}
        color={config.color}
        icon={config.icon}
        sourceHandles={config.sourceHandles}
        targetHandles={config.targetHandles}
      >
        {config.renderContent(data as Record<string, unknown>)}
      </BaseNodeView>
    );
  };
}
