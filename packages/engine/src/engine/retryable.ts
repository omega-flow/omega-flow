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
 * The node runs again on the redelivery, together with everything that ran
 * for this event before it on the same instance, because nothing of the
 * failed attempt is saved. Throw it before side effects, or make them
 * idempotent (`services.instance.instanceId` is the same on every attempt).
 *
 * Any error with `retryable: true` is treated the same way.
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
    throw new RetryableError(String(error), { cause: error });
  }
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
