import React, { useEffect, useRef, useState } from "react";

// Analytics board — a full-screen slideshow of the videos being studied.
// One tall video at a time, arrows either side, and beside it (under it on a
// phone) its takeaway popping up once the slide is on screen.
//
// A card becomes a slide when it carries a video:
//   · a TikTok link  → played in TikTok's own embed player (nothing is copied)
//   · a Drive link   → her own screen recording, streamed by op=drive_video
// The takeaway is the card's "Takeaway:" line, or failing that its first line.

const sans = "'Helvetica Neue', Helvetica, Arial, sans-serif";
const ivory = "#EDE9E2";

const tiktokIdOf = (u) => ((u || "").match(/tiktok\.com\/.*\/video\/(\d{8,})/) || [])[1] || null;
// A Drive FILE link only: a folder link is somewhere to go, not a video to play.
const driveIdOf = (u) => (/drive\.google\.com|docs\.google\.com/.test(u || "") && !/\/folders\//.test(u || "") ? ((u || "").match(/[-\w]{25,}/) || [])[0] : null) || null;

// Her verdict on a video lives on the card as a label, so it shows on the
// board too and Claude can read it when cutting: heart = she loves it (her note says what to take from it),
// cross = not her taste. One or the other, or neither.
export const TASTE_LIKE = { n: "♥ Love this", c: "#F3E6E3" };
const LIKE_NAMES = [TASTE_LIKE.n, "♥ Replicate"]; // "Replicate" was the first name for it
export const TASTE_NO = { n: "✕ Not my taste", c: "#E0E0DD" };
const isTaste = (l) => l && (LIKE_NAMES.includes(l.n) || l.n === TASTE_NO.n);
export const tasteOf = (card) => { const l = ((card && card.labels) || []).find(isTaste); return !l ? null : LIKE_NAMES.includes(l.n) ? "like" : "no"; };
export const withTaste = (labels, v) => [...(labels || []).filter((l) => !isTaste(l)), ...(v === "like" ? [TASTE_LIKE] : v === "no" ? [TASTE_NO] : [])];

// Her one-line reason sits on the card as a "Her note:" line at the end of
// the description, so it reads on the board and in the slideshow alike.
export const withNote = (desc, text) => {
  const lines = (desc || "").split("\n").filter((x) => !/^Her note:/i.test(x.trim()));
  while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
  const t = (text || "").replace(/\s+/g, " ").trim();
  return t ? [...lines, "", "Her note: " + t].join("\n") : lines.join("\n");
};

export const analyticsSlideOf = (card) => {
  if (!card || card._deleted) return null;
  const urls = [card.assetUrl, ...((card.links || []).map((l) => l && l.u))].filter(Boolean);
  let tiktok = null, drive = null, link = null;
  for (const u of urls) {
    if (!tiktok && tiktokIdOf(u)) { tiktok = tiktokIdOf(u); link = link || u; }
    else if (!drive && driveIdOf(u)) { drive = driveIdOf(u); }
  }
  if (!tiktok && !drive) return null;
  const all = (card.desc || "").split("\n").map((s) => s.trim()).filter(Boolean);
  const nl = all.find((s) => /^her note\s*:/i.test(s));
  const note = nl ? nl.replace(/^her note\s*:\s*/i, "") : "";
  const lines = all.filter((s) => !/^her note\s*:/i.test(s));
  const tk = lines.find((s) => /^takeaway\s*:/i.test(s));
  const takeaway = tk ? tk.replace(/^takeaway\s*:\s*/i, "") : (lines[0] || "");
  const sl = lines.find((s) => /^(she|he|they) (wrote|said)\s*:/i.test(s));
  const said = sl ? sl.replace(/^(she|he|they) (wrote|said)\s*:\s*/i, "") : "";
  const saidLabel = sl && /said\s*:/i.test(sl.slice(0, 12)) ? "What she said" : "What she wrote";
  const exl = lines.find((s) => /^example\s*:/i.test(s));
  const example = exl ? exl.replace(/^example\s*:\s*/i, "") : "";
  const stats = lines.find((s) => /views|saves/i.test(s) && !/^(takeaway|example|she |he |they )/i.test(s)) || "";
  const transcript = lines.find((s) => /^transcript\s*:/i.test(s));
  return { id: card.id, taste: tasteOf(card), note, name: card.name || "", tiktok, drive, link, takeaway, said, saidLabel, example, stats, transcript: transcript ? transcript.replace(/^transcript\s*:\s*/i, "") : "" };
};

const arrow = (side) => ({ position: "absolute", [side]: "max(14px, calc(50% - 470px))", top: "42%", transform: "translateY(-50%)", zIndex: 3, background: "transparent", border: "none", color: "#FFFFFF", fontSize: 44, lineHeight: 1, cursor: "pointer", padding: "10px 12px", opacity: 0.9 });

function Slide({ s, width, height, side, onRate, onNote, onDone }) {
  const [draft, setDraft] = useState(s.note || "");
  useEffect(() => { setDraft(s.note || ""); }, [s.note]);
  const saveNote = () => { if (onNote && draft.trim() !== (s.note || "")) onNote(s.id, draft); };
  // Put the cursor in the note field only right after SHE rates, never when a
  // rated slide merely scrolls into view (that would pop the phone keyboard).
  const noteRef = useRef(null);
  const justRated = useRef(false);
  useEffect(() => { if (justRated.current && s.taste && noteRef.current) noteRef.current.focus(); justRated.current = false; }, [s.taste]);
  const [shown, setShown] = useState(false);
  const [open, setOpen] = useState(true);
  useEffect(() => { const t = setTimeout(() => setShown(true), 260); return () => clearTimeout(t); }, []);
  return (
    <div style={{ flexShrink: 0, display: "flex", flexDirection: side ? "row" : "column", alignItems: side ? "flex-start" : "stretch", gap: side ? 28 : 0, width: side ? undefined : width }}>
      <div style={{ width, height, flexShrink: 0, borderRadius: 22, overflow: "hidden", background: "#1c1b19", position: "relative" }}>
        {s.tiktok ? (
          <iframe title={s.name} src={"https://www.tiktok.com/embed/v2/" + s.tiktok} allow="encrypted-media; fullscreen" style={{ width: "100%", height: "100%", border: 0, display: "block", background: "#1c1b19" }} />
        ) : (
          <video src={"/api/data?op=drive_video&id=" + s.drive} controls playsInline preload="metadata" style={{ width: "100%", height: "100%", objectFit: "contain", display: "block", background: "#000" }} />
        )}
      </div>
      <div style={{ width: side ? 340 : "100%", minWidth: 0 }}>
      <div style={{ marginTop: side ? 0 : 10, display: "flex", alignItems: "center", gap: 8, minHeight: 28 }}>
        <div style={{ flex: 1, minWidth: 0, fontFamily: sans, fontSize: 12, letterSpacing: 0.6, color: ivory, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{s.name}</div>
        <button onClick={() => setOpen((v) => !v)} style={{ background: "transparent", border: "1px solid rgba(237,233,226,0.35)", borderRadius: 14, color: ivory, fontFamily: sans, fontSize: 9, letterSpacing: 1.6, textTransform: "uppercase", padding: "5px 10px", cursor: "pointer" }}>{open ? "Hide" : "Takeaway"}</button>
        {s.link && <a href={s.link} target="_blank" rel="noreferrer" style={{ background: ivory, border: "1px solid " + ivory, borderRadius: 14, color: "#1a1a1a", fontFamily: sans, fontSize: 9, letterSpacing: 1.6, textTransform: "uppercase", padding: "5px 10px", textDecoration: "none", whiteSpace: "nowrap" }}>Open ↗</a>}
      </div>
      {onRate && (
        <div style={{ marginTop: 8, display: "flex", gap: 8 }}>
          <button onClick={() => { justRated.current = true; onRate(s.id, s.taste === "like" ? null : "like"); }} aria-pressed={s.taste === "like"} title="I love this: say what you like about it"
            style={{ flex: 1, background: s.taste === "like" ? "#F3E6E3" : "transparent", border: "1px solid " + (s.taste === "like" ? "#F3E6E3" : "rgba(237,233,226,0.35)"), borderRadius: 14, color: s.taste === "like" ? "#7a3b3b" : ivory, fontFamily: sans, fontSize: 11, letterSpacing: 0.6, padding: "7px 8px", cursor: "pointer" }}>{s.taste === "like" ? "♥" : "♡"} Love this</button>
          <button onClick={() => { justRated.current = true; onRate(s.id, s.taste === "no" ? null : "no"); }} aria-pressed={s.taste === "no"} title="Not my taste, do not copy this"
            style={{ flex: 1, background: s.taste === "no" ? "#E0E0DD" : "transparent", border: "1px solid " + (s.taste === "no" ? "#E0E0DD" : "rgba(237,233,226,0.35)"), borderRadius: 14, color: s.taste === "no" ? "#1a1a1a" : ivory, fontFamily: sans, fontSize: 11, letterSpacing: 0.6, padding: "7px 8px", cursor: "pointer" }}>✕ Not my taste</button>
        </div>
      )}
      {onNote && s.taste && (
        <input value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={saveNote} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); saveNote(); e.target.blur(); if (onDone) onDone(s.id); } e.stopPropagation(); }} maxLength={160} ref={noteRef}
          placeholder={s.taste === "no" ? "Why not? One line, then Enter" : "What do you love about it? One line, then Enter"}
          style={{ marginTop: 8, width: "100%", boxSizing: "border-box", background: "rgba(255,255,255,0.08)", border: "1px solid rgba(237,233,226,0.3)", borderRadius: 10, color: "#FFFFFF", fontFamily: sans, fontSize: 12.5, padding: "8px 10px", outline: "none" }} />
      )}
      <div style={{ marginTop: 8, background: "#F7F4EF", borderRadius: 12, padding: open ? "11px 13px" : "0 13px", maxHeight: open && shown ? 460 : 0, opacity: open && shown ? 1 : 0, transform: open && shown ? "translateY(0)" : "translateY(10px)", overflow: "hidden", transition: "max-height .35s ease, opacity .35s ease, transform .35s ease, padding .35s ease" }}>
        <div style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 2, textTransform: "uppercase", color: "#8F8676", marginBottom: 4 }}>Takeaway</div>
        <div style={{ fontFamily: sans, fontSize: 13.5, lineHeight: 1.4, color: "#1a1a1a" }}>{s.takeaway || "No takeaway written yet."}</div>
        {s.said && (<div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid #E4DED4" }}>
          <div style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 2, textTransform: "uppercase", color: "#8F8676", marginBottom: 3 }}>{s.saidLabel} · what led to it</div>
          <div style={{ fontFamily: sans, fontSize: 12.5, lineHeight: 1.4, color: "#3a3833" }}>{s.said.charAt(0).toUpperCase() + s.said.slice(1)}</div>
        </div>)}
        {s.example && (<div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid #E4DED4" }}>
          <div style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 2, textTransform: "uppercase", color: "#8F8676", marginBottom: 3 }}>Example for us</div>
          <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 13, lineHeight: 1.4, color: "#1a1a1a" }}>{s.example}</div>
        </div>)}
        {s.stats && <div style={{ fontFamily: sans, fontSize: 10.5, color: "#71716C", marginTop: 6 }}>{s.stats}</div>}
        {s.transcript && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, lineHeight: 1.4, color: "#55524c", marginTop: 6 }}>“{s.transcript}”</div>}
      </div>
      </div>
    </div>
  );
}

export default function AnalyticsSlideshow({ board, onClose, onRate, onNote }) {
  const groups = (board.lists || []).map((l) => ({
    key: l.id, label: l.name,
    slides: (board.cards || []).filter((cd) => cd.listId === l.id).map(analyticsSlideOf).filter(Boolean),
  })).filter((g) => g.slides.length);
  const [gi, setGi] = useState(0);
  const [at, setAt] = useState(0);
  const [vw, setVw] = useState(() => (typeof window !== "undefined" ? window.innerWidth : 1200));
  const [vh, setVh] = useState(() => (typeof window !== "undefined" ? window.innerHeight : 800));
  const touchX = useRef(null);
  useEffect(() => { const r = () => { setVw(window.innerWidth); setVh(window.innerHeight); }; window.addEventListener("resize", r); return () => window.removeEventListener("resize", r); }, []);
  const g = groups[gi] || { label: "", slides: [] };
  // One video at a time (her preference: three across was overwhelming). On a
  // wide screen the takeaway sits beside the video; on a phone, under it.
  const per = 1;
  const side = vw >= 900;
  const n = g.slides.length;
  const maxAt = Math.max(0, n - per);
  const go = (d) => setAt((p) => Math.min(maxAt, Math.max(0, p + d)));
  useEffect(() => { setAt(0); }, [gi]);
  // Rated and commented: slide on to the next video (or the next hashtag when
  // this one is finished), so she can go through the set without the arrows.
  const done = (id) => {
    const i = g.slides.findIndex((x) => x.id === id);
    if (i < 0) return;
    if (i + 1 >= n) { if (gi + 1 < groups.length) setGi(gi + 1); return; }
    setAt(Math.min(maxAt, i + 1));
  };
  useEffect(() => { if (at > maxAt) setAt(maxAt); }, [maxAt]); // eslint-disable-line
  useEffect(() => {
    const onKey = (e) => { if (e.target && /^(INPUT|TEXTAREA)$/.test(e.target.tagName || "")) return; if (e.key === "ArrowRight") go(1); else if (e.key === "ArrowLeft") go(-1); else if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }); // eslint-disable-line
  // Card size: 9:16, as tall as the screen allows once the takeaway has room.
  const gap = 14;
  // 325px cap: TikTok's embed player stops growing there and would float in a white box.
  const width = side
    ? Math.max(220, Math.floor(Math.min((vh - 150) * 9 / 16, 325, vw - 340 - 28 - 150)))
    : Math.max(200, Math.floor(Math.min(vw - 90, (vh - 400) * 9 / 16, 325)));
  const height = Math.floor(width * 16 / 9);
  const visible = g.slides.slice(at, at + per);
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 400, background: "#000000", display: "flex", flexDirection: "column" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 18px", borderBottom: "1px solid rgba(255,255,255,0.1)" }}>
        <div style={{ fontFamily: sans, fontSize: 11, letterSpacing: 2.5, textTransform: "uppercase", color: ivory, whiteSpace: "nowrap" }}>{board.name} · Slideshow</div>
        <div style={{ flex: 1, display: "flex", gap: 6, overflowX: "auto", justifyContent: "center", WebkitOverflowScrolling: "touch" }}>
          {groups.map((gg, i) => (
            <button key={gg.key} onClick={() => setGi(i)} style={{ flexShrink: 0, background: i === gi ? ivory : "transparent", color: i === gi ? "#1a1a1a" : "rgba(237,233,226,0.6)", border: `1px solid ${i === gi ? ivory : "rgba(237,233,226,0.25)"}`, borderRadius: 2, padding: "5px 14px", fontFamily: sans, fontSize: 10, letterSpacing: 1.5, textTransform: "uppercase", cursor: "pointer" }}>{gg.label} · {gg.slides.length}{gg.slides.some((x) => x.taste === "like") ? " · ♥ " + gg.slides.filter((x) => x.taste === "like").length : ""}</button>
          ))}
        </div>
        <button onClick={onClose} style={{ background: "transparent", border: "1px solid rgba(237,233,226,0.4)", borderRadius: 6, color: ivory, width: 32, height: 32, fontSize: 16, cursor: "pointer" }}>×</button>
      </div>
      <div style={{ flex: 1, position: "relative", display: "flex", alignItems: "flex-start", justifyContent: "center", overflowY: "auto", padding: "22px 0 10px" }}
        onTouchStart={(e) => { touchX.current = e.touches[0].clientX; }}
        onTouchEnd={(e) => { if (touchX.current == null) return; const dx = e.changedTouches[0].clientX - touchX.current; if (Math.abs(dx) > 45) go(dx < 0 ? 1 : -1); touchX.current = null; }}>
        {n ? (
          <>
            {at > 0 && <button onClick={() => go(-1)} style={arrow("left")} aria-label="Previous">‹</button>}
            <div style={{ display: "flex", gap, alignItems: "flex-start" }}>
              {visible.map((s) => <Slide key={s.id} s={s} width={width} height={height} side={side} onRate={onRate} onNote={onNote} onDone={done} />)}
            </div>
            {at < maxAt && <button onClick={() => go(1)} style={arrow("right")} aria-label="Next">›</button>}
          </>
        ) : (
          <div style={{ fontFamily: sans, fontSize: 12, color: "rgba(237,233,226,0.55)", textAlign: "center", padding: 40, maxWidth: 420, lineHeight: 1.6 }}>No videos on this board yet. A card shows here once it carries a TikTok link or a Drive screen recording.</div>
        )}
      </div>
      {n > per && (
        <div style={{ display: "flex", gap: 6, justifyContent: "center", padding: "8px 0 16px" }}>
          {Array.from({ length: maxAt + 1 }).map((_, i) => <div key={i} onClick={() => setAt(i)} style={{ width: i === at ? 20 : 7, height: 7, borderRadius: 4, background: i === at ? "#CDBBA7" : "rgba(237,233,226,0.3)", cursor: "pointer", transition: "width .2s" }} />)}
        </div>
      )}
    </div>
  );
}

// The same verdict + one-line why, on the board's own card tile.
export function TasteRow({ card, onRate, onNote }) {
  const taste = tasteOf(card);
  const nl = (card.desc || "").split("\n").map((x) => x.trim()).find((x) => /^her note\s*:/i.test(x));
  const note = nl ? nl.replace(/^her note\s*:\s*/i, "") : "";
  const [draft, setDraft] = useState(note);
  useEffect(() => { setDraft(note); }, [note]);
  const save = () => { if (draft.trim() !== note) onNote(card.id, draft); };
  const stop = (e) => e.stopPropagation();
  const btn = (on, tint) => ({ flex: 1, background: on ? tint : "transparent", border: "1px solid " + (on ? tint : "#E0E0DD"), borderRadius: 12, color: "#1A1A1A", fontFamily: sans, fontSize: 10.5, padding: "5px 6px", cursor: "pointer", whiteSpace: "nowrap" });
  return (
    <div onClick={stop} onMouseDown={stop} onTouchStart={stop} onDragStart={(e) => { e.preventDefault(); e.stopPropagation(); }} draggable={false} style={{ marginTop: 8 }}>
      <div style={{ display: "flex", gap: 6 }}>
        <button onClick={() => onRate(card.id, taste === "like" ? null : "like")} aria-pressed={taste === "like"} title="I love this: say what you like about it" style={btn(taste === "like", "#F3E6E3")}>{taste === "like" ? "♥" : "♡"} Love this</button>
        <button onClick={() => onRate(card.id, taste === "no" ? null : "no")} aria-pressed={taste === "no"} title="Not my taste, do not copy this" style={btn(taste === "no", "#E0E0DD")}>✕ Not my taste</button>
      </div>
      {taste && (
        <input value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={save} onKeyDown={(e) => { e.stopPropagation(); if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } }} maxLength={160}
          placeholder={taste === "no" ? "Why not? One line, then Enter" : "What do you love about it? One line, then Enter"}
          style={{ marginTop: 6, width: "100%", boxSizing: "border-box", background: "#FFFFFF", border: "1px solid #E0E0DD", borderRadius: 8, color: "#1A1A1A", fontFamily: sans, fontSize: 12, padding: "6px 8px", outline: "none" }} />
      )}
    </div>
  );
}
