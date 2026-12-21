import { prisma } from '../lib/prisma.js';
import logger from '../logger.js';
import { notificationService } from '../services/notification.service.js';

const POLL_INTERVAL_MS = 60_000;
const RUNWAY_WARNING_HOURS = 24;
/** Streams read per query when scanning for low runway. */
const RUNWAY_PAGE_SIZE = 200;
/**
 * Hard cap on remembered warnings. Entries are already pruned once their
 * stream's end time passes; this only bounds memory if that pruning cannot
 * keep up (e.g. a burst of streams all ending in the next 24h).
 */
export const MAX_WARNED_ENTRIES = 10_000;

export class NotificationBotWorker {
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;
  /**
   * Dedup key -> the stream's endTime (unix seconds) at the time we warned.
   * Once that endTime is in the past the stream can no longer need a runway
   * warning, so the entry is dropped. A `Map` keeps insertion order, which
   * makes evicting the oldest entries under the hard cap cheap.
   */
  private readonly warned = new Map<string, bigint>();

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      // Skip a tick rather than overlap two scans if one runs long.
      if (this.polling) return;
      this.polling = true;
      this.pollRunwayWarnings()
        .catch((error) => {
          logger.error('[NotificationBot] runway warning poll failed:', error);
        })
        .finally(() => {
          this.polling = false;
        });
    }, POLL_INTERVAL_MS);
    // Never keep the process alive just for this timer.
    this.timer.unref?.();
    logger.info('[NotificationBot] started');
  }

  stop() {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
    logger.info('[NotificationBot] stopped');
  }

  /** Number of remembered warnings — exposed for tests and diagnostics. */
  get warnedCount(): number {
    return this.warned.size;
  }

  async notify(type: string, address: string, data: Record<string, any>): Promise<void> {
    const map: Record<string, { title: string; body: string; url: string }> = {
      STREAM_CREATED: {
        title: '🌊 New stream received',
        body: `You are receiving a new stream of ${data.amount ?? ''} ${data.symbol ?? ''} from ${shorten(data.sender)}`,
        url: `/streams/${data.streamId ?? ''}`,
      },
      CLIFF_REACHED: {
        title: '🎯 Vesting cliff reached',
        body: `${data.amount ?? ''} ${data.symbol ?? ''} tokens are now claimable.`,
        url: `/streams/${data.streamId ?? ''}`,
      },
      RUNWAY_WARNING: {
        title: '⚠️ Low runway warning',
        body: `Stream #${data.streamId ?? ''} has less than ${RUNWAY_WARNING_HOURS} hours of runway remaining. Refuel now.`,
        url: `/streams/${data.streamId ?? ''}`,
      },
      TOKENS_CLAIMED: {
        title: '✅ Withdrawal confirmed',
        body: `Successfully withdrawn ${data.amount ?? ''} ${data.symbol ?? ''} to your wallet.`,
        url: `/streams/${data.streamId ?? ''}`,
      },
    };
    const build = map[type];
    if (!build) return;
    await notificationService.dispatch({ type: type as any, address, ...build, data });
  }

  /** One scan for streams whose runway ends within {@link RUNWAY_WARNING_HOURS}. */
  async pollRunwayWarnings(): Promise<void> {
    const now = Date.now();
    const nowSeconds = BigInt(Math.floor(now / 1000));
    const horizonSeconds = BigInt(Math.floor((now + RUNWAY_WARNING_HOURS * 60 * 60 * 1000) / 1000));

    this.pruneWarned(nowSeconds);

    // Keyset pagination on the unique streamId so the scan is deterministic
    // and every qualifying stream is reached, not just an arbitrary first 200.
    let cursor: bigint | undefined;
    for (;;) {
      const streams = await prisma.stream.findMany({
        where: {
          isActive: true,
          isPaused: false,
          endTime: { gt: nowSeconds, lt: horizonSeconds },
        },
        orderBy: { streamId: 'asc' },
        take: RUNWAY_PAGE_SIZE,
        ...(cursor === undefined ? {} : { cursor: { streamId: cursor }, skip: 1 }),
      });

      for (const stream of streams) {
        const key = `${stream.streamId}:${stream.sender}:RUNWAY_WARNING`;
        if (this.warned.has(key)) continue;
        try {
          await notificationService.dispatch({
            type: 'RUNWAY_WARNING',
            address: stream.sender,
            title: '⚠️ Stream runway below 24 hours',
            body: `Stream #${stream.streamId} is running low. Refuel to avoid a payroll halt.`,
            url: `/streams/${stream.streamId}`,
          });
          // Remember only after a successful dispatch so a transient failure
          // is retried on the next poll instead of silently dropped.
          this.rememberWarned(key, stream.endTime ?? horizonSeconds);
        } catch (error) {
          logger.error(
            `[NotificationBot] failed to dispatch runway warning for stream ${stream.streamId}:`,
            error,
          );
        }
      }

      if (streams.length < RUNWAY_PAGE_SIZE) break;
      cursor = streams[streams.length - 1]!.streamId;
    }
  }

  private pruneWarned(nowSeconds: bigint): void {
    for (const [key, endTime] of this.warned) {
      if (endTime <= nowSeconds) this.warned.delete(key);
    }
  }

  private rememberWarned(key: string, endTime: bigint): void {
    this.warned.set(key, endTime);
    while (this.warned.size > MAX_WARNED_ENTRIES) {
      const oldest = this.warned.keys().next().value;
      if (oldest === undefined) break;
      this.warned.delete(oldest);
    }
  }
}

function shorten(address?: string): string {
  if (!address) return 'unknown';
  return address.length > 12 ? `${address.slice(0, 6)}…${address.slice(-4)}` : address;
}

export const notificationBotWorker = new NotificationBotWorker();
