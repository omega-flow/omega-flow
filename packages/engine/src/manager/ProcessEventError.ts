import type { Event } from "@omega-flow/types";

/** One workflow that could not handle an event for a retryable reason. */
export interface ProcessEventFailure {
  workflowId: string;
  /** The original error */
  error: unknown;
}

/**
 * Thrown by `WorkflowManager.processEvent` after every workflow had its turn,
 * when at least one of them failed for a retryable reason (e.g. the memory
 * could not be read or written). Hand the same event to `processEvent` again:
 * workflows that already handled it are skipped.
 */
export class ProcessEventError extends Error {
  readonly retryable = true;
  readonly eventId: string;
  readonly eventType: string;
  /** The retryable failures only; the others are just logged */
  readonly failures: ProcessEventFailure[];
  /** The first failure's error */
  readonly cause: unknown;

  constructor(event: Event, failures: ProcessEventFailure[]) {
    const details = failures
      .map(({ workflowId, error }) =>
        `${workflowId}: ${error instanceof Error ? error.message : String(error)}`
      )
      .join("; ");
    super(
      `Event ${event.id} (${event.type}) failed in ${failures.length} workflow(s), retry it: ${details}`
    );
    this.name = "ProcessEventError";
    this.eventId = event.id;
    this.eventType = event.type;
    this.failures = failures;
    this.cause = failures[0]?.error;
  }
}
