import React, {
  createContext,
  useContext,
  useReducer,
  useCallback,
  useMemo,
  useEffect,
} from "react";
import type { Node, Edge, Workflow, WorkflowOptions } from "@omega-flow/types";
import {
  NodeChangeset,
  EdgeChangeset,
  type NodeChange,
  type EdgeChange,
  type Connection,
} from "@xyflow/react";
import type {
  WorkflowEditorContextValue,
  WorkflowEditorState,
  NodeTypeDefinition,
  WorkflowEditorProps,
} from "./types";
import { defaultNodeTypes } from "../nodes";
import { defaultNodeName } from "../utils/nodeName";
import { useTranslation } from "../i18n/TranslationContext";
import { isEditNodeChange } from "../utils/nodeChanges";

// Action types for reducer
type Action =
  | { type: "LOAD_WORKFLOW"; payload: Workflow }
  | { type: "RESET_WORKFLOW" }
  | { type: "SET_NODES"; payload: Node[] }
  | { type: "SET_EDGES"; payload: Edge[] }
  | { type: "ADD_NODE"; payload: Node }
  | { type: "UPDATE_NODE"; payload: { nodeId: string; data: Record<string, unknown> } }
  | { type: "UPDATE_NODE_POSITION"; payload: { nodeId: string; position: { x: number; y: number } } }
  | { type: "REMOVE_NODE"; payload: string }
  | { type: "SELECT_NODE"; payload: string | null }
  | { type: "ADD_EDGE"; payload: Edge }
  | { type: "REMOVE_EDGE"; payload: string }
  | { type: "SET_NAME"; payload: string }
  | { type: "SET_OPTIONS"; payload: WorkflowOptions }
  | { type: "REGISTER_NODE_TYPE"; payload: NodeTypeDefinition }
  | { type: "MARK_CLEAN" }
  | { type: "APPLY_NODE_CHANGES"; payload: NodeChange[] }
  | { type: "APPLY_EDGE_CHANGES"; payload: EdgeChange[] };

function findSelectedNodeId(nodes: Node[]): string | null {
  return nodes.find((n) => (n as Node & { selected?: boolean }).selected)?.id ?? null;
}

function createInitialState(
  workflow?: Workflow,
  nodeTypes?: NodeTypeDefinition[]
): WorkflowEditorState {
  // Use provided node types, or fall back to defaults if none provided
  const nodeTypesMap = new Map<string, NodeTypeDefinition>();
  const typesToUse = nodeTypes ?? defaultNodeTypes;
  typesToUse.forEach((def) => nodeTypesMap.set(def.type, def));

  if (workflow) {
    return {
      workflow,
      nodes: workflow.flow.nodes,
      edges: workflow.flow.edges,
      options: workflow.options,
      name: workflow.name,
      selectedNodeId: findSelectedNodeId(workflow.flow.nodes),
      isDirty: false,
      nodeTypes: nodeTypesMap,
    };
  }

  return {
    workflow: null,
    nodes: [],
    edges: [],
    options: { frequency: { type: "one_time" } },
    name: "",
    selectedNodeId: null,
    isDirty: false,
    nodeTypes: nodeTypesMap,
  };
}

function reducer(state: WorkflowEditorState, action: Action): WorkflowEditorState {
  switch (action.type) {
    case "LOAD_WORKFLOW": {
      const workflow = action.payload;
      return {
        ...state,
        workflow,
        nodes: workflow.flow.nodes,
        edges: workflow.flow.edges,
        options: workflow.options,
        name: workflow.name,
        selectedNodeId: findSelectedNodeId(workflow.flow.nodes),
        isDirty: false,
      };
    }

    case "RESET_WORKFLOW": {
      if (state.workflow) {
        return {
          ...state,
          nodes: state.workflow.flow.nodes,
          edges: state.workflow.flow.edges,
          options: state.workflow.options,
          name: state.workflow.name,
          selectedNodeId: findSelectedNodeId(state.workflow.flow.nodes),
          isDirty: false,
        };
      }
      return {
        ...state,
        nodes: [],
        edges: [],
        options: { frequency: { type: "one_time" } },
        name: "",
        selectedNodeId: null,
        isDirty: false,
      };
    }

    case "SET_NODES":
      return { ...state, nodes: action.payload, isDirty: true };

    case "SET_EDGES":
      return { ...state, edges: action.payload, isDirty: true };

    case "ADD_NODE":
      return {
        ...state,
        nodes: [...state.nodes, action.payload],
        isDirty: true,
      };

    case "UPDATE_NODE": {
      const { nodeId, data } = action.payload;
      return {
        ...state,
        nodes: state.nodes.map((node) =>
          node.id === nodeId ? { ...node, data: { ...node.data, ...data } } : node
        ),
        isDirty: true,
      };
    }

    case "UPDATE_NODE_POSITION": {
      const { nodeId, position } = action.payload;
      return {
        ...state,
        nodes: state.nodes.map((node) =>
          node.id === nodeId ? { ...node, position } : node
        ),
        isDirty: true,
      };
    }

    case "REMOVE_NODE": {
      const nodeId = action.payload;
      return {
        ...state,
        nodes: state.nodes.filter((node) => node.id !== nodeId),
        edges: state.edges.filter(
          (edge) => edge.source !== nodeId && edge.target !== nodeId
        ),
        selectedNodeId: state.selectedNodeId === nodeId ? null : state.selectedNodeId,
        isDirty: true,
      };
    }

    case "SELECT_NODE":
      return { ...state, selectedNodeId: action.payload };

    case "ADD_EDGE":
      return {
        ...state,
        edges: [...state.edges, action.payload],
        isDirty: true,
      };

    case "REMOVE_EDGE":
      return {
        ...state,
        edges: state.edges.filter((edge) => edge.id !== action.payload),
        isDirty: true,
      };

    case "SET_NAME":
      return { ...state, name: action.payload, isDirty: true };

    case "SET_OPTIONS":
      return { ...state, options: action.payload, isDirty: true };

    case "REGISTER_NODE_TYPE": {
      const newNodeTypes = new Map(state.nodeTypes);
      newNodeTypes.set(action.payload.type, action.payload);
      return { ...state, nodeTypes: newNodeTypes };
    }

    case "MARK_CLEAN":
      return { ...state, isDirty: false };

    case "APPLY_NODE_CHANGES": {
      const newNodes = new NodeChangeset(action.payload).applyTo(state.nodes);
      // Check for selection changes
      // Process selections first, then deselections, to handle the case where
      // ReactFlow sends deselect of old node after select of new node
      let newSelectedId = state.selectedNodeId;

      // First pass: handle selections (new node being selected)
      for (const change of action.payload) {
        if (change.type === "select" && change.selected) {
          newSelectedId = change.id;
        }
      }

      // Second pass: handle deselections and removals
      for (const change of action.payload) {
        if (
          change.type === "select" &&
          !change.selected &&
          change.id === newSelectedId
        ) {
          // Only clear selection if the deselected node is still the selected one
          newSelectedId = null;
        } else if (change.type === "remove" && change.id === newSelectedId) {
          newSelectedId = null;
        }
      }
      // Only edits mark the workflow dirty — not selections, and not the
      // dimension measurements ReactFlow emits when nodes first render.
      const hasDirtyChange = action.payload.some(isEditNodeChange);
      return {
        ...state,
        nodes: newNodes,
        selectedNodeId: newSelectedId,
        isDirty: state.isDirty || hasDirtyChange,
      };
    }

    case "APPLY_EDGE_CHANGES": {
      const newEdges = new EdgeChangeset(action.payload).applyTo(state.edges);
      const hasDirtyChange = action.payload.some((c) => c.type === "remove");
      return {
        ...state,
        edges: newEdges,
        isDirty: state.isDirty || hasDirtyChange,
      };
    }

    default:
      return state;
  }
}

// Create context
const WorkflowEditorContext = createContext<WorkflowEditorContextValue | null>(null);

// Counter for generating unique node IDs
let nodeIdCounter = 0;

function generateNodeId(type: string): string {
  nodeIdCounter++;
  return `${type.toLowerCase()}-${Date.now()}-${nodeIdCounter}`;
}

function generateEdgeId(source: string, target: string): string {
  return `edge-${source}-${target}-${Date.now()}`;
}

/**
 * Provider component for workflow editor context
 */
export function WorkflowEditorProvider({
  children,
  workflow,
  nodeTypes,
  onWorkflowChange,
  onDirtyChange,
  readOnly = false,
  nodeBadges,
  edgeBadges,
  highlightPath,
}: Omit<WorkflowEditorProps, "translationFn" | "translations">) {
  const [state, dispatch] = useReducer(
    reducer,
    { workflow, nodeTypes },
    ({ workflow, nodeTypes }) => createInitialState(workflow, nodeTypes)
  );
  const t = useTranslation();

  // Load workflow when prop changes
  useEffect(() => {
    if (workflow) {
      dispatch({ type: "LOAD_WORKFLOW", payload: workflow });
    }
  }, [workflow]);

  // Notify parent of dirty state changes
  useEffect(() => {
    onDirtyChange?.(state.isDirty);
  }, [state.isDirty, onDirtyChange]);

  // Notify parent of workflow changes
  useEffect(() => {
    if (state.isDirty && onWorkflowChange) {
      const currentWorkflow = getWorkflowImpl();
      onWorkflowChange(currentWorkflow);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state.nodes, state.edges, state.options, state.name]);

  // Helper to get current workflow
  const getWorkflowImpl = useCallback((): Workflow => {
    return {
      id: state.workflow?.id ?? "",
      name: state.name,
      flow: {
        nodes: state.nodes,
        edges: state.edges,
      },
      options: state.options,
    };
  }, [state.workflow?.id, state.name, state.nodes, state.edges, state.options]);

  // Actions
  const loadWorkflow = useCallback((workflow: Workflow) => {
    dispatch({ type: "LOAD_WORKFLOW", payload: workflow });
  }, []);

  const resetWorkflow = useCallback(() => {
    dispatch({ type: "RESET_WORKFLOW" });
  }, []);

  const addNode = useCallback(
    (type: string, position: { x: number; y: number }) => {
      if (readOnly) return;
      const nodeTypeDef = state.nodeTypes.get(type);
      if (!nodeTypeDef) {
        console.warn(`Unknown node type: ${type}`);
        return;
      }

      const newNode: Node = {
        id: generateNodeId(type),
        type,
        position,
        data: {
          ...nodeTypeDef.defaultData,
          // Unique default name: the node type's display label, translated
          // ("Action", "Action 2", …; "Akcja 2" with Polish translations).
          // Names are display-only (state references use the node id).
          name: defaultNodeName(nodeTypeDef, t, state.nodes),
        },
      };

      dispatch({ type: "ADD_NODE", payload: newNode });
    },
    [state.nodeTypes, state.nodes, readOnly, t]
  );

  const updateNode = useCallback(
    (nodeId: string, data: Record<string, unknown>) => {
      if (readOnly) return;
      dispatch({ type: "UPDATE_NODE", payload: { nodeId, data } });
    },
    [readOnly]
  );

  const updateNodePosition = useCallback(
    (nodeId: string, position: { x: number; y: number }) => {
      if (readOnly) return;
      dispatch({ type: "UPDATE_NODE_POSITION", payload: { nodeId, position } });
    },
    [readOnly]
  );

  const removeNode = useCallback(
    (nodeId: string) => {
      if (readOnly) return;
      dispatch({ type: "REMOVE_NODE", payload: nodeId });
    },
    [readOnly]
  );

  const selectNode = useCallback((nodeId: string | null) => {
    dispatch({ type: "SELECT_NODE", payload: nodeId });
  }, []);

  const addEdge = useCallback(
    (connection: {
      source: string;
      target: string;
      sourceHandle?: string;
      targetHandle?: string;
    }) => {
      if (readOnly) return;
      const newEdge: Edge = {
        id: generateEdgeId(connection.source, connection.target),
        source: connection.source,
        target: connection.target,
        sourceHandle: connection.sourceHandle,
        targetHandle: connection.targetHandle,
      };

      dispatch({ type: "ADD_EDGE", payload: newEdge });
    },
    [readOnly]
  );

  const removeEdge = useCallback(
    (edgeId: string) => {
      if (readOnly) return;
      dispatch({ type: "REMOVE_EDGE", payload: edgeId });
    },
    [readOnly]
  );

  const setName = useCallback(
    (name: string) => {
      if (readOnly) return;
      dispatch({ type: "SET_NAME", payload: name });
    },
    [readOnly]
  );

  const setOptions = useCallback(
    (options: WorkflowOptions) => {
      if (readOnly) return;
      dispatch({ type: "SET_OPTIONS", payload: options });
    },
    [readOnly]
  );

  const registerNodeType = useCallback((definition: NodeTypeDefinition) => {
    dispatch({ type: "REGISTER_NODE_TYPE", payload: definition });
  }, []);

  const getWorkflow = useCallback(() => getWorkflowImpl(), [getWorkflowImpl]);

  const markClean = useCallback(() => {
    dispatch({ type: "MARK_CLEAN" });
  }, []);

  const onNodesChange = useCallback(
    (changes: NodeChangeset) => {
      // Read-only: keep view bookkeeping (selection, measuring), drop edits.
      const all: NodeChange[] = changes.toArray();
      const applied = readOnly ? all.filter((c) => !isEditNodeChange(c)) : all;
      if (applied.length === 0) return;
      dispatch({ type: "APPLY_NODE_CHANGES", payload: applied });
    },
    [readOnly]
  );

  const onEdgesChange = useCallback(
    (changes: EdgeChangeset) => {
      const all: EdgeChange[] = changes.toArray();
      const applied = readOnly ? all.filter((c) => c.type === "select") : all;
      if (applied.length === 0) return;
      dispatch({ type: "APPLY_EDGE_CHANGES", payload: applied });
    },
    [readOnly]
  );

  const onConnect = useCallback(
    (connection: unknown) => {
      const conn = connection as Connection;
      if (conn.source && conn.target) {
        addEdge({
          source: conn.source,
          target: conn.target,
          sourceHandle: conn.sourceHandle ?? undefined,
          targetHandle: conn.targetHandle ?? undefined,
        });
      }
    },
    [addEdge]
  );

  const value = useMemo<WorkflowEditorContextValue>(
    () => ({
      // State
      workflow: state.workflow,
      nodes: state.nodes,
      edges: state.edges,
      options: state.options,
      name: state.name,
      selectedNodeId: state.selectedNodeId,
      isDirty: state.isDirty,
      nodeTypes: state.nodeTypes,
      // View settings
      readOnly,
      nodeBadges,
      edgeBadges,
      highlightPath,
      // Actions
      loadWorkflow,
      resetWorkflow,
      addNode,
      updateNode,
      updateNodePosition,
      removeNode,
      selectNode,
      addEdge,
      removeEdge,
      setName,
      setOptions,
      registerNodeType,
      getWorkflow,
      markClean,
      onNodesChange,
      onEdgesChange,
      onConnect,
    }),
    [
      state,
      readOnly,
      nodeBadges,
      edgeBadges,
      highlightPath,
      loadWorkflow,
      resetWorkflow,
      addNode,
      updateNode,
      updateNodePosition,
      removeNode,
      selectNode,
      addEdge,
      removeEdge,
      setName,
      setOptions,
      registerNodeType,
      getWorkflow,
      markClean,
      onNodesChange,
      onEdgesChange,
      onConnect,
    ]
  );

  return (
    <WorkflowEditorContext.Provider value={value}>
      {children}
    </WorkflowEditorContext.Provider>
  );
}

/**
 * Hook to access the workflow editor context
 * @throws Error if used outside of WorkflowEditorProvider
 */
export function useWorkflowEditorContext(): WorkflowEditorContextValue {
  const context = useContext(WorkflowEditorContext);
  if (!context) {
    throw new Error(
      "useWorkflowEditorContext must be used within a WorkflowEditorProvider"
    );
  }
  return context;
}

/**
 * Like {@link useWorkflowEditorContext} but returns null outside a
 * WorkflowEditorProvider. For primitives that degrade gracefully when used
 * standalone (e.g. DynamicValueField's node-state picker).
 */
export function useOptionalWorkflowEditorContext(): WorkflowEditorContextValue | null {
  return useContext(WorkflowEditorContext);
}
