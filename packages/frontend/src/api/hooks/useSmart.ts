import { useQuery } from '@tanstack/react-query';
import { api } from '../client';
import { API } from '../endpoints';
import type { SmartReading } from '@sectorama/shared';

export function useSmartData(driveId: number | null) {
  return useQuery<SmartReading>({
    queryKey:  ['smart', driveId],
    queryFn:   () => api.get<SmartReading>(API.disks.smart(driveId!)).then(r => r.data),
    enabled:   driveId !== null,
    // The WS live-feed pushes the full SmartReading on every scheduled poll via
    // queryClient.setQueryData — no polling needed here. staleTime: Infinity prevents
    // React Query from re-fetching on window focus or component remount.
    staleTime: Infinity,
  });
}

/** One point of a SMART history chart, as the history endpoint returns it. */
export interface SmartHistoryPoint {
  timestamp: string;
  attrId:    number;
  name:      string;
  value:     number;
  rawValue:  number;
  /** Long ranges only: the highest value of the window this point summarises. */
  peak?:     number;
}

export function useSmartHistory(
  driveId: number | null,
  attr: string | null,
  from = '-7d',
  to = 'now()',
) {
  return useQuery<SmartHistoryPoint[]>({
    queryKey:  ['smart-history', driveId, attr, from, to],
    queryFn:   () =>
      api.get(API.disks.smartHistory(driveId!), { params: { attr, from, to } }).then(r => r.data),
    enabled:   driveId !== null,
    staleTime: 60 * 1_000,
  });
}

/**
 * When a drive's history of an attribute begins, in either store; null when it
 * has none. Only fetched when asked (`enabled`), to explain an empty chart.
 */
export function useSmartHistoryFirst(driveId: number, attr: string, enabled: boolean) {
  return useQuery<{ firstReadingAt: string | null }>({
    queryKey:  ['smart-history-first', driveId, attr],
    queryFn:   () =>
      api.get(API.disks.smartHistoryFirst(driveId), { params: { attr } }).then(r => r.data),
    enabled,
    staleTime: 5 * 60 * 1_000,
  });
}
