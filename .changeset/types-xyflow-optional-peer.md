---
"@omega-flow/types": patch
---

`@xyflow/react` is now an optional peer dependency of `@omega-flow/types` instead of a regular dependency. The package only imports React Flow's `Node` and `Edge` types, and nothing from it runs at runtime, so backend installs (`engine`, `store-aws`) no longer pull in React Flow, and an app on a different React Flow version no longer gets a second copy.

Apps with `@omega-flow/editor` need no change, because the editor already requires `@xyflow/react` as a peer. In a TypeScript project that uses `@omega-flow/types` or `@omega-flow/engine` without the editor, add `@xyflow/react` (>= 13) as a dev dependency so `Node` and `Edge` resolve.
