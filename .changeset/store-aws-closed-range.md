---
"@omega-flow/store-aws": patch
---

Fix instance queries on the workflow and active-instances GSIs with a closed `startedAt` range (`from` and `to` together): DynamoDB rejected them because `startedAt`, a key of the index, was also used in a filter expression. The key condition is now `startedAt BETWEEN from AND to - 1` (`to` stays exclusive); an empty range returns no items without a read.
