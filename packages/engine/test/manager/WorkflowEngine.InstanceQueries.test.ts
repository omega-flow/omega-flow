// @ts-nocheck
import type { Context } from "@omega-flow/types";
import {
  WorkflowManager,
  InMemoryWorkflowStore,
  InMemoryWorkflowMemory,
  matchesContextQuery,
  pageContexts,
} from "../../src/manager";
import nodeTypes from "../../src/nodes";

/** Instance queries (Alfa A0.3): subject, startedAt range, order, limit, cursor. */
describe("Instance queries", () => {
  const domain = "shop";

  const ctx = (
    workflowId: string,
    instanceId: string,
    startedAt: number,
    extra: Partial<Context> = {}
  ): Context => ({
    workflowId,
    instanceId,
    currentNodeId: "n1",
    nodeState: {},
    history: [],
    startedAt,
    isCompleted: false,
    ...extra,
  });

  let memory: InMemoryWorkflowMemory;

  beforeEach(async () => {
    memory = new InMemoryWorkflowMemory();
    // 10 instances: workflows a/b, subjects s1/s2, startedAt 100..1000
    for (let i = 1; i <= 10; i++) {
      await memory.saveContext(
        domain,
        i % 2 ? "a" : "b",
        i <= 5 ? "s1" : "s2",
        ctx(i % 2 ? "a" : "b", `i${i}`, i * 100, {
          isCompleted: i % 3 === 0,
          currentNodeId: i % 4 === 0 ? "n2" : "n1",
        })
      );
    }
    await memory.saveContext("other", "a", "s1", ctx("a", "x", 500));
  });

  const ids = (items) => items.map((c) => c.instanceId);

  describe("filters", () => {
    it("by subject", async () => {
      expect(ids(await memory.findContexts(domain, { subjectId: "s2" }))).toEqual([
        "i6",
        "i7",
        "i8",
        "i9",
        "i10",
      ]);
    });

    it("by workflow and subject", async () => {
      expect(
        ids(await memory.findContexts(domain, { workflowId: "a", subjectId: "s1" }))
      ).toEqual(["i1", "i3", "i5"]);
    });

    it("by startedAt range: from inclusive, to exclusive", async () => {
      expect(
        ids(await memory.findContexts(domain, { startedAt: { from: 300, to: 600 } }))
      ).toEqual(["i3", "i4", "i5"]);
      expect(ids(await memory.findContexts(domain, { startedAt: { from: 900 } }))).toEqual([
        "i9",
        "i10",
      ]);
      expect(ids(await memory.findContexts(domain, { startedAt: { to: 200 } }))).toEqual([
        "i1",
      ]);
    });

    it("combined with status and node", async () => {
      expect(
        ids(
          await memory.findContexts(domain, {
            workflowId: "b",
            isCompleted: false,
            currentNodeId: "n2",
          })
        )
      ).toEqual(["i4", "i8"]);
    });

    it("annotates the subject and keeps domains apart", async () => {
      const all = await memory.findContexts(domain, {});
      expect(all).toHaveLength(10);
      expect(all[0]).toMatchObject({ instanceId: "i1", subjectId: "s1" });
    });

    it("matchesContextQuery needs the subject for a subject filter", () => {
      expect(matchesContextQuery(ctx("a", "i", 1), { subjectId: "s1" })).toBe(false);
      expect(
        matchesContextQuery({ ...ctx("a", "i", 1), subjectId: "s1" }, { subjectId: "s1" })
      ).toBe(true);
    });
  });

  describe("order and pagination", () => {
    it("orders by startedAt descending", async () => {
      expect(ids(await memory.findContexts(domain, { order: "desc", limit: 3 }))).toEqual([
        "i10",
        "i9",
        "i8",
      ]);
    });

    it("pages through every match exactly once", async () => {
      for (const order of ["asc", "desc"] as const) {
        const seen: string[] = [];
        let cursor: string | undefined;
        let pages = 0;
        do {
          const page = await memory.findContextsPage(domain, {
            workflowId: "a",
            order,
            limit: 2,
            cursor,
          });
          expect(page.items.length).toBeLessThanOrEqual(2);
          seen.push(...ids(page.items));
          cursor = page.nextCursor;
          pages++;
        } while (cursor);
        const expected = ["i1", "i3", "i5", "i7", "i9"];
        expect(seen).toEqual(order === "asc" ? expected : [...expected].reverse());
        expect(pages).toBe(3);
      }
    });

    it("the last page has no cursor; an exact fit too", async () => {
      const page = await memory.findContextsPage(domain, { workflowId: "a", limit: 5 });
      expect(page.items).toHaveLength(5);
      expect(page.nextCursor).toBeUndefined();
    });

    it("a page stays stable when earlier contexts are added", async () => {
      const first = await memory.findContextsPage(domain, { limit: 3 });
      await memory.saveContext(domain, "a", "s3", ctx("a", "early", 50));
      const second = await memory.findContextsPage(domain, {
        limit: 3,
        cursor: first.nextCursor,
      });
      expect(ids(second.items)).toEqual(["i4", "i5", "i6"]);
    });

    it("ties on startedAt are broken by workflow, subject and instance", () => {
      const items = [
        { ...ctx("b", "z", 1), subjectId: "s" },
        { ...ctx("a", "y", 1), subjectId: "t" },
        { ...ctx("a", "x", 1), subjectId: "t" },
        { ...ctx("a", "w", 1), subjectId: "s" },
      ];
      const first = pageContexts(items, { limit: 2 });
      expect(ids(first.items)).toEqual(["w", "x"]);
      expect(ids(pageContexts(items, { limit: 2, cursor: first.nextCursor }).items)).toEqual([
        "y",
        "z",
      ]);
    });

    it("rejects a malformed cursor", async () => {
      await expect(memory.findContextsPage(domain, { cursor: "nope" })).rejects.toThrow(
        /cursor/
      );
    });
  });

  describe("WorkflowManager.findInstances", () => {
    const managerWith = (workflowMemory) =>
      new WorkflowManager({
        workflowStore: new InMemoryWorkflowStore([]),
        workflowMemory,
        workflowScheduler: { schedule: async () => "s", cancel: async () => true },
        nodeModels: nodeTypes,
      });

    it("uses the memory's findContextsPage", async () => {
      const page = await managerWith(memory).findInstances(domain, {
        subjectId: "s1",
        limit: 2,
      });
      expect(ids(page.items)).toEqual(["i1", "i2"]);
      expect(page.nextCursor).toBeDefined();
    });

    it("pages in process over findContexts when findContextsPage is missing", async () => {
      const findContexts = jest.fn((d, q) => memory.findContexts(d, q));
      const manager = managerWith({
        getContexts: () => Promise.resolve([]),
        saveContext: () => Promise.resolve(),
        deleteContext: () => Promise.resolve(),
        findContexts,
      });
      const first = await manager.findInstances(domain, { workflowId: "b", limit: 3 });
      const second = await manager.findInstances(domain, {
        workflowId: "b",
        limit: 3,
        cursor: first.nextCursor,
      });
      expect(ids(first.items)).toEqual(["i2", "i4", "i6"]);
      expect(ids(second.items)).toEqual(["i8", "i10"]);
      expect(second.nextCursor).toBeUndefined();
      // limit / cursor are not passed down to a backend that cannot page
      expect(findContexts.mock.calls[0][1]).toEqual({ workflowId: "b" });
    });

    it("falls back to getAllContexts", async () => {
      const manager = managerWith({
        getContexts: () => Promise.resolve([]),
        saveContext: () => Promise.resolve(),
        deleteContext: () => Promise.resolve(),
        getAllContexts: (d) => memory.findContexts(d, {}),
      });
      const page = await manager.findInstances(domain, { isCompleted: true });
      expect(ids(page.items)).toEqual(["i3", "i6", "i9"]);
    });
  });

  describe("WorkflowManager.countActiveInstancesByNode", () => {
    const managerWith = (workflowMemory) =>
      new WorkflowManager({
        workflowStore: new InMemoryWorkflowStore([]),
        workflowMemory,
        workflowScheduler: { schedule: async () => "s", cancel: async () => true },
        nodeModels: nodeTypes,
      });

    it("counts active instances per node through findContexts", async () => {
      // workflow a: i1 n1, i3 done, i5 n1, i7 n1, i9 done; b: i2 n1, i4 n2, i6 done, i8 n2, i10 n1
      expect(await managerWith(memory).countActiveInstancesByNode(domain, "a")).toEqual({ n1: 3 });
      expect(await managerWith(memory).countActiveInstancesByNode(domain, "b")).toEqual({
        n1: 2,
        n2: 2,
      });
      expect(await managerWith(memory).countActiveInstancesByNode(domain, "none")).toEqual({});
    });

    it("uses the memory's countActiveContexts when it has one", async () => {
      const countActiveContexts = jest.fn(async () => ({ wait: 7 }));
      const findContexts = jest.fn();
      const manager = managerWith({
        getContexts: () => Promise.resolve([]),
        saveContext: () => Promise.resolve(),
        deleteContext: () => Promise.resolve(),
        findContexts,
        countActiveContexts,
      });
      expect(await manager.countActiveInstancesByNode(domain, "a")).toEqual({ wait: 7 });
      expect(countActiveContexts).toHaveBeenCalledWith(domain, "a");
      expect(findContexts).not.toHaveBeenCalled();
    });

    it("falls back to getAllContexts and skips instances without a node", async () => {
      await memory.saveContext(domain, "a", "s3", ctx("a", "nn", 50, { currentNodeId: null }));
      const manager = managerWith({
        getContexts: () => Promise.resolve([]),
        saveContext: () => Promise.resolve(),
        deleteContext: () => Promise.resolve(),
        getAllContexts: (d) => memory.findContexts(d, {}),
      });
      expect(await manager.countActiveInstancesByNode(domain, "a")).toEqual({ n1: 3 });
    });
  });
});
