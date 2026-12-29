/**
 * Which failures are worth a redelivery of the event.
 *
 * The engine decides by where an error comes from, not by its name: an error
 * thrown by the infrastructure the engine itself calls (memory, subscription
 * store, scheduler, the start gate) is expected to pass, an error thrown by a
 * node or a workflow definition is expected to repeat. An error may overrule
 * that by carrying a boolean `retryable` property.
 */

/**
 * Throw it from a node (or an action a node runs) to have the event delivered
 * again: `WorkflowManager.processEvent` rejects once the other workflows are
 * handled, and the transport redelivers.
 *
 * The manager saves the instance parked on that node, so on the redelivery
 * only this node runs again; the nodes before it do not. The state the node
 * set before throwing is saved too: use it to recognise a side effect the
 * failed attempt may have finished. Until then other events of the subject
 * would reach the parked node, so the transport should hold them back (a FIFO
 * queue grouped by subject does).
 *
 * Any error with `retryable: true` a node throws is treated the same way. A
 * lazy scope namespace whose loader throws one passes it on to the node.
 */
export class RetryableError extends Error {
  readonly retryable = true;
  /** The error this one wraps, if any */
  readonly cause?: unknown;

  constructor(message: string, options: { cause?: unknown } = {}) {
    super(message);
    this.name = "RetryableError";
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

/** Errors thrown by infrastructure calls. Marked here, never wrapped, so
 * callers keep seeing the original error. */
const infrastructureErrors = new WeakSet<object>();

/**
 * Run a call to the host's infrastructure; what it throws is rethrown
 * unchanged, but {@link isRetryable} by default.
 */
export async function infrastructure<T>(call: () => T | Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (typeof error === "object" && error !== null) {
      infrastructureErrors.add(error);
      throw error;
    }
    const wrapped = new RetryableError(String(error), { cause: error });
    infrastructureErrors.add(wrapped);
    throw wrapped;
  }
}

/**
 * Whether a node (or a scope loader) asked for a redelivery itself, as
 * opposed to a failed infrastructure call. Only then the node's state is
 * known to be fit for saving: a `Wait` whose timeout could not be scheduled
 * already looks as if it were waiting.
 */
export function isRetryRequest(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { retryable?: unknown }).retryable === true &&
    !infrastructureErrors.has(error)
  );
}

/**
 * Whether a redelivery of the event may succeed where this error stopped it:
 * the error's own boolean `retryable` if it has one, otherwise true for
 * infrastructure errors and false for everything else.
 */
export function isRetryable(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const own = (error as { retryable?: unknown }).retryable;
  return typeof own === "boolean" ? own : infrastructureErrors.has(error);
}
