/**
 * Minimal logging interface the engine writes to.
 *
 * Hosts pass their own implementation through `WorkflowManagerConfig.logger`
 * (or `NodeServices.logger` when driving `WorkflowModel` directly) to capture
 * engine output in their own transport, with their own correlation fields.
 *
 * The first argument is a short, stable event name (`instance.started`,
 * `delivery.dropped`, …) rather than a prose sentence, so hosts can filter and
 * aggregate on it. Everything variable goes in `meta`.
 */
export interface Logger {
  debug(event: string, meta?: Record<string, unknown>): void;
  info(event: string, meta?: Record<string, unknown>): void;
  warn(event: string, meta?: Record<string, unknown>): void;
  error(event: string, meta?: Record<string, unknown>): void;
}

const noop = () => {};

/**
 * The logger used when a host configures none.
 *
 * Keeps the engine's historical output: nothing at debug/info level, warnings
 * and errors on the console. Configure a real logger to see the lifecycle
 * events.
 */
export const defaultLogger: Logger = {
  debug: noop,
  info: noop,
  warn: (event, meta) => console.warn(event, meta ?? {}),
  error: (event, meta) => console.error(event, meta ?? {}),
};
