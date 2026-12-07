import type { Lang } from '../i18n';

export const TRIP_LOG_STORAGE_KEY = 'kadvlak-triplog-v1';
const MAX_SAVED_RIDES = 50;

export interface SavedRide {
  id: string;
  trainNumber: string;
  category: string;
  fromName: string;
  toName: string;
  dateStr: string;
  distanceKm: number;
  durationMin: number;
  delayMinutes: number | null;
  savedAt: string;
}

interface SimpleStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function getLocalStorage(): SimpleStorage | null {
  const g = globalThis as { localStorage?: SimpleStorage };
  return g.localStorage ?? null;
}

export function loadTripLog(): SavedRide[] {
  try {
    const storage = getLocalStorage();
    if (!storage) return [];
    const raw = storage.getItem(TRIP_LOG_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is SavedRide =>
        Boolean(item) &&
        typeof item.id === 'string' &&
        typeof item.trainNumber === 'string' &&
        typeof item.fromName === 'string' &&
        typeof item.toName === 'string' &&
        typeof item.distanceKm === 'number',
    );
  } catch {
    return [];
  }
}

export function saveTripLog(entries: SavedRide[]): void {
  try {
    const storage = getLocalStorage();
    if (!storage) return;
    storage.setItem(
      TRIP_LOG_STORAGE_KEY,
      JSON.stringify(entries.slice(0, MAX_SAVED_RIDES)),
    );
  } catch {
    // ignore quota / private mode
  }
}

export function addTripLogEntry(
  entry: Omit<SavedRide, 'id' | 'savedAt'>,
): SavedRide[] {
  const existing = loadTripLog();
  const nextItem: SavedRide = {
    ...entry,
    id: `${entry.dateStr}-${entry.trainNumber}-${Date.now()}`,
    savedAt: new Date().toISOString(),
  };
  const next = [nextItem, ...existing].slice(0, MAX_SAVED_RIDES);
  saveTripLog(next);
  return next;
}

export function removeTripLogEntry(id: string): SavedRide[] {
  const next = loadTripLog().filter((item) => item.id !== id);
  saveTripLog(next);
  return next;
}

export function clearTripLog(): void {
  try {
    const storage = getLocalStorage();
    storage?.removeItem(TRIP_LOG_STORAGE_KEY);
  } catch {
    // ignore
  }
}

export interface CompensationInfo {
  percent: 25 | 50;
  thresholdMin: 60 | 120;
  recipient: string;
  emailSubject: string;
  emailBody: string;
  mailtoHref: string;
}

/**
 * Computes EU Regulation 2021/782 statutory rail delay compensation tier
 * (25% for 60-119 min delay, 50% for 120+ min delay; HŽPP minimum payout ~4 €)
 * and prepares a ready-to-send claim draft for reklamacije@hzpp.hr.
 */
export function buildCompensationInfo(params: {
  trainNumber: string;
  category: string;
  originName: string;
  destinationName: string;
  dateStr: string;
  delayMinutes: number;
  lang: Lang;
}): CompensationInfo | null {
  const { trainNumber, category, originName, destinationName, dateStr, delayMinutes, lang } = params;
  if (!Number.isFinite(delayMinutes) || delayMinutes < 60) return null;

  const percent: 25 | 50 = delayMinutes >= 120 ? 50 : 25;
  const thresholdMin: 60 | 120 = delayMinutes >= 120 ? 120 : 60;
  const recipient = 'reklamacije@hzpp.hr';
  const roundedDelay = Math.round(delayMinutes);

  const emailSubject =
    lang === 'hr'
      ? `Zahtjev za naknadu zbog kašnjenja vlaka ${category} ${trainNumber} (${dateStr})`
      : `Delay compensation claim — Train ${category} ${trainNumber} (${dateStr})`;

  const emailBody =
    lang === 'hr'
      ? [
          'Poštovani,',
          '',
          `sukladno Uredbi (EU) 2021/782 o pravima i obvezama putnika u željezničkom prometu podnosim zahtjev za naknadu od ${percent}% cijene karte zbog kašnjenja vlaka:`,
          '',
          `- Vlak: ${category} ${trainNumber}`,
          `- Relacija: ${originName} – ${destinationName}`,
          `- Datum putovanja: ${dateStr}`,
          `- Zabilježeno kašnjenje: +${roundedDelay} min`,
          '- Broj karte / narudžbe: [upisati broj karte]',
          '- Ime i prezime: [upisati]',
          '- IBAN za isplatu: [upisati IBAN]',
          '',
          'U privitku dostavljam presliku/PDF kupljene karte.',
          '',
          'Lijep pozdrav,',
          '[Ime i prezime]',
        ].join('\n')
      : [
          'Dear HŽPP Customer Support,',
          '',
          `Under Regulation (EU) 2021/782 on rail passengers' rights and obligations, I am requesting a ${percent}% ticket compensation due to a train delay:`,
          '',
          `- Train: ${category} ${trainNumber}`,
          `- Route: ${originName} – ${destinationName}`,
          `- Travel date: ${dateStr}`,
          `- Recorded delay: +${roundedDelay} min`,
          '- Ticket / order number: [enter ticket number]',
          '- Full name: [enter name]',
          '- IBAN for refund: [enter IBAN]',
          '',
          'A copy/PDF of the ticket is attached.',
          '',
          'Kind regards,',
          '[Your name]',
        ].join('\n');

  const mailtoHref = `mailto:${recipient}?subject=${encodeURIComponent(emailSubject)}&body=${encodeURIComponent(emailBody)}`;

  return {
    percent,
    thresholdMin,
    recipient,
    emailSubject,
    emailBody,
    mailtoHref,
  };
}
