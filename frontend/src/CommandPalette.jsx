// ════════════════════════════════════════════════════════════════════════════
// COMMAND PALETTE (⌘K / Ctrl+K) — one field to reach a position, a view or an
// action. The caller supplies the entries, this file only searches and picks.
// ════════════════════════════════════════════════════════════════════════════
import { useState, useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Search } from "./icons.jsx";

const MAX_PER_GROUP = 8;
const plain = s => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();

/** 0 = no match; the better the hit, the higher. Every word typed has to occur. */
function score(entry, words) {
  const label = plain(entry.label), all = plain(`${entry.label} ${entry.hint ?? ""} ${entry.keywords ?? ""}`);
  let sum = 0;
  for (const w of words) {
    if (!all.includes(w)) return 0;
    sum += label === w ? 4 : label.startsWith(w) ? 3 : label.includes(w) ? 2 : 1;
  }
  return sum;
}

/** entries: [{ id, group, label, hint?, keywords?, icon?, onlySearched?, run }], in display order */
export default function CommandPalette({ entries, onClose }) {
  const { t } = useTranslation();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef(null);

  const hits = useMemo(() => {
    const words = plain(query).split(/\s+/).filter(Boolean);
    const found = words.length
      ? entries.map(e => ({ e, s: score(e, words) })).filter(x => x.s).sort((a, b) => b.s - a.s).map(x => x.e)
      : entries.filter(e => !e.onlySearched);
    // Groups stay together, the one with the best hit first
    const groups = new Map();
    for (const e of found) groups.set(e.group, [...(groups.get(e.group) ?? []), e]);
    return [...groups.values()].flatMap(g => g.slice(0, MAX_PER_GROUP));
  }, [entries, query]);

  useEffect(() => { setIndex(0); }, [query]);
  useEffect(() => { listRef.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block:"nearest" }); }, [index, hits]);

  const pick = e => { if (e) { onClose(); e.run(); } };
  const onKeyDown = ev => {
    const step = { ArrowDown:1, ArrowUp:-1 }[ev.key];
    if (step && hits.length) { ev.preventDefault(); setIndex(i => (i + step + hits.length) % hits.length); }
    else if (ev.key === "Enter") { ev.preventDefault(); pick(hits[index]); }
    else if (ev.key === "Escape") { ev.stopPropagation(); onClose(); }
    else if (ev.key === "Tab") ev.preventDefault();   // the field is the only stop in here
  };

  return (
    <div className="dialog-backdrop palette-backdrop" onMouseDown={e => e.target === e.currentTarget && onClose()}>
      <div className="overlay-card palette" role="dialog" aria-modal="true" aria-label={t("palette.title")}>
        <div className="palette-field">
          <Search size={16}/>
          <input autoFocus value={query} onChange={e => setQuery(e.target.value)} onKeyDown={onKeyDown}
            placeholder={t("palette.placeholder")} role="combobox" aria-expanded="true" aria-controls="palette-list"
            aria-activedescendant={hits[index] ? `palette-${hits[index].id}` : undefined} autoComplete="off" spellCheck="false"/>
        </div>
        <div className="palette-list" id="palette-list" role="listbox" ref={listRef}>
          {hits.map((e, i) => (
            <div key={e.id}>
              {e.group !== hits[i - 1]?.group && <div className="label" style={{ padding:"12px 16px 6px" }}>{t(`palette.${e.group}`)}</div>}
              <div id={`palette-${e.id}`} role="option" aria-selected={i === index} className="palette-row"
                onMouseMove={() => i !== index && setIndex(i)} onClick={() => pick(e)}>
                {e.icon}
                <span style={{ whiteSpace:"nowrap" }}>{e.label}</span>
                {e.hint && <span className="palette-hint">{e.hint}</span>}
              </div>
            </div>
          ))}
          {!hits.length && <div style={{ padding:"20px 16px", fontSize:12, color:"var(--fg-3)" }}>{t("palette.none")}</div>}
        </div>
      </div>
    </div>
  );
}
