import type { Event } from "@omega-flow/types";

import type { WorkflowScheduler } from "../manager/WorkflowScheduler";
import type { Logger } from "./Logger";

/**
 * Identity of the workflow instance a node is currently running in.
 *
 * Filled by the engine, never by the host: `workflowId` / `instanceId` /
 * `triggerEvent` come from the {@link WorkflowModel} (an instance id only
 * exists after `start()`), `domain` / `subjectId` from the
 * {@link WorkflowManager} that routed the event.
 *
 * Nodes use it to correlate their own logging and side effects with the run
 * they belong to.
 */
export interface NodeInstanceInfo {
  /** Workflow definition id */
  workflowId: string;
  /** Instance id, `""` until the model has started */
  instanceId: string;
  /**
   * Domain the instance runs under. Set when the instance is driven by a
   * WorkflowManager; absent when a host drives WorkflowModel directly.
   */
  domain?: string;
  /** Subject the instance lives under (e.g. `client:123`), same caveat as {@link domain} */
  subjectId?: string;
  /**
   * The event that started this instance, restored with the context on every
   * later run. While the start node evaluates an event, that event is the
   * trigger candidate and is exposed here; if the start node does not fire,
   * it is cleared again. Always the same event as the resolution scope's
   * `trigger` namespace.
   */
  triggerEvent?: Event;
}

/**
 * Services handed to every node through `this.services`.
 *
 * `scheduler`, `logger` and `instance` are owned by the engine and always
 * overwrite host-provided values. Everything else is the host's: pass extra
 * services (API clients, per-request context, …) through
 * `WorkflowManagerConfig.nodeServices` and read them in custom nodes.
 *
 * TypeScript hosts get typed access by augmenting this interface:
 *
 * ```typescript
 * declare module "@omega-flow/engine" {
 *   interface NodeServices {
 *     shoperApi: ShoperApi;
 *   }
 * }
 * ```
 */
export interface NodeServices {
  /** Scheduler for time-based nodes (set by the manager) */
  scheduler?: WorkflowScheduler;
  /** Logger for node-level output (set by the manager) */
  logger?: Logger;
  /** Identity of the run this node belongs to (set by the engine) */
  instance?: NodeInstanceInfo;
  /** Host-provided services */
  [key: string]: unknown;
}

/** Keys of {@link NodeServices} the engine fills in and a host cannot override. */
export type ReservedNodeServiceKey = "scheduler" | "logger" | "instance";

/** The part of {@link NodeServices} a host may contribute. */
export type NodeServicesExtension = Omit<NodeServices, ReservedNodeServiceKey>;

/**
 * What the manager knows about an event when it builds a node's services.
 * Passed to a `nodeServices` factory so hosts can scope their services per
 * event (e.g. a shop-specific API client, or a logger already carrying the
 * correlation ids).
 */
export interface NodeServicesContext {
  /** The event being processed */
  event: Event;
  /** Domain the event was routed to */
  domain: string;
  /** Subject the event was routed to */
  subjectId: string;
  /** Workflow definition about to run */
  workflowId: string;
}
