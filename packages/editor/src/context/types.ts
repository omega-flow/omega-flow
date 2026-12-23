import type { ReactNode, ComponentType } from "react";
import type {
  Node,
  Edge,
  Workflow,
  WorkflowOptions,
  StateFieldDefinition,
  StateFieldsDeclaration,
} from "@omega-flow/types";
import type { NodeProps, NodeChangeset, EdgeChangeset } from "@xyflow/react";
import type { TranslationFunction, TranslationDictionary } from "../i18n/types";

/**
 * Definition for a handle (connection point) on a node
 */
export interface HandleDefinition {
  id: string;
  /**
   * Human-readable name for the connection point, e.g. "True" / "False".
   * Shown as the handle's hover tooltip, and painted on every edge that leaves
   * the handle when the node has more than one handle on that side. Used as a
   * fallback when {@link labelKey} is unset or has no registered translation.
   */
  label?: string;
  /**
   * Optional translation key for the name, resolved through the editor's
   * translation function and falling back to {@link label}.
   */
  labelKey?: string;
  /**
   * Optional color for the handle dot and for the label on its edges,
   * overriding the node color. Prefer a themeable CSS variable, e.g.
   * `var(--of-handle-positive-color, #2E7D32)`. Color only reinforces the
   * label, it never carries the meaning on its own.
   */
  color?: string;
}

/**
 * Props passed to node view components (rendered on canvas)
 * This extends ReactFlow's NodeProps for full compatibility
 */
export type NodeViewProps = NodeProps;

/**
 * Props passed to node detail components (rendered in detail panel)
 */
export interface NodeDetailProps {
  node: Node;
  onChange: (data: Record<string, unknown>) => void;
}

/**
 * One field a node type promises to write into its state at runtime.
 * Defined in `@omega-flow/types` (shared with the engine) and re-exported
 * here for backward compatibility.
 */
export type { StateFieldDefinition, StateFieldsDeclaration };

/**
 * Complete definition of a node type including visual components
 */
export interface NodeTypeDefinition {
  /** Node type identifier (e.g., "Trigger", "Action") */
  type: string;
  /**
   * Display name shown in UI, and the default `data.name` of a node added to
   * the canvas (made unique: "Action", "Action 2", …). Used as a fallback
   * when {@link labelKey} is unset or has no registered translation.
   */
  label: string;
  /**
   * Optional translation key for the display name. When set, the label is
   * resolved through the editor's translation function wherever it is shown
   * (`NodesPanel`, `DetailPanel`) and for the default name of a new node,
   * falling back to {@link label} when no translation is registered.
   */
  labelKey?: string;
  /** Description/tooltip text. Used as a fallback when {@link descriptionKey} is unset or has no registered translation. */
  description?: string;
  /**
   * Optional translation key for the description. When set, the `NodesPanel`
   * resolves the description through the editor's translation function, falling
   * back to {@link description} when no translation is registered for the key.
   */
  descriptionKey?: string;
  /** Icon component to display in NodesPanel */
  Icon?: ComponentType<{ size?: number }>;
  /** Initial data when node is created */
  defaultData: Record<string, unknown>;
  /**
   * Output connection points of this node type. Declared on the definition,
   * not only inside the view, so the editor can label the edges leaving each
   * handle without rendering the node. Branch labels are painted on the edges
   * only when a node exposes more than one output.
   */
  sourceHandles?: HandleDefinition[];
  /** Input connection points of this node type. See {@link sourceHandles}. */
  targetHandles?: HandleDefinition[];
  /** Component to render on the canvas */
  ViewComponent: ComponentType<NodeViewProps>;
  /** Component to render in the detail panel */
  DetailComponent: ComponentType<NodeDetailProps>;
  /**
   * Fields this node type writes into its state at runtime, offered by the
   * dynamic value picker as `state.<nodeId>.<path>` references. Use the
   * function form when the fields depend on the node's configuration (e.g.
   * Action exposes `resolvedParams.<key>` for each configured param).
   *
   * Same declaration the engine model accepts as `static stateFields` (see
   * {@link StateFieldsDeclaration} in `@omega-flow/types`): declare a host
   * node's fields once and import them in both places.
   */
  stateFields?: StateFieldsDeclaration;
}

/**
 * State managed by the workflow editor context
 */
export interface WorkflowEditorState {
  /** The original workflow being edited (null if creating new) */
  workflow: Workflow | null;
  /** Current nodes in the flow */
  nodes: Node[];
  /** Current edges in the flow */
  edges: Edge[];
  /** Workflow options (frequency, etc.) */
  options: WorkflowOptions;
  /** Workflow name */
  name: string;
  /** Currently selected node ID */
  selectedNodeId: string | null;
  /** Whether there are unsaved changes */
  isDirty: boolean;
  /** Registered node types */
  nodeTypes: Map<string, NodeTypeDefinition>;
}

/**
 * Actions available in the workflow editor context
 */
export interface WorkflowEditorActions {
  /** Load a workflow into the editor */
  loadWorkflow: (workflow: Workflow) => void;
  /** Reset to initial state */
  resetWorkflow: () => void;

  /** Add a new node at position */
  addNode: (type: string, position: { x: number; y: number }) => void;
  /** Update a node's data */
  updateNode: (nodeId: string, data: Record<string, unknown>) => void;
  /** Update a node's position */
  updateNodePosition: (nodeId: string, position: { x: number; y: number }) => void;
  /** Remove a node */
  removeNode: (nodeId: string) => void;
  /** Select a node (or null to deselect) */
  selectNode: (nodeId: string | null) => void;

  /** Add a new edge */
  addEdge: (connection: {
    source: string;
    target: string;
    sourceHandle?: string;
    targetHandle?: string;
  }) => void;
  /** Remove an edge */
  removeEdge: (edgeId: string) => void;

  /** Set workflow name */
  setName: (name: string) => void;
  /** Set workflow options */
  setOptions: (options: WorkflowOptions) => void;

  /** Register a custom node type */
  registerNodeType: (definition: NodeTypeDefinition) => void;

  /** Get the current workflow state */
  getWorkflow: () => Workflow;
  /** Mark the workflow as clean (saved) */
  markClean: () => void;

  /** Handle ReactFlow node changes */
  onNodesChange: (changes: NodeChangeset) => void;
  /** Handle ReactFlow edge changes */
  onEdgesChange: (changes: EdgeChangeset) => void;
  /** Handle ReactFlow connections */
  onConnect: (connection: unknown) => void;
}

/**
 * Content shown as a small badge on nodes or edges (e.g. how many instances
 * wait on a node, how many passed an edge): either a map from node / edge id
 * to content, or a function returning the content for an id. `null`,
 * `undefined` or `false` shows no badge.
 */
export type BadgeSource =
  | Record<string, ReactNode>
  | ((id: string) => ReactNode);

/**
 * The path one workflow run took, to highlight on the canvas (see
 * `pathFromHistory` to build it from a context's history).
 */
export interface RunPathHighlight {
  /** Nodes the run passed through (including the current one) */
  visitedNodeIds: string[];
  /** Edges the run followed */
  visitedEdgeIds: string[];
  /** Node the run waits on now; `null` when the run has ended */
  currentNodeId: string | null;
}

/**
 * View settings for showing a workflow rather than editing it, passed as
 * props to `WorkflowEditor` and exposed on the context.
 */
export interface WorkflowEditorViewSettings {
  /**
   * Read-only mode: nodes cannot be moved, connected, added or deleted,
   * panels show values without letting them be changed, and the workflow
   * never becomes dirty. Selecting a node still works, so the detail panel
   * can show its configuration. Spread `useFlowProps()` into `<ReactFlow>`
   * so the canvas itself stops offering drag / connect / delete.
   */
  readOnly?: boolean;
  /** Badges on nodes, by node id (see {@link BadgeSource}) */
  nodeBadges?: BadgeSource;
  /** Badges on edges, by edge id, painted as the edge label */
  edgeBadges?: BadgeSource;
  /**
   * Path of one run to highlight: visited nodes and edges are emphasised,
   * the rest dimmed, and the current node is marked.
   */
  highlightPath?: RunPathHighlight | null;
}

/**
 * Complete context value combining state and actions
 */
export interface WorkflowEditorContextValue
  extends WorkflowEditorState,
    WorkflowEditorActions {
  /** Whether the editor is read-only (see {@link WorkflowEditorViewSettings.readOnly}) */
  readOnly: boolean;
  /** See {@link WorkflowEditorViewSettings.nodeBadges} */
  nodeBadges?: BadgeSource;
  /** See {@link WorkflowEditorViewSettings.edgeBadges} */
  edgeBadges?: BadgeSource;
  /** See {@link WorkflowEditorViewSettings.highlightPath} */
  highlightPath?: RunPathHighlight | null;
}

/**
 * Props for the WorkflowEditor component
 */
export interface WorkflowEditorProps extends WorkflowEditorViewSettings {
  children: ReactNode;
  /** Initial workflow to load */
  workflow?: Workflow;
  /** Custom node types to register */
  nodeTypes?: NodeTypeDefinition[];
  /** Callback when workflow changes */
  onWorkflowChange?: (workflow: Workflow) => void;
  /** Callback when dirty state changes */
  onDirtyChange?: (isDirty: boolean) => void;
  /**
   * Custom translation function that fully replaces the built-in resolver.
   * Use this to plug in any i18n library (i18next, react-intl, etc.).
   *
   * ```tsx
   * <WorkflowEditor translationFn={(key, params) => i18n.t(key, params)}>
   * ```
   *
   * Takes precedence over `translations` if both are provided.
   */
  translationFn?: TranslationFunction;
  /**
   * Flat dictionary merged on top of default English strings.
   * Use this for simple overrides or full translations without an external i18n library.
   *
   * ```tsx
   * <WorkflowEditor translations={{ "panels.control.title": "Flujo" }}>
   * ```
   *
   * Ignored when `translationFn` is provided.
   */
  translations?: TranslationDictionary;
}

/**
 * Props for NodesPanel component
 */
export interface NodesPanelProps {
  className?: string;
  /** Whether to show descriptions */
  showDescriptions?: boolean;
  /** Filter which node types to show */
  filter?: (nodeType: NodeTypeDefinition) => boolean;
  /** Custom render function for items */
  renderItem?: (nodeType: NodeTypeDefinition) => ReactNode;
}

/**
 * Props for DetailPanel component
 */
export interface DetailPanelProps {
  className?: string;
  /** Message when no node is selected */
  emptyMessage?: ReactNode;
  /** Whether to show node type label */
  showNodeType?: boolean;
  /** Whether to show node ID */
  showNodeId?: boolean;
}

/**
 * Props for OptionsPanel component
 */
export interface OptionsPanelProps {
  className?: string;
  /** Whether to show frequency options */
  showFrequency?: boolean;
  /** Custom options to render */
  customOptions?: ReactNode;
}

/**
 * Props for ControlPanel component
 */
export interface ControlPanelProps {
  className?: string;
  /** Whether to show name input */
  showName?: boolean;
  /** Whether to show save button */
  showSaveButton?: boolean;
  /** Label for save button */
  saveButtonLabel?: string;
  /** Save callback */
  onSave?: () => Promise<void>;
  /** Custom actions to render */
  renderActions?: (context: { isDirty: boolean; workflow: Workflow }) => ReactNode;
}
