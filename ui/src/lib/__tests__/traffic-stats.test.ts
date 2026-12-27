import { describe, it, expect } from 'vitest';
import {
  requestsSparkline,
  totalRequests,
  totalBytes,
  errorRate,
  topPathsAcrossWindow,
  formatBytes,
} from '../traffic-stats';
import type { TrafficStats } from '@fd/shared';

function day(over: Partial<TrafficStats> = {}): TrafficStats {
  return {
    day: '2026-08-24',
    projectId: 'p1',
    serviceId: null,
    requests: 0,
    bytesOut: 0,
    status2xx: 0,
    status3xx: 0,
    status4xx: 0,
    status5xx: 0,
    topPaths: [],
    ...over,
  };
}

describe('requestsSparkline', () => {
  it('maps each day to its request count, preserving order', () => {
    const stats = [day({ requests: 10 }), day({ requests: 20 }), day({ requests: 5 })];
    expect(requestsSparkline(stats)).toEqual([10, 20, 5]);
  });
});

describe('totalRequests / totalBytes', () => {
  it('sums across days', () => {
    const stats = [day({ requests: 10, bytesOut: 100 }), day({ requests: 5, bytesOut: 50 })];
    expect(totalRequests(stats)).toBe(15);
    expect(totalBytes(stats)).toBe(150);
  });
});

describe('errorRate', () => {
  it('is null with no requests in the window', () => {
    expect(errorRate([])).toBeNull();
    expect(errorRate([day({ requests: 0 })])).toBeNull();
  });

  it('divides 4xx+5xx by total requests', () => {
    const stats = [day({ requests: 100, status2xx: 90, status4xx: 8, status5xx: 2 })];
    expect(errorRate(stats)).toBe(0.1);
  });
});

describe('topPathsAcrossWindow', () => {
  it('merges per-day top paths and re-ranks by total count', () => {
    const stats = [
      day({
        topPaths: [
          { path: '/', count: 10 },
          { path: '/a', count: 3 },
        ],
      }),
      day({
        topPaths: [
          { path: '/', count: 5 },
          { path: '/b', count: 20 },
        ],
      }),
    ];

    const merged = topPathsAcrossWindow(stats);

    expect(merged[0]).toEqual({ path: '/b', count: 20 });
    expect(merged[1]).toEqual({ path: '/', count: 15 });
    expect(merged[2]).toEqual({ path: '/a', count: 3 });
  });

  it('caps at the given limit', () => {
    const stats = [
      day({
        topPaths: [
          { path: '/a', count: 5 },
          { path: '/b', count: 4 },
          { path: '/c', count: 3 },
        ],
      }),
    ];

    expect(topPathsAcrossWindow(stats, 2)).toHaveLength(2);
  });

  it('empty for an empty window', () => {
    expect(topPathsAcrossWindow([])).toEqual([]);
  });
});

describe('formatBytes', () => {
  it('formats zero and small byte counts', () => {
    expect(formatBytes(0)).toBe('0 Б');
    expect(formatBytes(500)).toBe('500 Б');
  });

  it('formats KB/MB/GB with one decimal', () => {
    expect(formatBytes(1536)).toBe('1.5 КБ');
    expect(formatBytes(5 * 1024 * 1024)).toBe('5.0 МБ');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.5 ГБ');
  });
});
