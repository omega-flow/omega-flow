// Components
export {
  WorkflowEditor,
  NodesPanel,
  DetailPanel,
  OptionsPanel,
  ControlPanel,
} from "./components";

// Context
export {
  WorkflowEditorProvider,
  useWorkflowEditorContext,
} from "./context";

// Hooks
export {
  useWorkflowEditor,
  useNodes,
  useEdges,
  useNodeRegistry,
  useDragAndDrop,
  useSelectedNode,
  useFlowProps,
} from "./hooks";

// Run view helpers (read-only mode, badges, run path highlight)
export { pathFromHistory, resolveBadge } from "./utils/runPath";

// Node system
export { defaultNodeTypes, mergeNodeTypes } from "./nodes";
export {
  // Handles (shared by node views and edge labelling)
  defaultSourceHandles,
  defaultTargetHandles,
  conditionSourceHandles,
  triggerOrTimeoutSourceHandles,
  resolveHandleLabel,
  resolveHandleLabels,
} from "./nodes";
export {
  // Views
  BaseNodeView,
  TriggerNodeView,
  ActionNodeView,
  ConditionNodeView,
  ExitNodeView,
  WaitNodeView,
  TriggerOrTimeoutNodeView,
  // Details
  TriggerNodeDetail,
  ActionNodeDetail,
  ConditionNodeDetail,
  ExitNodeDetail,
  WaitNodeDetail,
  TriggerOrTimeoutNodeDetail,
  // Shared detail sections (for building custom node details)
  SubscriptionMatchFields,
} from "./nodes";
export type {
  MatchParams,
  SubscriptionMatchFieldsProps,
  ConditionNodeDetailProps,
} from "./nodes";

// Primitives (for building custom node details)
export {
  Field,
  TextField,
  NumberField,
  SelectField,
  CheckboxField,
  TextAreaField,
  DurationField,
  JsonField,
  FieldGroup,
  DynamicValueField,
  DynamicValueInput,
  isDynamicValue,
  ConditionBuilder,
  ConditionBuilderDialog,
  defaultOperators,
} from "./primitives";

// Types - Context
export type {
  WorkflowEditorContextValue,
  WorkflowEditorState,
  WorkflowEditorActions,
  WorkflowEditorProps,
  NodesPanelProps,
  DetailPanelProps,
  OptionsPanelProps,
  ControlPanelProps,
  NodeTypeDefinition,
  StateFieldDefinition,
  StateFieldsDeclaration,
  NodeViewProps,
  NodeDetailProps,
  HandleDefinition,
  BadgeSource,
  RunPathHighlight,
  WorkflowEditorViewSettings,
} from "./context/types";

// Types - Node views
export type { BaseNodeViewProps } from "./nodes/views/BaseNodeView";

// Node name helpers (display names; state references use node ids)
export { getNodeName, uniqueNodeName, defaultNodeName } from "./utils/nodeName";

// State field helpers (dynamic value picker)
export { getStateFields, getStateFieldLabel } from "./utils/stateFields";

// Types - Primitives
export type {
  FieldProps,
  TextFieldProps,
  DynamicValueFieldProps,
  DynamicValueInputProps,
  NumberFieldProps,
  SelectFieldProps,
  SelectOption,
  CheckboxFieldProps,
  TextAreaFieldProps,
  DurationFieldProps,
  JsonFieldProps,
  FieldGroupProps,
  ConditionProperty,
  ConditionPropertyGroup,
  ConditionProperties,
  OperatorOption,
  ConditionBuilderProps,
  ConditionBuilderDialogProps,
} from "./primitives";

// Theming utilities
export { themeVars, cssVar } from "./styles";

// Localization
export {
  useTranslation,
  TranslationProvider,
  createTranslationFunction,
  defaultTranslations,
  resolveTranslation,
} from "./i18n";
export type {
  TranslationFunction,
  TranslationDictionary,
  TranslationProviderProps,
} from "./i18n";
