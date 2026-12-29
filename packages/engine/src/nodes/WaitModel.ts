import { type Node, type Event, TIMEOUT_EVENT_TYPE } from "@omega-flow/types";

import NodeModel from "./../engine/NodeModel";
import { infrastructure } from "../engine/retryable";

/**
 * Node that pauses workflow execution for a specified duration.
 *
 * WaitModel implements a time-based delay in the workflow. On the first event,
 * it starts waiting and returns false (not accepted). Subsequent events check
 * if the wait duration has elapsed. Once complete, the node accepts the event
 * and proceeds to the next node.
 *
 * The wait duration is configured in the node's data.params.duration field
 * (in milliseconds).
 *
 * State tracking:
 * - `waitStartsAt`: Timestamp when waiting began
 * - `waitEndsAt`: Timestamp when waiting completed
 * - `timeoutRearmedAt`: When an overdue timeout was last re-scheduled
 *
 * Timeouts are addressed: the scheduled `system:timeout` carries
 * `delivery` (`workflowId` / `instanceId` / `nodeId`), so the manager resumes
 * only the instance that scheduled it, and only while it is still parked on
 * this node. The wait is resolved by its timeout, not by whatever event of
 * the subject happens to arrive after the deadline (see {@link resolvesWait}).
 *
 * @example
 * ```json
 * {
 *   "id": "wait-1",
 *   "type": "Wait",
 *   "data": {
 *     "params": { "duration": 60000 }
 *   }
 * }
 * ```
 */
/** Minimum event-time distance between two re-scheduled overdue timeouts. */
const REARM_THROTTLE_MS = 60_000;

export default class WaitModel extends NodeModel {
  /**
   * Creates a new WaitModel instance.
   * @param node - The node definition from the workflow
   */
  constructor(node: Node) {
    super(node);
  }

  /**
   * Factory method to create a WaitModel with type validation.
   * @param node - The node definition from the workflow
   * @returns A new WaitModel instance
   * @throws Error if node type is not "Wait"
   */
  static create(node: Node): WaitModel {
    if (node.type !== "Wait") {
      throw new Error("Node type must be of type Wait");
    }
    return new this(node);
  }

  /**
   * Checks if the node is currently in a waiting state.
   * @returns True if waiting has been started but not completed
   */
  isWaiting(): boolean {
    const state = this.getState();
    return state && state.waitStartsAt !== undefined;
  }

  /**
   * Starts the waiting period by recording the start time and scheduling a
   * timeout event for the deadline (see {@link scheduleTimeout}).
   * @param event - The event that started the wait; its payload is carried
   *   forward on the timeout
   */
  async startWaiting(event: Event) {
    this.updateState({ waitStartsAt: event.time });
    const duration = this.getData().params.duration || 0;
    await this.scheduleTimeout(event, event.time + duration, duration);
  }

  /**
   * Schedules this node's `system:timeout` through `services.scheduler`.
   *
   * The timeout is routed like a subscription delivery: its envelope carries
   * the instance's `domain` / `subjectId` and `delivery` addressing
   * (`workflowId`, `instanceId`, `nodeId`), so `WorkflowManager.processEvent`
   * resumes exactly this instance and drops the timeout if the instance has
   * completed or moved on. Without an instance identity (a `WorkflowModel`
   * driven outside the manager) the timeout falls back to the source event's
   * `domain` / `subjectId` only.
   *
   * The id is `timeout_<nodeId>_<instanceId>_<deadline>` — stable, so a
   * transport may deduplicate retries of one schedule call — plus
   * `_rearm_<time>` for a re-scheduled overdue timeout, which must not be
   * deduplicated against the original.
   *
   * @param source - Event whose payload the timeout carries
   * @param time - The deadline (the timeout's `event.time`)
   * @param delayMs - Delay before the scheduler delivers it
   * @param idSuffix - Appended to the id (re-armed timeouts)
   */
  protected async scheduleTimeout(
    source: Event,
    time: number,
    delayMs: number,
    idSuffix = ""
  ) {
    const scheduler = this.services.scheduler;
    if (!scheduler) {
      return;
    }
    const instance = this.services.instance;
    const addressed = Boolean(instance?.workflowId && instance?.instanceId);
    const domain = instance?.domain ?? source.domain;
    const subjectId = instance?.subjectId ?? source.subjectId;
    const timeoutEvent: Event = {
      id: addressed
        ? `timeout_${this.getId()}_${instance!.instanceId}_${time}${idSuffix}`
        : `timeout_${this.getId()}_${Date.now()}${idSuffix}`,
      type: TIMEOUT_EVENT_TYPE,
      time,
      domain,
      subjectId,
      data: source.data,
    };
    if (addressed && subjectId != null) {
      timeoutEvent.delivery = {
        workflowId: instance!.workflowId,
        instanceId: instance!.instanceId,
        nodeId: this.getId(),
        sourceSubjectId: subjectId,
      };
    }
    // A wait whose timeout was not scheduled must not be saved: the failure is
    // retryable, so the event comes back and schedules it again.
    await infrastructure(() => scheduler.schedule(timeoutEvent, delayMs));
  }

  /**
   * Whether an event is a timeout this node may resolve on: an addressed
   * `system:timeout` for this node, or an unaddressed one (scheduled before
   * timeouts were addressed, or authored by the host), which keeps the old
   * subject-wide meaning.
   * @param event - The event being processed
   */
  isOwnTimeout(event: Event): boolean {
    if (event.type !== TIMEOUT_EVENT_TYPE) {
      return false;
    }
    return !event.delivery || event.delivery.nodeId === this.getId();
  }

  /**
   * Decides whether an event resolves a pending wait.
   *
   * - The deadline must have passed (`isWaitComplete(event.time)`), which also
   *   rejects a stale timeout from an earlier visit of this node.
   * - With a scheduler, only a timeout ({@link isOwnTimeout}) resolves it. Any
   *   other event past the deadline means the timeout is overdue (lost, late,
   *   or dropped while the workflow was disabled): the node re-schedules it
   *   at once (at most once a minute) and stays pending, so the wait resumes
   *   on its timeout instead of feeding an unrelated event to the next nodes.
   * - Without a scheduler there is no timeout to wait for; the first event
   *   past the deadline resolves the wait, as before.
   *
   * @param event - The event being processed
   * @returns True if the wait is over
   */
  protected async resolvesWait(event: Event): Promise<boolean> {
    if (!this.isWaitComplete(event.time)) {
      return false;
    }
    if (!this.services.scheduler || this.isOwnTimeout(event)) {
      return true;
    }
    await this.rearmOverdueTimeout(event);
    return false;
  }

  /**
   * Re-schedules the timeout of a wait whose deadline has passed without it
   * (delay 0), throttled to once a minute by event time.
   * @param event - The (non-timeout) event that found the wait overdue
   */
  protected async rearmOverdueTimeout(event: Event): Promise<boolean> {
    const state = this.getState() ?? {};
    if (
      state.timeoutRearmedAt !== undefined &&
      event.time - state.timeoutRearmedAt < REARM_THROTTLE_MS
    ) {
      return false;
    }
    const deadline = state.waitStartsAt + (this.getData().params.duration || 0);
    this.updateState({ timeoutRearmedAt: event.time });
    this.services.logger?.info("wait.timeout.rearmed", {
      workflowId: this.services.instance?.workflowId,
      instanceId: this.services.instance?.instanceId,
      nodeId: this.getId(),
      eventId: event.id,
      eventType: event.type,
      deadline,
    });
    await this.scheduleTimeout(event, deadline, 0, `_rearm_${event.time}`);
    return true;
  }

  /**
   * Re-schedules the timeout of a pending wait whose deadline has passed
   * (see {@link NodeModel.rearmTimers}); same throttle as
   * {@link rearmOverdueTimeout}. A wait that is not pending, or not overdue,
   * is left alone.
   * @param event - Synthetic event carrying the current time and routing
   * @returns True if the timeout was re-scheduled
   */
  async rearmTimers(event: Event): Promise<boolean> {
    if (
      !this.services.scheduler ||
      !this.isWaiting() ||
      !this.isWaitComplete(event.time)
    ) {
      return false;
    }
    return this.rearmOverdueTimeout(event);
  }

  /**
   * Stops the waiting period by recording the end time.
   * @param time - The timestamp when waiting ends
   */
  stopWaiting(time: number) {
    this.updateState({ waitEndsAt: time });
  }

  /**
   * Checks if the configured wait duration has elapsed.
   * @param currentTime - The current timestamp to check against
   * @returns True if waiting and the duration has passed, false otherwise
   */
  isWaitComplete(currentTime: number): boolean {
    if (this.isWaiting()) {
      const state = this.getState();
      const nodeData = this.getData();
      const waitDuration = nodeData.params.duration || 0;
      return currentTime >= state.waitStartsAt + waitDuration;
    }
    return false;
  }

  /**
   * Processes events during the waiting period.
   * - First event: Starts waiting and returns false
   * - Subsequent events: Checks if the wait is over ({@link resolvesWait})
   *   - If over: Stops waiting and returns true
   *   - Otherwise: Returns false (still waiting)
   * @param event - The event being processed
   * @returns True if wait is complete and event is accepted, false if still waiting
   */
  async acceptEvent(event: Event): Promise<boolean> {
    if (this.isWaiting()) {
      // Wait is over, stop waiting and accept event only if complete
      if (await this.resolvesWait(event)) {
        this.stopWaiting(event.time);
        return true;
      }
      // Not complete, stay pending
      return false;
    } else {
      // Start waiting and stay pending
      await this.startWaiting(event);
      return false;
    }
  }

  /**
   * Returns the next node connected to this wait node's output.
   * @param _event - The event being processed (unused)
   * @returns The next NodeModel, or null if no connection exists
   */
  async nextNode(_event: Event): Promise<NodeModel | null> {
    return this.getDefaultNext();
  }
}
