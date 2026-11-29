import type { ReactNode } from 'react';
import { useQueryClient, type UseQueryResult } from '@tanstack/react-query';
import { RUNTIME_SETTINGS_DEFAULTS } from '@sectorama/shared';
import { useSmartHistoryFirst, type SmartHistoryPoint } from '@/api/hooks/useSmart.ts';
import { useRuntimeSettings } from '@/api/hooks/useSettings';
import SmartAttributeChart, { type TempZoneConfig } from '../../components/charts/SmartAttributeChart';

/**
 * Everything a SMART history chart area can show: a placeholder while loading,
 * an error with a way to retry, an explanation when there is nothing to draw,
 * or the chart itself. Shared by the single-drive and all-drives views so both
 * explain an empty or failed chart the same way.
 */

interface HistoryChartBodyProps {
  driveId:     number;
  attr:        string;
  attrLabel:   string;
  /** The range shown, as its button reads ("24 hours"), or null for All. */
  rangeLabel:  string | null;
  history:     UseQueryResult<SmartHistoryPoint[]>;
  loading:     ReactNode;
  height?:     number;
  zoneConfig?: TempZoneConfig;
  /** Switches the page to the All range; offered when older history exists. */
  onShowAll?:  () => void;
}

export default function HistoryChartBody({
  driveId, attr, attrLabel, rangeLabel, history, loading, height, zoneConfig, onShowAll,
}: HistoryChartBodyProps) {
  const queryClient = useQueryClient();

  // A failure is rarely one chart's alone (the server was down or restarting),
  // so Retry reloads every chart on the page that failed, not just this one:
  // with twelve drives in the All view, one click instead of twelve.
  const retryFailed = () => queryClient.refetchQueries({
    queryKey:  ['smart-history'],
    type:      'active',
    predicate: q => q.state.status === 'error',
  });

  if (history.isPending) return <>{loading}</>;

  if (history.isError) {
    return (
      <StateMessage
        tone="error"
        title="Couldn't load SMART history"
        detail={describeError(history.error.message)}
        action={
          <ActionButton onClick={() => void retryFailed()} disabled={history.isFetching}>
            {history.isFetching ? 'Retrying…' : 'Retry'}
          </ActionButton>
        }
      />
    );
  }

  if (history.data.length === 0) {
    return <EmptyHistory driveId={driveId} attr={attr} attrLabel={attrLabel} rangeLabel={rangeLabel} onShowAll={onShowAll} />;
  }

  return <SmartAttributeChart points={history.data} attrName={attr} height={height} zoneConfig={zoneConfig} />;
}

// ─── Empty ────────────────────────────────────────────────────────────────────

interface EmptyHistoryProps {
  driveId:    number;
  attr:       string;
  attrLabel:  string;
  rangeLabel: string | null;
  onShowAll?: () => void;
}

/**
 * Says why there is nothing to draw: the drive has no history of this
 * attribute yet, or has some but none in this range, in which case it says
 * how far back the history goes and offers to show all of it.
 */
function EmptyHistory({ driveId, attr, attrLabel, rangeLabel, onShowAll }: EmptyHistoryProps) {
  const first   = useSmartHistoryFirst(driveId, attr, true);
  const polling = useRuntimeSettings().data?.settings.smartPolling ?? RUNTIME_SETTINGS_DEFAULTS.smartPolling;

  const pollNote =
    `SMART readings are recorded at every scheduled poll (${formatInterval(polling.intervalMinutes)}` +
    `${polling.skipStandby ? ', skipping drives in standby' : ''}).`;

  const firstAt = first.data?.firstReadingAt ?? null;

  // Older history exists, just none in the range shown.
  if (firstAt !== null && rangeLabel !== null) {
    return (
      <StateMessage
        title={`No ${attrLabel} readings in the last ${rangeLabel}`}
        detail={
          `This drive's history goes back to ${formatDate(firstAt)}. It may have been in standby ` +
          `or disconnected for this whole period. ${pollNote}`
        }
        action={onShowAll && <ActionButton onClick={onShowAll}>Show all history</ActionButton>}
      />
    );
  }

  // Still finding out, or the lookup failed: say only what is certain.
  if (first.isPending || first.isError) {
    return (
      <StateMessage
        title={rangeLabel ? `No ${attrLabel} readings in the last ${rangeLabel}` : `No ${attrLabel} readings`}
        detail={pollNote}
      />
    );
  }

  return (
    <StateMessage
      title={`No ${attrLabel} readings recorded for this drive yet`}
      detail={`${pollNote} A drive that does not report this attribute will not show it.`}
    />
  );
}

// ─── Pieces ───────────────────────────────────────────────────────────────────

function StateMessage({ title, detail, action, tone = 'info' }: {
  title:   string;
  detail:  string;
  action?: ReactNode;
  tone?:   'info' | 'error';
}) {
  return (
    <div className="flex flex-col items-center text-center py-10 px-4 gap-2" role={tone === 'error' ? 'alert' : 'status'}>
      <p className={`text-sm font-medium ${tone === 'error' ? 'text-red-400' : 'text-gray-300'}`}>{title}</p>
      <p className="text-xs text-gray-500 max-w-lg">{detail}</p>
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

function ActionButton({ onClick, disabled, children }: { onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="px-3 py-1.5 text-xs rounded-lg border border-surface-300 text-gray-300
                 hover:border-accent/50 hover:text-white transition-colors
                 disabled:opacity-50 disabled:cursor-not-allowed"
    >
      {children}
    </button>
  );
}

/**
 * The server's own error message when it sent one. Without one (the server is
 * down, restarting, or behind a proxy that gave up), axios only knows the
 * status code, which tells a user nothing, so say what it means instead.
 */
function describeError(message: string): string {
  if (/^Request failed with status code 5\d\d$|^Network Error$|timeout/i.test(message)) {
    return "The Sectorama server didn't answer. It may be restarting; try again in a moment.";
  }
  return message;
}

function formatInterval(minutes: number): string {
  if (minutes < 60)   return `every ${minutes} min`;
  if (minutes < 1440) return `every ${minutes / 60} h`;
  return 'once a day';
}

function formatDate(iso: string): string {
  return new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}
