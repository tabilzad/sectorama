import { Link } from 'react-router-dom';
import type { SpeedTrend } from '@sectorama/shared';

/**
 * The drive's read speed against its own usual speed, from its benchmark runs.
 * The badge sits in the drive header and appears only when the drive is
 * slower than usual; the note on the Benchmarks tab explains the trend in
 * every state, including how many runs are still needed.
 */

const mbps = (bps: number | null): string => (bps === null ? '—' : `${Math.round(bps / 1e6)} MB/s`);

const measurement = (t: SpeedTrend): string =>
  t.metric === 'curve' ? 'average read speed across the disk' : 'sequential read speed';

export function SpeedTrendBadge({ trend, onClick }: { trend: SpeedTrend | undefined; onClick?: () => void }) {
  if (trend?.status !== 'slower') return null;
  return (
    <button
      type="button"
      onClick={onClick}
      title={
        `The last runs averaged ${mbps(trend.recentBps)}, ${trend.dropPercent}% below this drive's usual ` +
        `${mbps(trend.baselineBps)}. A drive that slows down can be failing before SMART reports it.`
      }
      className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold
                 bg-warn/15 text-warn border border-warn/30 hover:bg-warn/25 transition-colors"
    >
      <span aria-hidden="true">🐢</span> Slower than usual
    </button>
  );
}

/**
 * Who hears about a slowdown. Channels made before slowdown alerts existed are
 * not subscribed to them, so the note must not promise an alert nobody gets.
 */
function AlertHint({ trend }: { trend: SpeedTrend }) {
  if (trend.alertChannels > 0) return null;
  return (
    <>
      {' '}No alert channel is subscribed to this yet: turn on <span className="text-gray-300">Slower than usual</span> for
      a channel on the <Link to="/notifications" className="text-accent hover:underline">Alerts</Link> page to be told.
    </>
  );
}

export function SpeedTrendNote({ trend }: { trend: SpeedTrend | undefined }) {
  if (!trend) return null;

  if (trend.status === 'insufficient') {
    if (trend.runsNeeded === 0) return null;
    return (
      <p className="text-xs text-gray-500">
        Speed trend: after {trend.runsNeeded} more completed run{trend.runsNeeded === 1 ? '' : 's'}, Sectorama
        learns this drive's usual speed and can tell when it slows down.
        <AlertHint trend={trend} />
      </p>
    );
  }

  if (trend.status === 'slower') {
    return (
      <div className="rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-xs text-warn" role="status">
        <span className="font-semibold">Slower than usual.</span>{' '}
        The last runs averaged {mbps(trend.recentBps)} {measurement(trend)}, {trend.dropPercent}% below this
        drive's usual {mbps(trend.baselineBps)}. A drive that slows down can be failing before SMART reports it:
        check the SMART tab for growing reallocated or pending sectors, and the cable and port.
        <AlertHint trend={trend} />
      </div>
    );
  }

  return (
    <p className="text-xs text-gray-500">
      Speed trend: normal. Usual {measurement(trend)} {mbps(trend.baselineBps)}; two runs in a row more than{' '}
      {trend.thresholdPercent}% below it count as a slowdown
      {trend.alertChannels > 0
        ? `, and ${trend.alertChannels === 1 ? 'your alert channel' : `your ${trend.alertChannels} alert channels`} will be told.`
        : '.'}
      <AlertHint trend={trend} />
    </p>
  );
}
