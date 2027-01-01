import { ArrowLeftRight, Clock, GitMerge } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { Lang } from '../../lib/i18n';
import { formatMinutesHHMM } from '../../lib/transit/calendar';
import type { StationHoldInfo } from '../../lib/transit/crossings';

interface StationHoldBadgeProps {
  hold: StationHoldInfo;
  dateStr: string;
  isCurrent: boolean;
  isPassed: boolean;
  lang: Lang;
}

/**
 * Compact inline stop annotation explaining WHY a train dwells at a station:
 * - Single-track crossing (ukrižanje) with opposing train live status & link
 * - Same-direction overtake (pretjecanje)
 * - Early-arrival hold / normal scheduled dwell (no opposing train blocking)
 */
export function StationHoldBadge({
  hold,
  dateStr,
  isCurrent,
  isPassed,
  lang,
}: StationHoldBadgeProps) {
  const opp = hold.opposingTrain;

  if (hold.reason === 'crossing' || hold.reason === 'live_crossing') {
    if (!opp) return null;
    const isWarn =
      !isPassed &&
      (hold.reason === 'live_crossing' || opp.mayDelayDepartureMin >= 2);
    const isCleared = opp.status === 'cleared';

    let statusText: string;
    if (isCleared) {
      statusText = opp.confirmedCleared
        ? lang === 'hr'
          ? 'prošao · pruga slobodna'
          : 'cleared · track free'
        : lang === 'hr'
          ? `prošao (${formatMinutesHHMM(opp.liveArrMin)})`
          : `passed (${formatMinutesHHMM(opp.liveArrMin)})`;
    } else if (opp.status === 'at_station') {
      statusText =
        lang === 'hr' ? 'u kolodvoru' : 'at station';
    } else if (opp.mayDelayDepartureMin >= 2 && opp.delayMin > 0) {
      statusText =
        lang === 'hr'
          ? `kasni +${opp.delayMin}m · stiže ~${formatMinutesHHMM(opp.liveArrMin)}`
          : `delayed +${opp.delayMin}m · ETA ~${formatMinutesHHMM(opp.liveArrMin)}`;
    } else if (opp.delayMin > 0) {
      statusText =
        lang === 'hr'
          ? `stiže ~${formatMinutesHHMM(opp.liveArrMin)} (+${opp.delayMin}m)`
          : `ETA ~${formatMinutesHHMM(opp.liveArrMin)} (+${opp.delayMin}m)`;
    } else {
      statusText =
        lang === 'hr'
          ? `stiže ${formatMinutesHHMM(opp.liveArrMin)}`
          : `arr. ${formatMinutesHHMM(opp.liveArrMin)}`;
    }

    const prefix =
      hold.reason === 'live_crossing'
        ? lang === 'hr'
          ? 'Moguće ukrižanje'
          : 'Possible crossing'
        : lang === 'hr'
          ? 'Ukrižanje'
          : 'Crossing';

    return (
      <div
        className={`mt-0.5 inline-flex flex-wrap items-center gap-1 text-[11px] leading-snug ${
          isWarn
            ? 'text-[var(--status-warn)] font-medium'
            : isCleared
              ? 'text-[var(--fg-subtle)]'
              : 'text-[var(--fg-muted)]'
        }`}
      >
        <ArrowLeftRight size={11} strokeWidth={2} className="shrink-0" aria-hidden="true" />
        <span>
          {prefix} · {lang === 'hr' ? 'suprotni' : 'opposing'}{' '}
          <Link
            to={`/vlak/${encodeURIComponent(opp.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
            className="mono font-semibold text-[var(--accent-text)] hover:underline"
          >
            {opp.category} {opp.trainNumber}
          </Link>{' '}
          ({statusText})
        </span>
      </div>
    );
  }

  if (hold.reason === 'overtake' && opp) {
    return (
      <div className="mt-0.5 inline-flex flex-wrap items-center gap-1 text-[11px] leading-snug text-[var(--fg-muted)]">
        <ArrowLeftRight size={11} strokeWidth={2} className="shrink-0" aria-hidden="true" />
        <span>
          {lang === 'hr' ? 'Pretjecanje · propušta' : 'Overtake · yielding to'}{' '}
          <Link
            to={`/vlak/${encodeURIComponent(opp.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
            className="mono font-semibold text-[var(--accent-text)] hover:underline"
          >
            {opp.category} {opp.trainNumber}
          </Link>{' '}
          ({formatMinutesHHMM(opp.liveDepMin)})
        </span>
      </div>
    );
  }

  if (hold.reason === 'junction_connection' && opp) {
    const isWarn = !isPassed && opp.mayDelayDepartureMin >= 2 && opp.delayMin > 0;
    const statusText =
      opp.status === 'cleared'
        ? lang === 'hr'
          ? 'stigao / prošao'
          : 'arrived / cleared'
        : opp.status === 'at_station'
          ? lang === 'hr'
            ? 'u kolodvoru'
            : 'at station'
          : opp.delayMin > 0
            ? lang === 'hr'
              ? `iz smjera ${opp.comingFromName} · +${opp.delayMin}m, stiže ~${formatMinutesHHMM(opp.liveArrMin)}`
              : `from ${opp.comingFromName} · +${opp.delayMin}m, ETA ~${formatMinutesHHMM(opp.liveArrMin)}`
            : lang === 'hr'
              ? `iz smjera ${opp.comingFromName} · stiže ${formatMinutesHHMM(opp.liveArrMin)}`
              : `from ${opp.comingFromName} · arr. ${formatMinutesHHMM(opp.liveArrMin)}`;

    return (
      <div
        className={`mt-0.5 inline-flex flex-wrap items-center gap-1 text-[11px] leading-snug ${
          isWarn ? 'text-[var(--status-warn)] font-medium' : 'text-[var(--fg-muted)]'
        }`}
      >
        <GitMerge size={11} strokeWidth={2} className="shrink-0" aria-hidden="true" />
        <span>
          {lang === 'hr' ? 'Veza s druge grane ·' : 'Branch feeder ·'}{' '}
          <Link
            to={`/vlak/${encodeURIComponent(opp.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
            className="mono font-semibold text-[var(--accent-text)] hover:underline"
          >
            {opp.category} {opp.trainNumber}
          </Link>{' '}
          ({statusText})
        </span>
      </div>
    );
  }

  if (hold.reason === 'early_hold' && (isCurrent || !isPassed)) {
    return (
      <div className="mt-0.5 inline-flex items-center gap-1 text-[11px] leading-snug text-[var(--status-ok)]">
        <Clock size={11} strokeWidth={2} className="shrink-0" aria-hidden="true" />
        <span>
          {lang === 'hr'
            ? `Stigao ranije · čeka redovni polazak (${formatMinutesHHMM(hold.scheduledDepMin)})`
            : `Arrived early · waiting for scheduled departure (${formatMinutesHHMM(hold.scheduledDepMin)})`}
        </span>
      </div>
    );
  }

  if (hold.reason === 'scheduled_dwell' && (isCurrent || (!isPassed && hold.effectiveDwellMin >= 5))) {
    return (
      <div className="mt-0.5 inline-flex items-center gap-1 text-[11px] leading-snug text-[var(--fg-subtle)]">
        <Clock size={11} strokeWidth={1.75} className="shrink-0" aria-hidden="true" />
        <span>
          {isCurrent
            ? lang === 'hr'
              ? `Čeka redovni polazak u ${formatMinutesHHMM(hold.estimatedDepMin)} (bez ukrižanja)`
              : `Waiting for scheduled departure at ${formatMinutesHHMM(hold.estimatedDepMin)} (no crossing)`
            : lang === 'hr'
              ? `Redovno zadržavanje ${hold.effectiveDwellMin} min (polazak ${formatMinutesHHMM(hold.estimatedDepMin)})`
              : `Scheduled ${hold.effectiveDwellMin} min dwell (dep. ${formatMinutesHHMM(hold.estimatedDepMin)})`}
        </span>
      </div>
    );
  }

  return null;
}

interface ActiveStationHoldBannerProps {
  hold: StationHoldInfo;
  dateStr: string;
  lang: Lang;
  nowMin?: number;
}

/**
 * Live contextual callout shown on TrainPage ONLY while the train is currently stopped at a station,
 * clearly distinguishing "waiting for scheduled departure time" vs "waiting for an opposing train on single track".
 */
export function ActiveStationHoldBanner({
  hold,
  dateStr,
  lang,
  nowMin,
}: ActiveStationHoldBannerProps) {
  const opp = hold.opposingTrain;
  const depIsPast = nowMin !== undefined && nowMin > hold.estimatedDepMin + 1;

  if ((hold.reason === 'crossing' || hold.reason === 'live_crossing') && opp) {
    const delayed = opp.mayDelayDepartureMin >= 2;
    const cleared = opp.status === 'cleared';
    const atStation = opp.status === 'at_station';
    const depSuffixHr = depIsPast ? '' : ` (polazak ${formatMinutesHHMM(hold.estimatedDepMin)})`;
    const depSuffixEn = depIsPast ? '' : ` (dep. ${formatMinutesHHMM(hold.estimatedDepMin)})`;

    let headline: string;
    let body: string;

    if (cleared) {
      headline =
        lang === 'hr'
          ? `Ukrižanje u ${hold.stopName} završeno${depIsPast ? '' : ` · polazak ${formatMinutesHHMM(hold.estimatedDepMin)}`}`
          : `Crossing at ${hold.stopName} cleared${depIsPast ? '' : ` · departs ${formatMinutesHHMM(hold.estimatedDepMin)}`}`;
      body =
        lang === 'hr'
          ? `Suprotni vlak ${opp.category} ${opp.trainNumber} je oslobodio prugu.`
          : `Opposing train ${opp.category} ${opp.trainNumber} has cleared the track.`;
    } else if (atStation && opp.confirmedAtThisStation) {
      headline =
        lang === 'hr'
          ? `Suprotni vlak ${opp.category} ${opp.trainNumber} stigao u ${hold.stopName}`
          : `Opposing train ${opp.category} ${opp.trainNumber} arrived at ${hold.stopName}`;
      body =
        lang === 'hr'
          ? `Pruga iz smjera ${opp.comingFromName} se oslobađa (čeka se polazak).`
          : `Single track from ${opp.comingFromName} is clearing (awaiting departure).`;
    } else if (atStation) {
      headline =
        lang === 'hr'
          ? `Ukrižanje u ${hold.stopName}${depSuffixHr}`
          : `Crossing at ${hold.stopName}${depSuffixEn}`;
      body =
        lang === 'hr'
          ? `Suprotni vlak ${opp.category} ${opp.trainNumber} (iz smjera ${opp.comingFromName}) očekivan je ~${formatMinutesHHMM(opp.liveArrMin)} · još bez HŽPP potvrde dolaska${opp.confirmedStopName ? ` (zadnje: ${opp.confirmedStopName})` : ''}.`
          : `Opposing train ${opp.category} ${opp.trainNumber} (from ${opp.comingFromName}) expected ~${formatMinutesHHMM(opp.liveArrMin)} · awaiting HŽPP arrival confirmation${opp.confirmedStopName ? ` (last: ${opp.confirmedStopName})` : ''}.`;
    } else {
      headline =
        lang === 'hr'
          ? `Čeka ukrižanje u ${hold.stopName}${depSuffixHr}`
          : `Holding for crossing at ${hold.stopName}${depSuffixEn}`;
      body =
        lang === 'hr'
          ? `Suprotni vlak ${opp.category} ${opp.trainNumber} (iz smjera ${opp.comingFromName}) stiže ~${formatMinutesHHMM(opp.liveArrMin)}${opp.confirmedStopName ? ` · potvrđen u ${opp.confirmedStopName}` : ''}${delayed ? ` · moguć polazak ~${opp.mayDelayDepartureMin} min kasnije` : ''}.`
          : `Opposing train ${opp.category} ${opp.trainNumber} (from ${opp.comingFromName}) ETA ~${formatMinutesHHMM(opp.liveArrMin)}${opp.confirmedStopName ? ` · confirmed at ${opp.confirmedStopName}` : ''}${delayed ? ` · departure may slip ~${opp.mayDelayDepartureMin} min` : ''}.`;
    }

    return (
      <section
        className={`rounded-[var(--radius-md)] border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs ${
          delayed
            ? 'border-[var(--status-warn)]/50 bg-[var(--status-warn-soft)]'
            : 'border-[var(--border-strong)] bg-[var(--surface)]'
        }`}
      >
        <div className="flex items-start gap-2 min-w-0">
          <ArrowLeftRight
            size={15}
            strokeWidth={2}
            className={`shrink-0 mt-0.5 ${delayed ? 'text-[var(--status-warn)]' : 'text-[var(--accent-text)]'}`}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="font-semibold text-[var(--fg)]">{headline}</div>
            <div className="text-[var(--fg-muted)] mt-0.5">{body}</div>
          </div>
        </div>
        <Link
          to={`/vlak/${encodeURIComponent(opp.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
          className="btn-ghost !min-h-[30px] !px-2.5 text-xs shrink-0"
        >
          {lang === 'hr' ? `Prati ${opp.trainNumber}` : `Track ${opp.trainNumber}`}
        </Link>
      </section>
    );
  }

  if (hold.reason === 'junction_connection' && opp) {
    const delayed = opp.mayDelayDepartureMin >= 2 && opp.delayMin > 0;
    return (
      <section
        className={`rounded-[var(--radius-md)] border px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs ${
          delayed
            ? 'border-[var(--status-warn)]/50 bg-[var(--status-warn-soft)]'
            : 'border-[var(--border-strong)] bg-[var(--surface)]'
        }`}
      >
        <div className="flex items-start gap-2 min-w-0">
          <GitMerge
            size={15}
            strokeWidth={2}
            className={`shrink-0 mt-0.5 ${delayed ? 'text-[var(--status-warn)]' : 'text-[var(--accent-text)]'}`}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <div className="font-semibold text-[var(--fg)]">
              {lang === 'hr'
                ? `Spajanje linija u ${hold.stopName} (polazak ${formatMinutesHHMM(hold.estimatedDepMin)})`
                : `Branch connection at ${hold.stopName} (dep. ${formatMinutesHHMM(hold.estimatedDepMin)})`}
            </div>
            <div className="text-[var(--fg-muted)] mt-0.5">
              {lang === 'hr'
                ? `Vezna linija ${opp.category} ${opp.trainNumber} (iz smjera ${opp.comingFromName}) stiže ~${formatMinutesHHMM(opp.liveArrMin)}${opp.delayMin > 0 ? ` (+${opp.delayMin}m)` : ''}${opp.confirmedStopName ? ` · potvrđena u ${opp.confirmedStopName}` : ''}${delayed ? ' · moguće čekanje veze' : ''}.`
                : `Feeder ${opp.category} ${opp.trainNumber} (from ${opp.comingFromName}) ETA ~${formatMinutesHHMM(opp.liveArrMin)}${opp.delayMin > 0 ? ` (+${opp.delayMin}m)` : ''}${opp.confirmedStopName ? ` · confirmed at ${opp.confirmedStopName}` : ''}${delayed ? ' · may hold for transfer' : ''}.`}
            </div>
          </div>
        </div>
        <Link
          to={`/vlak/${encodeURIComponent(opp.trainNumber)}?date=${encodeURIComponent(dateStr)}`}
          className="btn-ghost !min-h-[30px] !px-2.5 text-xs shrink-0"
        >
          {lang === 'hr' ? `Prati ${opp.trainNumber}` : `Track ${opp.trainNumber}`}
        </Link>
      </section>
    );
  }

  if (hold.reason === 'early_hold' || hold.reason === 'scheduled_dwell') {
    return (
      <section className="rounded-[var(--radius-md)] border border-[var(--border)] bg-[var(--surface)] px-3.5 py-2.5 flex items-center gap-2 text-xs text-[var(--fg-muted)]">
        <Clock size={15} strokeWidth={1.75} className="text-[var(--accent-text)] shrink-0" aria-hidden="true" />
        <span>
          <strong className="text-[var(--fg)]">
            {hold.reason === 'early_hold'
              ? lang === 'hr'
                ? `Vlak je u ${hold.stopName} stigao ranije`
                : `Train arrived early at ${hold.stopName}`
              : lang === 'hr'
                ? `Redovno zadržavanje u ${hold.stopName}`
                : `Scheduled hold at ${hold.stopName}`}
          </strong>{' '}
          ·{' '}
          {lang === 'hr'
            ? `čeka redovno vrijeme polaska u ${formatMinutesHHMM(hold.estimatedDepMin)} (nema zakazanog ukrižanja s drugim vlakom).`
            : `waiting for scheduled departure at ${formatMinutesHHMM(hold.estimatedDepMin)} (no opposing crossing scheduled).`}
        </span>
      </section>
    );
  }

  return null;
}
