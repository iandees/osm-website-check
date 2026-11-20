import { DurableObject } from "cloudflare:workers";

export type GateResponse = { waitMs: number } | { retryAfterMs: number };

/**
 * One instance per registrable domain (idFromName(domain)), so it's a single global
 * schedule no matter which Cloudflare location a queue consumer runs in. Hands out fetch
 * slots at least `intervalMs` apart.
 *
 * State is in memory only: if the object is evicted it has been idle, so there's no recent
 * request to space against anyway.
 */
export class DomainGate extends DurableObject {
  private next = 0;

  /**
   * Reserve the next slot if it's within `maxWaitMs`; the caller sleeps `waitMs` and fetches.
   * Otherwise reserve nothing and report how far out the schedule is booked.
   */
  async acquire(intervalMs: number, maxWaitMs: number): Promise<GateResponse> {
    const now = Date.now();
    const slot = Math.max(now, this.next);
    if (slot - now <= maxWaitMs) {
      this.next = slot + intervalMs;
      return { waitMs: slot - now };
    }
    return { retryAfterMs: slot - now };
  }
}
