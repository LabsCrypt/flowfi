import { describe, it, expect } from 'vitest';
import { InFlightTracker } from '../src/lib/in-flight.js';

describe('InFlightTracker', () => {
  it('drain waits for tracked work to settle', async () => {
    const tracker = new InFlightTracker();
    let release: () => void = () => undefined;
    const work = new Promise<void>((resolve) => {
      release = resolve;
    });

    tracker.track(work);
    let drained = false;
    const drain = tracker.drain().then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(drained).toBe(false);

    release();
    await drain;
    expect(drained).toBe(true);
    expect(tracker.size).toBe(0);
  });

  it('does not turn a rejected unit of work into an unhandled rejection', async () => {
    const tracker = new InFlightTracker();
    const work = Promise.reject(new Error('worker failed'));

    tracker.track(work);
    await expect(work).rejects.toThrow('worker failed');
    await expect(tracker.drain()).resolves.toBeUndefined();
  });

  it('waits for work registered while draining', async () => {
    const tracker = new InFlightTracker();
    let release: () => void = () => undefined;
    const late = new Promise<void>((resolve) => {
      release = resolve;
    });

    tracker.track(
      Promise.resolve().then(() => {
        tracker.track(late);
      }),
    );

    let drained = false;
    const drain = tracker.drain().then(() => {
      drained = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(drained).toBe(false);

    release();
    await drain;
    expect(drained).toBe(true);
    expect(tracker.size).toBe(0);
  });
});
