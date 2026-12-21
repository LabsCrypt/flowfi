/**
 * Tracks in-flight background work so graceful shutdown can await it.
 *
 * Timers are cleared first; this tracker covers the work that had already
 * started before the timer was cancelled (issue #1999).
 */
export class InFlightTracker {
  private readonly pending = new Set<Promise<void>>();

  /** Register a unit of work without changing how callers observe its result. */
  track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(
      () => undefined,
      () => undefined,
    );
    this.pending.add(settled);
    void settled.then(() => this.pending.delete(settled));
    return work;
  }

  /** Await everything currently in flight, including work registered while waiting. */
  async drain(): Promise<void> {
    while (this.pending.size > 0) {
      await Promise.all([...this.pending]);
    }
  }

  get size(): number {
    return this.pending.size;
  }
}
