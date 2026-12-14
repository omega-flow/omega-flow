import type { Context } from "@omega-flow/types";

/**
 * Filter for {@link WorkflowMemory.findContexts}. Every given field must
 * match; omitted fields match anything.
 */
export interface ContextQuery {
  /** Only contexts of this workflow */
  workflowId?: string;
  /** Only contexts parked on this node */
  currentNodeId?: string;
  /** Only active (`false`) or only completed (`true`) contexts */
  isCompleted?: boolean;
}

/** A context together with the subject it lives under. */
export type SubjectContext = Context & { subjectId: string };

/**
 * Interface for workflow context storage backend
 * Responsible for persisting and retrieving workflow execution state for each subject
 */
export interface WorkflowMemory {
  /**
   * Retrieve all workflow contexts for a specific subject in a domain
   * Supports multiple concurrent instances of the same workflow for a subject
   * @param domain - The domain identifier (tenant, organization, etc.)
   * @param workflowId - The unique identifier of the workflow
   * @param subjectId - The unique identifier of the subject (user, order, device, etc.)
   * @returns Promise resolving to an array of contexts (empty if none found)
   */
  getContexts(
    domain: string,
    workflowId: string,
    subjectId: string,
  ): Promise<Context[]>;

  /**
   * Save workflow context for a specific subject in a domain
   * @param domain - The domain identifier (tenant, organization, etc.)
   * @param workflowId - The unique identifier of the workflow
   * @param subjectId - The unique identifier of the subject
   * @param context - The context to save (identified by context.instanceId)
   */
  saveContext(
    domain: string,
    workflowId: string,
    subjectId: string,
    context: Context,
  ): Promise<void>;

  /**
   * Delete workflow context for a specific subject and instance in a domain
   * @param domain - The domain identifier (tenant, organization, etc.)
   * @param workflowId - The unique identifier of the workflow
   * @param subjectId - The unique identifier of the subject
   * @param instanceId - The unique identifier of the workflow instance
   */
  deleteContext(
    domain: string,
    workflowId: string,
    subjectId: string,
    instanceId: string,
  ): Promise<void>;

  /**
   * Optional: find contexts across all subjects of a domain.
   *
   * Used by the manager's instance-management API
   * (`WorkflowManager.listInstancesOnNode` / `endInstancesOnNode`), e.g. to
   * warn before deleting a node that instances wait on. Not on the event
   * path, so a backend may implement it with a secondary index or a filtered
   * scan. When absent, the manager falls back to a `getAllContexts(domain)`
   * method if the backend has one.
   *
   * @param domain - The domain identifier
   * @param query - Filter; see {@link ContextQuery}
   * @returns Matching contexts, each annotated with its `subjectId`
   */
  findContexts?(domain: string, query: ContextQuery): Promise<SubjectContext[]>;
}

/**
 * Whether a context matches a {@link ContextQuery}. Shared by memory
 * backends that filter in process.
 */
export function matchesContextQuery(context: Context, query: ContextQuery): boolean {
  if (query.workflowId !== undefined && context.workflowId !== query.workflowId) {
    return false;
  }
  if (
    query.currentNodeId !== undefined &&
    context.currentNodeId !== query.currentNodeId
  ) {
    return false;
  }
  if (
    query.isCompleted !== undefined &&
    Boolean(context.isCompleted) !== query.isCompleted
  ) {
    return false;
  }
  return true;
}
