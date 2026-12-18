import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  listEventsForWallet,
  parseEventTypeFilter,
} from '../src/repositories/streamEvent.repository.js';
import { prisma } from '../src/lib/prisma.js';

vi.mock('../src/lib/prisma.js', () => ({
  withReplicaFallback: (query: (client: any) => unknown) => Promise.resolve(query(prisma)),
  prisma: {
    streamEvent: {
      findMany: vi.fn(),
      count: vi.fn(),
    },
  },
}));

describe('streamEvent.repository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('parseEventTypeFilter', () => {
    it('returns no requested/types for an empty filter', () => {
      expect(parseEventTypeFilter(undefined)).toEqual({ requested: [], types: [] });
      expect(parseEventTypeFilter('')).toEqual({ requested: [], types: [] });
    });

    it('parses a comma-separated, case-insensitive list of valid types', () => {
      const result = parseEventTypeFilter('paused, resumed ,Withdrawn');
      expect(result.requested).toEqual(['PAUSED', 'RESUMED', 'WITHDRAWN']);
      expect(result.types).toEqual(['PAUSED', 'RESUMED', 'WITHDRAWN']);
    });

    it('drops unknown types from `types` while keeping them in `requested`', () => {
      const result = parseEventTypeFilter('PAUSED,BOGUS,RESUMED');
      expect(result.requested).toEqual(['PAUSED', 'BOGUS', 'RESUMED']);
      expect(result.types).toEqual(['PAUSED', 'RESUMED']);
    });

    it('returns an empty types list when every requested value is unknown', () => {
      const result = parseEventTypeFilter('BOGUS,ALSO_BOGUS');
      expect(result.requested).toEqual(['BOGUS', 'ALSO_BOGUS']);
      expect(result.types).toEqual([]);
    });

    it('ignores non-string input', () => {
      expect(parseEventTypeFilter(undefined)).toEqual({ requested: [], types: [] });
      expect(parseEventTypeFilter(['PAUSED'])).toEqual({ requested: [], types: [] });
    });
  });

  describe('listEventsForWallet', () => {
    const ADDR = 'GADDR123XYZ456DEF789GHI012JKL345MNO678PQR901STU234VWX567YZA';

    it('builds a sender/recipient OR where-clause scoped to the wallet', async () => {
      (prisma.streamEvent.findMany as any).mockResolvedValue([]);
      (prisma.streamEvent.count as any).mockResolvedValue(0);

      await listEventsForWallet({ address: ADDR, limit: 10, offset: 0 });

      expect(prisma.streamEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { stream: { OR: [{ sender: ADDR }, { recipient: ADDR }] } },
          orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
          take: 10,
          skip: 0,
        }),
      );
      expect(prisma.streamEvent.count).toHaveBeenCalledWith({
        where: { stream: { OR: [{ sender: ADDR }, { recipient: ADDR }] } },
      });
    });

    it('adds an eventType `in` filter when types are provided', async () => {
      (prisma.streamEvent.findMany as any).mockResolvedValue([]);
      (prisma.streamEvent.count as any).mockResolvedValue(0);

      await listEventsForWallet({
        address: ADDR,
        types: ['PAUSED', 'RESUMED'],
        limit: 10,
        offset: 0,
      });

      const callArgs = (prisma.streamEvent.findMany as any).mock.calls[0][0];
      expect(callArgs.where.eventType).toEqual({ in: ['PAUSED', 'RESUMED'] });
    });

    it('omits the eventType filter when no types are provided', async () => {
      (prisma.streamEvent.findMany as any).mockResolvedValue([]);
      (prisma.streamEvent.count as any).mockResolvedValue(0);

      await listEventsForWallet({ address: ADDR, types: [], limit: 10, offset: 0 });

      const callArgs = (prisma.streamEvent.findMany as any).mock.calls[0][0];
      expect(callArgs.where.eventType).toBeUndefined();
    });

    it('applies skip/take for pagination', async () => {
      (prisma.streamEvent.findMany as any).mockResolvedValue([]);
      (prisma.streamEvent.count as any).mockResolvedValue(0);

      await listEventsForWallet({ address: ADDR, limit: 5, offset: 15 });

      expect(prisma.streamEvent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ take: 5, skip: 15 }),
      );
    });

    it('does not include the related stream by default', async () => {
      (prisma.streamEvent.findMany as any).mockResolvedValue([]);
      (prisma.streamEvent.count as any).mockResolvedValue(0);

      await listEventsForWallet({ address: ADDR, limit: 10, offset: 0 });

      const callArgs = (prisma.streamEvent.findMany as any).mock.calls[0][0];
      expect(callArgs.include).toBeUndefined();
    });

    it('includes the related stream when includeStream is true', async () => {
      (prisma.streamEvent.findMany as any).mockResolvedValue([]);
      (prisma.streamEvent.count as any).mockResolvedValue(0);

      await listEventsForWallet({ address: ADDR, limit: 10, offset: 0, includeStream: true });

      const callArgs = (prisma.streamEvent.findMany as any).mock.calls[0][0];
      expect(callArgs.include).toEqual({ stream: true });
    });

    it('computes hasMore from offset, returned count, and total', async () => {
      (prisma.streamEvent.findMany as any).mockResolvedValue(Array(10).fill({}));
      (prisma.streamEvent.count as any).mockResolvedValue(25);

      const result = await listEventsForWallet({ address: ADDR, limit: 10, offset: 0 });

      expect(result.total).toBe(25);
      expect(result.hasMore).toBe(true);
    });

    it('returns hasMore false at the end of results', async () => {
      (prisma.streamEvent.findMany as any).mockResolvedValue(Array(5).fill({}));
      (prisma.streamEvent.count as any).mockResolvedValue(20);

      const result = await listEventsForWallet({ address: ADDR, limit: 10, offset: 15 });

      expect(result.hasMore).toBe(false);
    });
  });
});
