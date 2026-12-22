# Type Reference

This page documents all TypeScript types exported by `@omega-flow/editor` and `@omega-flow/types`.

## Core Types (@omega-flow/types)

### Workflow

```typescript
interface Workflow {
  id: string;
  name: string;
  flow: {
    nodes: Node[];
    edges: Edge[];
  };
  options: WorkflowOptions;
}
```

The main workflow definition containing the flow graph and metadata.

| Property | Type | Description |
|----------|------|-------------|
| `id` | `string` | Unique workflow identifier |
| `name` | `string` | Human-readable workflow name |
| `flow` | `{ nodes, edges }` | The workflow graph |
| `options` | `WorkflowOptions` | Configuration options |

---

### WorkflowOptions

```typescript
interface WorkflowOptions {
  frequency?: WorkflowFrequency;
  enabled?: boolean;
  [key: string]: any;
}
```

Workflow configuration options.

| Property | Type | Description |
|----------|------|-------------|
| `frequency` | `WorkflowFrequency` | Execution frequency settings |
| `enabled` | `boolean` | `false` disables the workflow: the engine neither starts nor resumes instances (contexts are kept). `undefined` = enabled |

---

### WorkflowFrequency

```typescript
type WorkflowFrequencyType = "one_time" | "every_rematch" | "every_match";

interface WorkflowFrequency {
  type: WorkflowFrequencyType;
  interval?: number;
}
```

Controls how often a subject can enter/re-enter a workflow.

| Property | Type | Description |
|----------|------|-------------|
| `type` | `WorkflowFrequencyType` | Frequency type |
| `interval` | `number` | Minimum seconds between two starts (`every_rematch`, `every_match`) |

**Frequency Types:**
- `one_time` - Subject enters only the first time they meet trigger conditions
- `every_rematch` - Subject can re-enter after the previous instance completed, not more often than `interval` (measured from the start of the most recent completed instance)
- `every_match` - Every matching event starts a new instance, concurrent with active ones; `interval` is measured from the most recent start of any instance

---

### WorkflowStatus

```typescript
enum WorkflowStatus {
  Idle = "idle",
  Waiting = "waiting",
  Processing = "processing",
  Transforming = "transforming",
  Completed = "completed",
}
```

Workflow execution states.

| Status | Description |
|--------|-------------|
| `idle` | Initial state, workflow not started |
| `waiting` | Running, waiting for events |
| `processing` | Currently processing an event |
| `transforming` | Moving between nodes |
| `completed` | Workflow finished |

---

### Node

```typescript
// Re-exported from @xyflow/react
interface Node {
  id: string;
  type?: string;
  position: { x: number; y: number };
  data: Record<string, unknown>;
  // ...other ReactFlow node properties
}
```

A node in the workflow graph. Uses ReactFlow's Node type.

---

### Edge

```typescript
// Re-exported from @xyflow/react
interface Edge {
  id: string;
  source: string;
  target: string;
  sourceHandle?: string;
  targetHandle?: string;
  // ...other ReactFlow edge properties
}
```

A connection between nodes. Uses ReactFlow's Edge type.

---

### Event

```typescript
interface Event {
  id: string;
  time: number;
  type: string;
  domain?: string;
  subjectId?: string;
  delivery?: EventDelivery;
  data?: any;
}
```

An event that can trigger or progress a workflow. Everything the engine uses
for addressing lives on the envelope (`domain`, `subjectId`, `delivery`) —
`data` belongs to the host.

| Property | Type | Description |
|----------|------|-------------|
| `id` | `string` | Unique event identifier |
| `time` | `number` | Timestamp (Unix ms) |
| `type` | `string` | Event type for matching |
| `domain` | `string` *(optional)* | Explicit envelope routing: the domain (tenant). When both `domain` and `subjectId` are set, they always win over the configured `eventExtractor` |
| `subjectId` | `string` *(optional)* | Explicit envelope routing: the subject the event is addressed to (e.g. `client:5`). Set by the engine on subscription delivery copies and scheduled timeouts |
| `delivery` | `EventDelivery` *(optional)* | Present only on engine-authored events — subscription delivery copies and scheduled timeouts: the one instance this event must resume |
| `data` | `any` | Optional payload data |

---

### EventDelivery

```typescript
interface EventDelivery {
  workflowId: string;
  instanceId: string;
  nodeId: string;
  sourceSubjectId: string;
}
```

Delivery metadata carried in `event.delivery` on events relayed to a subscriber via an [event subscription](/guide/event-subscriptions). A delivery event is a copy of the original event, retargeted at one specific workflow instance — `WorkflowManager.processEvent` recognizes it and performs a targeted resume of exactly that instance instead of normal routing.

| Property | Type | Description |
|----------|------|-------------|
| `workflowId` | `string` | Workflow the subscribing instance belongs to |
| `instanceId` | `string` | Instance that registered the subscription |
| `nodeId` | `string` | The parked node that declared the subscription |
| `sourceSubjectId` | `string` | Subject id the original event was routed to (e.g. `product:456`) |

Scheduled timeouts use the same envelope: a `system:timeout` scheduled by a
`Wait` / `TriggerOrTimeout` node carries the scheduling `workflowId`,
`instanceId` and `nodeId`, with `sourceSubjectId` set to the instance's own
subject. See [Timeouts are addressed](/guide/engine-execution#timeouts-are-addressed).

### TIMEOUT_EVENT_TYPE

```typescript
const TIMEOUT_EVENT_TYPE = "system:timeout";
```

Type of the timeout event scheduled by the built-in waiting nodes.

---

### Context

```typescript
interface Context {
  workflowId: string;
  instanceId: string;
  currentNodeId: string | null;
  nodeState: NodeState;
  history: WorkflowHistoryItem[];
  isCompleted?: boolean;
  startedAt: number;
  version?: number;
  triggerEvent?: Event;
  subscriptions?: ContextSubscription[];
  endReason?: string;
  historyDropped?: number;
}
```

Execution state for a workflow instance.

| Property | Type | Description |
|----------|------|-------------|
| `workflowId` | `string` | Which workflow this instance runs |
| `instanceId` | `string` | Unique instance identifier |
| `currentNodeId` | `string \| null` | Node currently waiting for events |
| `nodeState` | `NodeState` | State data for nodes |
| `history` | `WorkflowHistoryItem[]` | Execution history |
| `isCompleted` | `boolean` | Whether workflow finished |
| `startedAt` | `number` | Start timestamp (Unix ms) |
| `version` | `number` | Optimistic-lock version, managed by persistent memory backends |
| `triggerEvent` | `Event` | The event that started this instance — captured when the start node fires, used e.g. to resolve subscription match templates |
| `subscriptions` | `ContextSubscription[]` | Active [event subscriptions](/guide/event-subscriptions) held by this instance; managed by the `WorkflowManager` |
| `endReason` | `string` | Set when the instance was ended without running to its end: `"orphaned"` (its node was deleted) or the host's reason (see [Ending instances](/guide/engine-execution#orphaned-instances-and-ending-instances)) |
| `historyDropped` | `number` | History items dropped by `maxHistoryItems` (absent when none) |

---

### ContextSubscription

```typescript
interface ContextSubscription {
  eventType: string;
  matchSubjectId: string;
  nodeId: string;
}
```

An active event subscription recorded on the Context. The Context is the source of truth for which subscriptions an instance holds in the `SubscriptionStore` — when the instance advances past the node that declared one, the `WorkflowManager` deletes exactly these entries.

| Property | Type | Description |
|----------|------|-------------|
| `eventType` | `string` | Event type the instance is waiting for |
| `matchSubjectId` | `string` | Subject id of the source event, or `"*"` for wildcard |
| `nodeId` | `string` | Parked node that declared the subscription |

---

### NodeState

```typescript
interface NodeState {
  [key: string]: any;
}
```

Flexible key-value storage for node state.

---

### WorkflowHistoryItem

```typescript
interface WorkflowHistoryItem {
  time: number;
  type: "started" | "step" | "completed" | "ended" | "outcome";
  fromNodeId?: string | null;
  toNodeId?: string | null;
  reason?: string;
  eventId?: string;
  eventType?: string;
  outcome?: NodeOutcome;
}
```

A record of workflow execution events. See [Run History](/guide/run-history).

| Property | Type | Description |
|----------|------|-------------|
| `time` | `number` | When this occurred |
| `type` | `"started" \| "step" \| "completed" \| "ended" \| "outcome"` | Type of history event; `ended` = ended where it stood (orphaned or by the host); `outcome` = the node reported an outcome but the instance stayed on it |
| `fromNodeId` | `string \| null` | Source node |
| `toNodeId` | `string \| null` | Destination node |
| `reason` | `string` | Why the instance was ended (`ended` only) |
| `eventId` | `string` | Id of the event processed when the item was recorded |
| `eventType` | `string` | Type of that event |
| `outcome` | `NodeOutcome` | What the node at `fromNodeId` reported doing |

---

### NodeOutcome

```typescript
interface NodeOutcome {
  branch?: string;
  result?: "done" | "failed" | "skipped" | "declined" | string;
  reason?: string;
  data?: Record<string, unknown>;
}
```

Reported by a node via `NodeModel.reportOutcome`. `branch` is the source handle
taken (`"true"`/`"false"`, `"trigger"`/`"timeout"`); `result` the result of its
work; `reason` a short machine-readable reason; `data` small host details.

---

### StateFieldDefinition

```typescript
interface StateFieldDefinition {
  path: string;                     // path under state.<nodeId>, e.g. "resolvedParams.price"
  label?: string;                   // display label (defaults to path)
  labelKey?: string;                // optional translation key for the label
  type?: StateFieldType;            // "string" | "number" | "boolean" | "object" | "array" | "any"
}
```

One field a node type promises to write into its state at runtime — the
contract behind `{{state.<nodeId>.<path>}}` references. See
[Dynamic Values](/guide/dynamic-values#declaring-state-fields).

### StateFieldsDeclaration

```typescript
type StateFieldsDeclaration =
  | StateFieldDefinition[]
  | ((node: Node) => StateFieldDefinition[]);

function resolveStateFields(
  declaration: StateFieldsDeclaration | undefined | null,
  node: Node
): StateFieldDefinition[];
```

How a node type declares its state fields. Accepted by the engine
(`static stateFields` on a `NodeModel`) and by the editor
(`NodeTypeDefinition.stateFields`), so a host declares a node's fields once
in a React-free module. `resolveStateFields` evaluates the function form for
one node (empty list when missing or when the function throws).

---

## Editor Types (@omega-flow/editor)

### NodeTypeDefinition

```typescript
interface NodeTypeDefinition {
  type: string;
  label: string;
  labelKey?: string;
  description?: string;
  descriptionKey?: string;
  Icon?: ComponentType<{ size?: number }>;
  defaultData: Record<string, unknown>;
  sourceHandles?: HandleDefinition[];
  targetHandles?: HandleDefinition[];
  ViewComponent: ComponentType<NodeViewProps>;
  DetailComponent: ComponentType<NodeDetailProps>;
  stateFields?: StateFieldsDeclaration;
}
```

Complete definition of a node type.

| Property | Type | Description |
|----------|------|-------------|
| `type` | `string` | Unique type identifier |
| `label` | `string` | Display name (fallback when `labelKey` has no translation). Shown in the `NodesPanel` and the `DetailPanel`, and the default name of a node added to the canvas |
| `labelKey` | `string` | Translation key for the display name, resolved wherever `label` is used (so new nodes get translated names: "Warunek", "Warunek 2", …) |
| `description` | `string` | Tooltip/description text (fallback when `descriptionKey` has no translation) |
| `descriptionKey` | `string` | Translation key for the description |
| `Icon` | `ComponentType` | Icon component |
| `defaultData` | `Record` | Initial data for new nodes |
| `sourceHandles` | `HandleDefinition[]` | Output handles. Declared here, not only in the view, so the editor can name the edges leaving each branch |
| `targetHandles` | `HandleDefinition[]` | Input handles |
| `ViewComponent` | `ComponentType` | Canvas render component |
| `DetailComponent` | `ComponentType` | Properties panel component |
| `stateFields` | `StateFieldsDeclaration` | State fields exposed to the [dynamic value](/guide/dynamic-values) picker; function form derives them from the node's configuration |

---

### StateFieldDefinition

Moved to `@omega-flow/types` — see [StateFieldDefinition](#statefielddefinition)
under Core Types. `@omega-flow/editor` re-exports it (and
`StateFieldsDeclaration`) unchanged.

---

### HandleDefinition

```typescript
interface HandleDefinition {
  id: string;
  label?: string;
  labelKey?: string;
  color?: string;
}
```

Definition for a connection handle on a node.

| Property | Type | Description |
|----------|------|-------------|
| `id` | `string` | Handle identifier |
| `label` | `string` | Branch name. Painted on every edge leaving the handle when the node has more than one output, and always exposed as a hover tooltip and to screen readers |
| `labelKey` | `string` | Translation key for the name, resolved through the editor's translation function and falling back to `label` |
| `color` | `string` | Color of the handle dot and of the label on its edges, overriding the node color. Prefer a themeable CSS variable, e.g. `var(--of-handle-positive-color, #2E7D32)` |

---

### NodeViewProps

```typescript
type NodeViewProps = NodeProps; // From @xyflow/react
```

Props passed to node view components (on canvas). Extends ReactFlow's NodeProps.

Key properties:
- `id: string` - Node ID
- `data: Record<string, unknown>` - Node data
- `selected: boolean` - Selection state
- `dragging: boolean` - Drag state

---

### NodeDetailProps

```typescript
interface NodeDetailProps {
  node: Node;
  onChange: (data: Record<string, unknown>) => void;
}
```

Props passed to node detail components (properties panel).

| Property | Type | Description |
|----------|------|-------------|
| `node` | `Node` | The node being edited |
| `onChange` | `(data) => void` | Update node data callback |

---

### WorkflowEditorState

```typescript
interface WorkflowEditorState {
  workflow: Workflow | null;
  nodes: Node[];
  edges: Edge[];
  options: WorkflowOptions;
  name: string;
  selectedNodeId: string | null;
  isDirty: boolean;
  nodeTypes: Map<string, NodeTypeDefinition>;
}
```

Editor state managed by context.

---

### WorkflowEditorActions

```typescript
interface WorkflowEditorActions {
  loadWorkflow: (workflow: Workflow) => void;
  resetWorkflow: () => void;
  addNode: (type: string, position: { x: number; y: number }) => void;
  updateNode: (nodeId: string, data: Record<string, unknown>) => void;
  updateNodePosition: (nodeId: string, position: { x: number; y: number }) => void;
  removeNode: (nodeId: string) => void;
  selectNode: (nodeId: string | null) => void;
  addEdge: (connection: {
    source: string;
    target: string;
    sourceHandle?: string;
    targetHandle?: string;
  }) => void;
  removeEdge: (edgeId: string) => void;
  setName: (name: string) => void;
  setOptions: (options: WorkflowOptions) => void;
  registerNodeType: (definition: NodeTypeDefinition) => void;
  getWorkflow: () => Workflow;
  markClean: () => void;
  onNodesChange: (changes: NodeChangeset) => void; // from @xyflow/react
  onEdgesChange: (changes: EdgeChangeset) => void; // from @xyflow/react
  onConnect: (connection: unknown) => void;
}
```

Actions available in the editor context.

---

### WorkflowEditorContextValue

```typescript
interface WorkflowEditorContextValue
  extends WorkflowEditorState,
    WorkflowEditorActions {}
```

Complete context value combining state and actions.

---

### Component Props

#### WorkflowEditorProps

```typescript
interface WorkflowEditorProps {
  children: ReactNode;
  workflow?: Workflow;
  nodeTypes?: NodeTypeDefinition[];
  onWorkflowChange?: (workflow: Workflow) => void;
  onDirtyChange?: (isDirty: boolean) => void;
  translationFn?: TranslationFunction;
  translations?: TranslationDictionary;
}
```

| Property | Type | Description |
|----------|------|-------------|
| `translationFn` | `TranslationFunction` | Custom translation function (replaces built-in resolver) |
| `translations` | `TranslationDictionary` | Dictionary merged on top of defaults (ignored when `translationFn` is set) |

See [Localization](/guide/localization) for usage details.

#### NodesPanelProps

```typescript
interface NodesPanelProps {
  className?: string;
  showDescriptions?: boolean;
  filter?: (nodeType: NodeTypeDefinition) => boolean;
  renderItem?: (nodeType: NodeTypeDefinition) => ReactNode;
}
```

#### DetailPanelProps

```typescript
interface DetailPanelProps {
  className?: string;
  emptyMessage?: ReactNode;
  showNodeType?: boolean;
  showNodeId?: boolean;
}
```

#### OptionsPanelProps

```typescript
interface OptionsPanelProps {
  className?: string;
  showFrequency?: boolean;
  customOptions?: ReactNode;
}
```

#### ControlPanelProps

```typescript
interface ControlPanelProps {
  className?: string;
  showName?: boolean;
  showSaveButton?: boolean;
  saveButtonLabel?: string;
  onSave?: () => Promise<void>;
  renderActions?: (context: { isDirty: boolean; workflow: Workflow }) => ReactNode;
}
```

#### BaseNodeViewProps

```typescript
interface BaseNodeViewProps {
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
```

---

## Primitive Props

See [Primitives API](/api/primitives) for form field prop types:

- `FieldProps`
- `TextFieldProps`
- `NumberFieldProps`
- `SelectFieldProps`
- `SelectOption`
- `CheckboxFieldProps`
- `TextAreaFieldProps`
- `DurationFieldProps`
- `JsonFieldProps`
- `FieldGroupProps`

---

## JSON Schemas

The `@omega-flow/types` package exports JSON schemas for validation:

```typescript
import {
  WorkflowSchema,
  EventSchema,
  ContextSchema,
} from "@omega-flow/types";
```

Use with Ajv for runtime validation:

```typescript
import Ajv from "ajv";
import { WorkflowSchema } from "@omega-flow/types";

const ajv = new Ajv();
const validate = ajv.compile(WorkflowSchema);

if (!validate(workflow)) {
  console.error("Invalid workflow:", validate.errors);
}
```

---

## Localization Types

### TranslationFunction

```typescript
type TranslationFunction = (
  key: string,
  params?: Record<string, string>
) => string;
```

The core function signature for translating strings. Accepts a dot-separated key and optional interpolation parameters (`{{param}}`).

---

### TranslationDictionary

```typescript
type TranslationDictionary = Record<string, string>;
```

A flat mapping of keys to translation strings. Supports `{{param}}` interpolation placeholders.

---

### TranslationProviderProps

```typescript
interface TranslationProviderProps {
  children: ReactNode;
  translationFn?: TranslationFunction;
  translations?: TranslationDictionary;
}
```

Props for the `TranslationProvider` component (used internally by `WorkflowEditor`).

---

## Utility Functions

### nodeHasType

```typescript
function nodeHasType(node: Node): node is Node & { type: string };
```

Type guard to check if a node has a type property.

```typescript
import { nodeHasType } from "@omega-flow/types";

if (nodeHasType(node)) {
  console.log(node.type); // TypeScript knows type exists
}
```
