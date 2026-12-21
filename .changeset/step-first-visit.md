---
"@omega-flow/engine": minor
---

`onStep` lifecycle hook: new `firstEntry` and `firstEdgeUse` flags tell whether the run enters `toNodeId` / takes `edgeId` for the first time, so hosts can count runs per node and edge once even when a run loops. `edgeId` is now also resolved when several edges join the same two nodes, by the step's `outcome.branch` (as `pathFromHistory` does).
