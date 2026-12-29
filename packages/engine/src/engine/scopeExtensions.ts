import type { Event } from "@omega-flow/types";

import type { NodeInstanceInfo, NodeServices } from "./NodeServices";

/**
 * What a lazy scope namespace receives when the engine loads it.
 */
export interface ScopeLoaderContext {
  /** The event currently being processed */
  event: Event;
  /**
   * The event that started the instance (the trigger candidate while the
   * start node evaluates). Same value as `instance.triggerEvent`.
   */
  triggerEvent?: Event;
  /** Every node's saved state, keyed by node id */
  state: Record<string, unknown>;
  /** Identity of the run the namespace is loaded for */
  instance: NodeInstanceInfo;
  /** The services of the run (host services included) */
  services: NodeServices;
}

/**
 * Loader of one lazy namespace. Called at most once per event per workflow
 * instance, and only when a node references the namespace. May be async.
 * A thrown error is logged (`scope.extension.failed`) and the namespace
 * resolves to `undefined` for the rest of that event. A `RetryableError` is
 * passed on to the node instead, so that the event is delivered again rather
 * than evaluated without the value.
 */
export type ScopeNamespaceLoader = (
  context: ScopeLoaderContext
) => unknown | Promise<unknown>;

/**
 * Host namespaces added to the resolution scope, keyed by namespace name
 * (e.g. `order`, `client`).
 *
 * - A **function** value is a lazy loader ({@link ScopeNamespaceLoader}).
 * - Any other value is used as is (eager).
 *
 * The engine-owned namespaces `event`, `trigger` and `state` can never be
 * replaced: such keys are dropped with a `scope.extension.reserved` warning.
 */
export type ScopeExtensions = Record<string, unknown>;
