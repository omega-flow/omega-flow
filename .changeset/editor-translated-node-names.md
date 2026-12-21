---
"@omega-flow/editor": minor
---

A node added to the canvas is named after its type's display label, translated through `labelKey` like in the `NodesPanel` ("Trigger or Timeout", or "Wyzwalacz lub limit czasu" with Polish translations), instead of the raw type ("TriggerOrTimeout"). Names stay unique ("Action 2") and remain display-only. The `DetailPanel` header and type line also translate the type label now (they printed the raw `label`), and renaming an unnamed node starts from that label. New helper `defaultNodeName(nodeType, t, nodes)`. Nodes saved earlier keep their names.
