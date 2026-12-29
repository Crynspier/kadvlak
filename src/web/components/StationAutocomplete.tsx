import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check } from 'lucide-react';
import { normalizeCroatianText } from '../../lib/transit/calendar';
import type { StopRecord } from '../../lib/transit/types';

interface StationAutocompleteProps {
  id?: string;
  label: string;
  placeholder: string;
  stops: StopRecord[];
  selectedIdx: number | null;
  onSelect: (idx: number | null, name: string) => void;
}

const MAJOR_HUBS = new Set([
  'zagreb glavni kolodvor',
  'split',
  'rijeka',
  'osijek',
  'varazdin',
  'koprivnica',
  'karlovac',
  'vinkovci',
  'slavonski brod',
  'sisak',
  'ogulin',
  'bjelovar',
  'pula',
  'sibenik',
  'zadar',
  'cakovec',
  'klostar',
]);

export function StationAutocomplete({
  id,
  label,
  placeholder,
  stops,
  selectedIdx,
  onSelect,
}: StationAutocompleteProps) {
  const autoId = useId();
  const inputId = id ?? autoId;
  const listId = `${inputId}-list`;

  const selectedName = selectedIdx !== null ? stops[selectedIdx]?.name ?? '' : '';
  const [query, setQuery] = useState(selectedName);
  const [open, setOpen] = useState(false);
  const [activePos, setActivePos] = useState(0);
  const lastExternalName = useRef(selectedName);

  // Sync external updates (e.g. Swap or GPS Nearest Station) inside effect rather than during render
  useEffect(() => {
    if (selectedName !== lastExternalName.current) {
      lastExternalName.current = selectedName;
      setQuery(selectedName);
    }
  }, [selectedName]);

  const indexed = useMemo(
    () =>
      stops.map((s, idx) => ({
        idx,
        name: s.name,
        norm: normalizeCroatianText(s.name),
      })),
    [stops],
  );

  const suggestions = useMemo(() => {
    const q = normalizeCroatianText(query);
    if (!q) {
      return indexed.filter((item) => MAJOR_HUBS.has(item.norm)).slice(0, 8);
    }
    const scored: Array<{ idx: number; name: string; score: number }> = [];
    for (const item of indexed) {
      if (item.norm === q) {
        scored.push({ idx: item.idx, name: item.name, score: 0 });
      } else if (item.norm.startsWith(q)) {
        scored.push({
          idx: item.idx,
          name: item.name,
          score: MAJOR_HUBS.has(item.norm) ? 1 : 2,
        });
      } else if (item.norm.includes(q)) {
        scored.push({
          idx: item.idx,
          name: item.name,
          score: MAJOR_HUBS.has(item.norm) ? 3 : 4,
        });
      }
    }
    scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name, 'hr'));
    return scored.slice(0, 8);
  }, [indexed, query]);

  const commitSelection = (idx: number, name: string) => {
    lastExternalName.current = name;
    setQuery(name);
    onSelect(idx, name);
    setOpen(false);
  };

  return (
    <div className="relative flex-1 min-w-0">
      <label
        htmlFor={inputId}
        className="block text-xs font-medium text-[var(--fg-muted)] mb-1"
      >
        {label}
      </label>
      <input
        id={inputId}
        name={inputId}
        type="text"
        value={query}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={open && suggestions.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={open && suggestions[activePos] ? `${listId}-${suggestions[activePos].idx}` : undefined}
        className="field-input text-sm"
        onFocus={() => {
          setOpen(true);
          setActivePos(0);
        }}
        onBlur={() => {
          window.setTimeout(() => setOpen(false), 140);
        }}
        onChange={(e) => {
          const val = e.target.value;
          setQuery(val);
          setOpen(true);
          setActivePos(0);
          if (!val.trim()) {
            lastExternalName.current = '';
            onSelect(null, '');
          } else {
            const exact = indexed.find((x) => x.norm === normalizeCroatianText(val));
            if (exact) {
              lastExternalName.current = exact.name;
              onSelect(exact.idx, exact.name);
            } else if (selectedIdx !== null) {
              // User edited text away from previously selected station -> clear stale selection
              lastExternalName.current = '';
              onSelect(null, '');
            }
          }
        }}
        onKeyDown={(e) => {
          if (!open || suggestions.length === 0) return;
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setActivePos((p) => (p + 1) % suggestions.length);
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setActivePos((p) => (p - 1 + suggestions.length) % suggestions.length);
          } else if (e.key === 'Enter') {
            e.preventDefault();
            const pick = suggestions[activePos];
            if (pick) commitSelection(pick.idx, pick.name);
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
      />

      {open && suggestions.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="glass-sheet dropdown-enter absolute left-0 right-0 top-[calc(100%+4px)] z-40 max-h-64 overflow-y-auto rounded-[var(--radius-md)] border border-[var(--border-strong)] py-1"
        >
          {suggestions.map((item, i) => (
            <li
              key={item.idx}
              id={`${listId}-${item.idx}`}
              role="option"
              aria-selected={i === activePos}
              onMouseDown={(e) => {
                e.preventDefault();
                commitSelection(item.idx, item.name);
              }}
              onMouseEnter={() => setActivePos(i)}
              className={`px-3 py-2 text-sm cursor-pointer flex items-center justify-between ${
                i === activePos
                  ? 'bg-[var(--surface-hover)] text-[var(--fg)] font-medium'
                  : 'text-[var(--fg-muted)]'
              }`}
            >
              <span className="truncate">{item.name}</span>
              {item.idx === selectedIdx && (
                <Check size={14} strokeWidth={2.25} className="text-[var(--accent-text)] shrink-0" aria-hidden="true" />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
