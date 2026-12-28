import type { Event } from "@omega-flow/types";

/** cyrb53: a small, well-distributed, non-cryptographic 53-bit string hash. */
function hash53(text: string, seed: number): number {
  let h1 = 0xdeadbeef ^ seed;
  let h2 = 0x41c6ce57 ^ seed;
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507);
  h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507);
  h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/**
 * The id of the instance one event starts in one workflow for one subject.
 *
 * Derived, not random, so a redelivered event finds the instance it already
 * started, and a host can use the id as an idempotency key. The event's
 * `time` is part of it: transports that derive `event.id` from the payload
 * give two genuine events with the same payload the same id.
 */
export function startedInstanceId(
  domain: string,
  workflowId: string,
  subjectId: string,
  event: Event
): string {
  const key = JSON.stringify([domain, workflowId, subjectId, event.id, event.time]);
  return `${event.time}-${hash53(key, 0).toString(36)}${hash53(key, 1).toString(36)}`;
}
