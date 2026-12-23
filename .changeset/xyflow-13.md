---
"@omega-flow/editor": minor
---

Editor now requires `@xyflow/react` 13 (peer dependency `^13.0.0`, was `^12.0.0`). Upgrade `@xyflow/react` in your app together with the editor.

- `onNodesChange` / `onEdgesChange` from `useNodes()` and `useEdges()` now take xyflow's `NodeChangeset` / `EdgeChangeset` (what `<ReactFlow>` 13 passes) instead of an array. Passing them straight to `<ReactFlow>` keeps working; code that called them with an array of changes must wrap it: `onNodesChange(new NodeChangeset(changes))`.
- Check the `<ReactFlow>` props you set yourself against the xyflow 13 migration notes, e.g. a number in `fitViewOptions.padding` now means pixels (use a percentage such as `"8%"`), and the color mode follows the system by default (`forceColorMode` to opt out).
- React Flow 13 puts its styles in `@layer xyflow`. Unlayered CSS always beats layered CSS, so a global reset in the host page (e.g. `*{margin:0;padding:0;border:0}`) now overrides React Flow's panel margins, handle and control borders and the selection box. Load the host reset in a lower layer, or unwrap the layer when bundling `@xyflow/react/dist/style.css`.
- `@xyflow/react` 13 ships ES modules only. The editor's CommonJS build still loads it with `require()`, which needs Node 20.19+ / 22.12+ (bundlers are not affected). Jest setups must let their transformer handle `@xyflow/*`, `d3-*`, `zustand`, `classcat` and `react-compiler-runtime`.
