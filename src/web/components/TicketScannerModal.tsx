import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowRight,
  Camera,
  FileText,
  Lock,
  ScanLine,
  Upload,
  X,
} from 'lucide-react';
import { formatShortHumanDate, type Lang } from '../../lib/i18n';
import {
  parseHzppTicketPayload,
  type ParsedHzppTicket,
} from '../../lib/transit/ticketParser';
import type { ScheduleBundle } from '../../lib/transit/types';

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

type BarcodeDetectorCtor = new (options?: { formats?: string[] }) => BarcodeDetectorLike;

function getBarcodeDetectorCtor(): BarcodeDetectorCtor | null {
  if (typeof window === 'undefined') return null;
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  return typeof ctor === 'function' ? ctor : null;
}

interface TicketScannerModalProps {
  lang: Lang;
  schedule: ScheduleBundle | null;
  onClose: () => void;
}

export default function TicketScannerModal({
  lang,
  schedule,
  onClose,
}: TicketScannerModalProps) {
  const navigate = useNavigate();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [cameraActive, setCameraActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ParsedHzppTicket | null>(null);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState('');

  const supportsCameraScan =
    typeof navigator !== 'undefined' &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    Boolean(getBarcodeDetectorCtor());

  const stopCamera = () => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    setCameraActive(false);
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopCamera();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('keydown', onKey);
      stopCamera();
    };
  }, [onClose]);

  const handleParsed = (parsed: ParsedHzppTicket) => {
    if (!parsed.targetUrl) {
      setResult(null);
      setError(
        lang === 'hr'
          ? 'Nismo uspjeli prepoznati broj vlaka ni kolodvore na karti. Pokušaj s PDF kartom ili zalijepi tekst karte.'
          : 'Could not recognize train number or stations from this ticket. Try uploading the HŽPP PDF ticket or pasting its text.',
      );
      return;
    }
    setError(null);
    setResult(parsed);
  };

  const startCamera = async () => {
    if (!schedule) return;
    const Detector = getBarcodeDetectorCtor();
    if (!Detector) return;
    setError(null);
    setResult(null);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraActive(true);

      const detector = new Detector({ formats: ['aztec', 'qr_code'] });
      window.setTimeout(() => {
        if (videoRef.current) {
          videoRef.current.srcObject = stream;
          videoRef.current.play().catch(() => {});
        }
      }, 60);

      const scanLoop = async () => {
        if (!streamRef.current || !videoRef.current) return;
        if (videoRef.current.readyState >= 2) {
          try {
            const codes = await detector.detect(videoRef.current);
            const raw = codes.find((c) => c.rawValue)?.rawValue;
            if (raw) {
              stopCamera();
              const parsed = await parseHzppTicketPayload(raw, schedule);
              handleParsed(parsed);
              return;
            }
          } catch {
            // Keep scanning smoothly
          }
        }
        if (streamRef.current) {
          window.setTimeout(scanLoop, 280);
        }
      };
      window.setTimeout(scanLoop, 450);
    } catch {
      stopCamera();
      setError(
        lang === 'hr'
          ? 'Pristup kameri nije dopušten. Možeš umjesto toga učitati PDF ili sliku karte.'
          : 'Camera permission was denied. You can upload a PDF or photo of the ticket instead.',
      );
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || !schedule) return;
    stopCamera();
    setBusy(true);
    setError(null);
    setResult(null);

    try {
      const lower = file.name.toLowerCase();
      if (file.type === 'application/pdf' || lower.endsWith('.pdf')) {
        const buf = new Uint8Array(await file.arrayBuffer());
        const parsed = await parseHzppTicketPayload(buf, schedule);
        handleParsed(parsed);
      } else if (file.type.startsWith('image/')) {
        const Detector = getBarcodeDetectorCtor();
        if (!Detector || typeof createImageBitmap === 'undefined') {
          setError(
            lang === 'hr'
              ? 'Ovaj preglednik ne podržava skeniranje Aztec barkoda sa slike. Učitaj HŽPP PDF kartu ili zalijepi tekst karte.'
              : 'This browser does not support Aztec barcode decoding from images. Upload the HŽPP PDF ticket or paste ticket text.',
          );
        } else {
          const bmp = await createImageBitmap(file);
          try {
            const detector = new Detector({ formats: ['aztec', 'qr_code'] });
            const codes = await detector.detect(bmp);
            const raw = codes.find((c) => c.rawValue)?.rawValue;
            if (!raw) {
              setError(
                lang === 'hr'
                  ? 'Aztec / QR kod nije pronađen na slici. Pokušaj s oštrijom fotografijom ili PDF kartom.'
                  : 'No Aztec / QR barcode found in the image. Try a sharper photo or upload the PDF ticket.',
              );
            } else {
              const parsed = await parseHzppTicketPayload(raw, schedule);
              handleParsed(parsed);
            }
          } finally {
            bmp.close();
          }
        }
      } else {
        const text = await file.text();
        const parsed = await parseHzppTicketPayload(text, schedule);
        handleParsed(parsed);
      }
    } catch {
      setError(
        lang === 'hr'
          ? 'Nije moguće pročitati odabranu datoteku.'
          : 'Could not read the selected file.',
      );
    } finally {
      setBusy(false);
    }
  };

  const handlePasteSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!schedule || !pasteText.trim()) return;
    setBusy(true);
    try {
      const parsed = await parseHzppTicketPayload(pasteText, schedule);
      handleParsed(parsed);
    } finally {
      setBusy(false);
    }
  };

  const openTarget = () => {
    if (!result?.targetUrl) return;
    stopCamera();
    onClose();
    navigate(result.targetUrl);
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={lang === 'hr' ? 'Skeniraj HŽPP kartu' : 'Scan HŽPP ticket'}
      className="sheet-backdrop fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 p-0 sm:p-4"
      onClick={(e) => {
        if (e.target === e.currentTarget) {
          stopCamera();
          onClose();
        }
      }}
    >
      <div className="sheet-panel w-full sm:max-w-md rounded-t-[var(--radius-lg)] sm:rounded-[var(--radius-lg)] border border-[var(--border-strong)] bg-[var(--bg)] p-4 sm:p-5 flex flex-col gap-4 max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--border)]">
          <div className="flex items-center gap-2">
            <ScanLine size={17} strokeWidth={2} className="text-[var(--accent-text)]" aria-hidden="true" />
            <h2 className="text-base font-bold text-[var(--fg)]">
              {lang === 'hr' ? 'Očitaj HŽPP kartu' : 'Read HŽPP ticket'}
            </h2>
          </div>
          <button
            type="button"
            onClick={() => {
              stopCamera();
              onClose();
            }}
            aria-label={lang === 'hr' ? 'Zatvori' : 'Close'}
            className="btn-ghost !min-h-[32px] !px-2"
          >
            <X size={16} strokeWidth={2} aria-hidden="true" />
          </button>
        </div>

        <p className="text-xs text-[var(--fg-muted)] leading-relaxed m-0">
          {lang === 'hr'
            ? 'Skeniraj Aztec barkod kamerom ili učitaj HŽPP PDF kartu kako bi odmah otvorio točan vlak i svoju dionicu.'
            : 'Scan the Aztec barcode with your camera or upload an HŽPP PDF ticket to jump straight to your train and segment.'}
        </p>

        {/* Primary Action Buttons */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          {supportsCameraScan && (
            <button
              type="button"
              onClick={cameraActive ? stopCamera : startCamera}
              className={`min-h-[42px] px-3 rounded-[var(--radius-sm)] text-xs font-semibold border flex items-center justify-center gap-2 cursor-pointer ${
                cameraActive
                  ? 'border-[var(--status-warn)] bg-[var(--status-warn-soft)] text-[var(--status-warn)]'
                  : 'border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)] hover:bg-[var(--surface-hover)]'
              }`}
            >
              <Camera size={15} strokeWidth={1.75} aria-hidden="true" />
              <span>
                {cameraActive
                  ? lang === 'hr'
                    ? 'Zaustavi kameru'
                    : 'Stop camera'
                  : lang === 'hr'
                    ? 'Skeniraj kamerom'
                    : 'Scan with camera'}
              </span>
            </button>
          )}

          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={busy}
            className={`min-h-[42px] px-3 rounded-[var(--radius-sm)] text-xs font-semibold border border-[var(--border-strong)] bg-[var(--surface)] text-[var(--fg)] hover:bg-[var(--surface-hover)] flex items-center justify-center gap-2 cursor-pointer ${
              !supportsCameraScan ? 'sm:col-span-2' : ''
            }`}
          >
            <Upload size={15} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {busy
                ? lang === 'hr'
                  ? 'Obrađujem…'
                  : 'Reading…'
                : lang === 'hr'
                  ? 'Učitaj PDF / sliku'
                  : 'Upload PDF / image'}
            </span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,image/*,.txt"
            onChange={handleFileChange}
            className="hidden"
          />
        </div>

        {/* Live Camera Viewfinder */}
        {cameraActive && (
          <div className="relative rounded-[var(--radius-md)] overflow-hidden border border-[var(--border)] bg-black aspect-[4/3]">
            <video
              ref={videoRef}
              playsInline
              muted
              className="w-full h-full object-cover"
            />
            <div className="absolute inset-0 pointer-events-none flex items-center justify-center">
              <div className="w-44 h-44 rounded-lg border-2 border-[var(--accent)]/80 shadow-[0_0_0_9999px_rgba(0,0,0,0.35)]" />
            </div>
          </div>
        )}

        {/* Parsed Ticket Result */}
        {result && result.targetUrl && (
          <div className="p-3.5 rounded-[var(--radius-md)] border border-[var(--accent-border)] bg-[var(--accent-soft)] flex flex-col gap-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-[var(--accent-text)]">
                {lang === 'hr' ? 'Prepoznata karta' : 'Ticket recognized'}
              </span>
              {result.dateStr && (
                <span className="mono text-xs text-[var(--fg-muted)]">
                  {formatShortHumanDate(result.dateStr, lang)}
                </span>
              )}
            </div>

            <div className="text-sm font-bold text-[var(--fg)] flex flex-wrap items-center gap-2">
              {result.trainNumber && (
                <span className="mono px-2 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-fg)] text-xs">
                  {lang === 'hr' ? 'Vlak' : 'Train'} {result.trainNumber}
                </span>
              )}
              {result.fromStopName && result.toStopName ? (
                <span>
                  {result.fromStopName} → {result.toStopName}
                </span>
              ) : result.fromStopName ? (
                <span>{result.fromStopName}</span>
              ) : null}
            </div>

            <button
              type="button"
              onClick={openTarget}
              className="btn-primary !min-h-[38px] text-xs w-full justify-center"
            >
              <span>
                {result.trainNumber
                  ? lang === 'hr'
                    ? 'Otvori vlak'
                    : 'Open train'
                  : lang === 'hr'
                    ? 'Otvori relaciju'
                    : 'Open route'}
              </span>
              <ArrowRight size={14} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}

        {error && (
          <p role="alert" className="text-xs text-[var(--status-warn)] m-0 leading-relaxed">
            {error}
          </p>
        )}

        {/* Collapsible Paste Fallback */}
        <div className="pt-2 border-t border-[var(--border)] flex flex-col gap-2">
          <button
            type="button"
            onClick={() => setShowPaste((v) => !v)}
            className="inline-flex items-center gap-1.5 text-xs text-[var(--fg-muted)] hover:text-[var(--fg)] self-start cursor-pointer"
          >
            <FileText size={13} strokeWidth={1.75} aria-hidden="true" />
            <span>
              {showPaste
                ? lang === 'hr'
                  ? 'Sakrij ručni unos teksta'
                  : 'Hide text paste'
                : lang === 'hr'
                  ? 'Ili zalijepi tekst iz HŽPP karte / e-maila'
                  : 'Or paste text from HŽPP ticket / e-mail'}
            </span>
          </button>

          {showPaste && (
            <form onSubmit={handlePasteSubmit} className="flex flex-col gap-2">
              <textarea
                rows={3}
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
                placeholder={
                  lang === 'hr'
                    ? 'Npr. Broj vlaka: 4064, Zagreb Glavni kol. - Karlovac, 07.12.2026'
                    : 'E.g. Train: 4064, Zagreb Glavni kol. - Karlovac, 07.12.2026'
                }
                className="field-input !h-auto py-2 text-xs"
              />
              <button type="submit" disabled={!pasteText.trim() || busy} className="btn-ghost !min-h-[34px] text-xs self-end">
                {lang === 'hr' ? 'Prepoznaj' : 'Parse'}
              </button>
            </form>
          )}

          <div className="flex items-center gap-1.5 text-[11px] text-[var(--fg-subtle)] pt-1">
            <Lock size={11} strokeWidth={2} className="shrink-0" aria-hidden="true" />
            <span>
              {lang === 'hr'
                ? '100 % lokalno na tvom uređaju, bez slanja na server.'
                : '100% local on your device, never uploaded.'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
