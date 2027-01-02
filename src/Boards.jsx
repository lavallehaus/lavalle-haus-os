import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import ContentBrain from "./ContentBrain.jsx";
import PRHub from "./PRHub.jsx";
import FoldLedger from "./FoldLedger.jsx";
import AnalyticsSlideshow, { withTaste, withNote, analyticsSlideOf, TasteRow } from "./AnalyticsSlideshow.jsx";
import { ANALYTICS_BOARD_KEY, ANALYTICS_BOARD } from "./analyticsSeed.js";
import { UGC_DM_SCRIPT, UGC_EMAIL_SUBJECT, UGC_EMAIL_BODY, UGC_BRIEF_PDF, UGC_EMAIL_FROM, composeOutreachEmail } from "./ugcOutreach.js";
import { useVoice, ttsSupported, srSupported, cardSpeech, matchList, isStopCommand, isNextCommand } from "./voice.js";

// LAVALLE HAUS OS — Boards (Content → Boards)
// The Trello workspaces, brought home. Three businesses, each with its boards;
// lists as columns; cards with covers, neutral-palette labels, members, due
// dates, a completion circle, and a comments & activity thread with @tags.
// Tagged members get an email when their card changes or they're mentioned
// (delivery needs their email on the Team roster). Undo/Redo on every change.

const c = { bg: "#FFFFFF", ink: "#1A1A1A", sub: "#71716C", line: "#E0E0DD", card: "#F4F4F3", taupe: "#8F8676", red: "#9b5e5e", green: "#5a7a5a" };
const sans = "'Helvetica Neue', Helvetica, Arial, sans-serif";

export const WORKSPACES = [
  { id: "lavalle-sisters", label: "Lavalle Sisters", tagline: "Sister founder business", boards: ["lavalle-sisters", "archives-lavalle-sisters", "master-projects"] },
  { id: "lavalle-haus", label: "Lavalle Haus", tagline: "Body & home · operations · R&D", boards: ["refillery-haus", "rh-operations", "rd"] },
  { id: "the-fold", label: "The Fold", tagline: "The label", boards: ["the-fold", "the-fold-operations"] },
  { id: "pr-ugc", label: "PR + UGC", tagline: "Creator seeding · press · UGC reference edits", boards: ["pr-refillery-haus", "pr-the-fold"] },
];

// Read-aloud / voice-command glyphs. Drawn rather than set as 🔊 / 🎤 so they
// sit in the same quiet family as the done-circles and member chips instead of
// dropping a colour emoji into the board.
const SpeakerIcon = ({ size = 11, color = c.taupe }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ display: "block", flexShrink: 0 }}>
    <path d="M2.8 6.1h2.3L8.4 3.1v9.8L5.1 9.9H2.8z" fill={color} />
    <path d="M10.7 5.7a3.3 3.3 0 0 1 0 4.6" stroke={color} strokeWidth="1.15" strokeLinecap="round" />
    <path d="M12.7 3.7a6.1 6.1 0 0 1 0 8.6" stroke={color} strokeWidth="1.15" strokeLinecap="round" />
  </svg>
);
const MicIcon = ({ size = 11, color = c.taupe }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true" style={{ display: "block", flexShrink: 0 }}>
    <rect x="5.9" y="1.9" width="4.2" height="7.4" rx="2.1" fill={color} />
    <path d="M3.6 7.6a4.4 4.4 0 0 0 8.8 0M8 12v2.1M6.1 14.1h3.8" stroke={color} strokeWidth="1.15" strokeLinecap="round" />
  </svg>
);

const uid = () => "bc" + Math.random().toString(36).slice(2, 9);
// Each board's brand → its locked Instagram handle (Sisters → @lavallesisters,
// The Fold → @thefoldlabel, Lavalle Haus → @refilleryhaus). Mirrors api/data.js.
const igForBoardName = (name) => /lavalle\s*sisters/i.test(name || "") ? "lavallesisters"
  : /the\s*fold|^tf\b/i.test(name || "") ? "thefoldlabel"
  : /lavalle\s*haus|refillery|^lh\b/i.test(name || "") ? "refilleryhaus" : null;
const initials = (name) => (name || "?").trim().split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase();

// URLs pasted into Notes become tappable chips. Real <a> tags matter here:
// on the phone a genuine tap on a tiktok.com / drive.google.com link hands
// off to the TikTok / Google Drive app via universal links.
export const URL_RX = /https?:\/\/[^\s<>")\]]+/g;
export const linkMeta = (u) => {
  try {
    const h = new URL(u).hostname.replace(/^www\./, "");
    if (h.includes("tiktok.com")) return { icon: "♪", label: "TikTok" };
    if (h === "drive.google.com") return { icon: "▸", label: u.includes("/folders/") ? "Drive folder" : "Drive file" };
    if (h === "docs.google.com") return { icon: "▸", label: u.includes("/spreadsheets/") ? "Google Sheet" : "Google Doc" };
    if (h.includes("instagram.com")) return { icon: "◉", label: "Instagram" };
    if (h.includes("pinterest.")) return { icon: "◌", label: "Pinterest" };
    if (h.includes("thefoldlabel.com")) return { icon: "⌂", label: "The Fold site" };
    if (h.includes("refilleryhaus.com")) return { icon: "⌂", label: "Refillery site" };
    return { icon: "↗︎", label: h };
  } catch { return { icon: "↗︎", label: String(u).slice(0, 30) }; }
};
export function NotesLinks({ text }) {
  const urls = [...new Set(String(text || "").match(URL_RX) || [])];
  if (!urls.length) return null;
  return (
    <div style={{ display: "flex", gap: 5, flexWrap: "wrap", marginTop: 6, marginBottom: 4 }}>
      {urls.map((u, i) => {
        const m = linkMeta(u);
        return (
          <a key={i} href={u} target="_blank" rel="noopener noreferrer" title={u}
            style={{ border: `1px solid ${c.line}`, borderRadius: 1, padding: "5px 11px", fontFamily: sans, fontSize: 10.5, letterSpacing: 0.5, color: c.ink, textDecoration: "none", background: c.bg, display: "inline-flex", alignItems: "center", gap: 6 }}>
            <span style={{ color: c.taupe }}>{m.icon}</span> {m.label} ↗︎
          </a>
        );
      })}
    </div>
  );
}

// The Row palette — neutral label colors only.
export const LABEL_PALETTE = [
  { c: "#E9E6DF", t: "#1A1A1A", name: "Ivory" },
  { c: "#E3DCCC", t: "#1A1A1A", name: "Sand" },
  { c: "#D9CFC1", t: "#1A1A1A", name: "Taupe" },
  { c: "#CDBBA7", t: "#1A1A1A", name: "Clay" },
  { c: "#C9C6B4", t: "#1A1A1A", name: "Olive" },
  { c: "#CBD1C5", t: "#1A1A1A", name: "Sage" },
  { c: "#C6CCCF", t: "#1A1A1A", name: "Slate" },
  { c: "#E2D4CD", t: "#1A1A1A", name: "Blush" },
  { c: "#8F8676", t: "#FFFFFF", name: "Deep taupe" },
  { c: "#1A1A1A", t: "#FFFFFF", name: "Ink" },
];
// legacy Trello color names → the neutral palette
const LEGACY_COLOR = { green: "#CBD1C5", yellow: "#E3DCCC", orange: "#CDBBA7", red: "#E2D4CD", purple: "#C6CCCF", blue: "#C6CCCF", sky: "#C6CCCF", lime: "#C9C6B4", pink: "#E2D4CD", black: "#8F8676" };
const normLabel = (lb) => {
  if (typeof lb === "string") return { n: lb, c: LEGACY_COLOR[lb.toLowerCase()] || "#E9E6DF" };
  return { n: lb.n || "", c: lb.c || "#E9E6DF" };
};
const labelText = (hex) => (hex === "#8F8676" || hex === "#1A1A1A" ? "#FFFFFF" : "#1A1A1A");
// Saved custom tags (her ask, Sep 3: "Kiabeth"/"Kiaredza" kept re-typing) —
// every non-house tag used on a board's cards is remembered on the board
// (board.tagBank) and offered as a tap-to-add preset; names she removes go to
// board.tagBankHidden so the auto-union never resurrects them. House tags are
// the automation vocabulary and stay fixed.
const HOUSE_TAG_SET = new Set(["courtney", "approved", "ready for review", "live", "pre-order", "ordered", "in production", "shipped", "arrived", "shopify", "amazon", "on hold", "priority"]);
const isHouseTag = (n) => { const s = String(n || "").trim().toLowerCase(); return HOUSE_TAG_SET.has(s) || /^(ig|tt)\s*·/.test(s); };
const deriveTagBank = (bd) => {
  const seen = new Map();
  for (const cd of ((bd && bd.cards) || [])) for (const L of (cd.labels || [])) {
    const n = ((typeof L === "string" ? L : L && L.n) || "").trim();
    if (!n || isHouseTag(n)) continue;
    const k = n.toLowerCase();
    if (!seen.has(k)) seen.set(k, { n, c: (typeof L === "object" && L && L.c) || "#E9E6DF" });
  }
  return [...seen.values()];
};
const bankOf = (bd) => (bd && Array.isArray(bd.tagBank)) ? bd.tagBank : deriveTagBank(bd);
const unionTagBank = (bd, cards) => {
  const hidden = new Set(((bd && bd.tagBankHidden) || []).map((s) => String(s).toLowerCase()));
  const bank = [...bankOf(bd)];
  const have = new Set(bank.map((t) => t.n.toLowerCase()));
  for (const cd of (cards || [])) for (const L of (cd.labels || [])) {
    const n = ((typeof L === "string" ? L : L && L.n) || "").trim();
    if (!n || isHouseTag(n)) continue;
    const k = n.toLowerCase();
    if (have.has(k) || hidden.has(k)) continue;
    have.add(k); bank.push({ n, c: (typeof L === "object" && L && L.c) || "#E9E6DF" });
  }
  return bank;
};

// Board backgrounds — Trello-style picker: upload a photo or pick a tone.
const BG_PRESETS = [
  { id: "ivory", css: "linear-gradient(165deg,#EDE9E2,#DDD5C8)" },
  { id: "sand", css: "linear-gradient(165deg,#E3DCCC,#CDBBA7)" },
  { id: "sage", css: "linear-gradient(165deg,#D9DED2,#B9C2B1)" },
  { id: "slate", css: "linear-gradient(165deg,#D6DBDE,#AEB8BE)" },
  { id: "night", css: "linear-gradient(165deg,#3A3A38,#1E1E1D)" },
];
// Save an image to the device WITHOUT navigating anywhere (her ask, Sep 27):
// the old plain <a> links took over the installed app's whole view with no way
// back — she had to force-quit the app after every cover download. Phones get
// the share sheet ("Save Image" → Photos); desktops download silently. The
// button itself reports Saving… / ✓ Saved, and no page ever opens.
function SaveImageButton({ url, filename, label, style }) {
  const [st, setSt] = React.useState(null);
  const save = async () => {
    if (st === "busy") return;
    setSt("busy");
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error("fetch " + r.status);
      const blob = await r.blob();
      const file = new File([blob], filename, { type: blob.type || "image/jpeg" });
      let done = false;
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file] }); done = true; }
        catch (eS) { if (eS && eS.name === "AbortError") done = true; }
      }
      if (!done) {
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 30000);
      }
      setSt("done"); setTimeout(() => setSt((s) => (s === "done" ? null : s)), 2200);
    } catch (e2) { setSt("err"); setTimeout(() => setSt((s) => (s === "err" ? null : s)), 2600); }
  };
  return (
    <button onClick={save} disabled={st === "busy"} style={{ background: "transparent", cursor: "pointer", ...style }}>
      {st === "busy" ? "Saving…" : st === "done" ? "✓ Saved" : st === "err" ? "Couldn't save — tap again" : label}
    </button>
  );
}

// ── Tap a photo in the grid, open that post ──────────────────────────────────
// Her ask Nov 28 2026. A Grid and Contributions window is ONE flat JPEG the
// server composites, so the app can't tell a photo from a photo — the renderer
// now ships the post map beside it on the attachment (`grid`: a 1080-wide
// canvas, 360x480 tiles, an `hdr`-tall header strip, post 1 bottom-RIGHT, and
// the card id behind each tile). We lay invisible tap targets over the drawn
// image from that same geometry, measured off the element so they stay
// registered at any card width, in a sheet, or zoomed out.
function useBoxSize(ref) {
  const [sz, setSz] = React.useState(null);
  React.useEffect(() => {
    const el = ref && ref.current;
    if (!el) return;
    const m = () => setSz((p) => { const w = el.clientWidth, h = el.clientHeight; return p && p.w === w && p.h === h ? p : { w, h }; });
    m();
    // height is 0 until the JPEG decodes (width:100%/height:auto) and the box is
    // 0 while a sheet is still opening, so watch the element — and re-measure on
    // a couple of beats besides, because a hidden or background tab never
    // delivers ResizeObserver callbacks at all
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(m) : null;
    if (ro) ro.observe(el);
    window.addEventListener("resize", m);
    el.addEventListener && el.addEventListener("load", m);
    const t = [setTimeout(m, 120), setTimeout(m, 450), setTimeout(m, 1200)];
    return () => { if (ro) ro.disconnect(); window.removeEventListener("resize", m); if (el.removeEventListener) el.removeEventListener("load", m); t.forEach(clearTimeout); };
  }, [ref]);
  return sz;
}
function GridTaps({ hostRef, map, fit = "contain", onOpen }) {
  const sz = useBoxSize(hostRef);
  const [hv, setHv] = React.useState(-1);
  // a swipe across the window, or a long-press that picked the CARD up to move
  // it, must not land as a tap on a post
  const downRef = React.useRef(null);
  const moved = (e) => { const d = downRef.current; downRef.current = null; return !!d && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 10; };
  if (!onOpen || !map || !Array.isArray(map.posts) || !map.posts.length) return null;
  if (!sz || sz.w < 40 || sz.h < 40) return null;
  const tw = map.tw || 360, th = map.th || 480, hdr = map.hdr || 0;
  const rows = map.rows || Math.ceil(map.posts.length / 3);
  const NW = tw * 3, NH = rows * th + hdr;
  // how the <img> actually fits its box, so a letterboxed or cropped grid still lines up
  const s = fit === "cover" ? Math.max(sz.w / NW, sz.h / NH) : Math.min(sz.w / NW, sz.h / NH);
  const ox = (sz.w - NW * s) / 2, oy = (sz.h - NH * s) / 2;
  return (
    <div style={{ position: "absolute", inset: 0, overflow: "hidden", pointerEvents: "none" }}>
      {map.posts.map((p, i) => {
        if (!p || !p.c) return null; // no card behind this tile — the tap falls through to the grid card
        const col = 2 - (i % 3), rowFromTop = rows - 1 - Math.floor(i / 3);
        return (
          <button key={i} type="button" aria-label={"Open post " + (p.d != null ? p.d : i + 1)} title={"Open post " + (p.d != null ? p.d : i + 1)}
            onMouseEnter={() => setHv(i)} onMouseLeave={() => setHv(-1)}
            onPointerDown={(e) => { downRef.current = { x: e.clientX, y: e.clientY }; }}
            onClick={(e) => { const drag = moved(e); e.stopPropagation(); e.preventDefault(); if (!drag) onOpen(p.c); }}
            style={{ position: "absolute", left: ox + col * tw * s, top: oy + (hdr + rowFromTop * th) * s, width: tw * s, height: th * s,
                     padding: 0, border: "none", borderRadius: 0, cursor: "pointer", pointerEvents: "auto", WebkitTapHighlightColor: "transparent",
                     background: hv === i ? "rgba(26,26,26,0.16)" : "transparent",
                     boxShadow: hv === i ? "inset 0 0 0 2px rgba(255,255,255,0.92)" : "none",
                     transition: "background 130ms ease" }} />
        );
      })}
    </div>
  );
}
// A cover image that knows whether it is a grid — plain <img> unless the
// attachment carried a post map, in which case its photos are links.
function GridCover({ src, alt, grid, fit = "contain", onOpenPost, imgStyle }) {
  const ref = React.useRef(null);
  return (
    <div style={{ position: "relative" }}>
      <img ref={ref} src={src} alt={alt || ""} style={imgStyle} />
      {grid && <GridTaps hostRef={ref} map={grid} fit={fit} onOpen={onOpenPost} />}
    </div>
  );
}

// Swipeable cover carousel — used when a card carries several image
// attachments (the Sisters "Grid" card: 1–9, 1–21, 22–30, 31–42). Swipe or
// drag sideways to move through them; tap still opens the card.
function CoverCarousel({ images, alt, cover, onOpenPost }) {
  // open on the card's COVER page (the Grid card's current window), not page 1 —
  // a deck that resets to "Grid 1–9" on every load reads as "the cover reverted"
  const coverIdx = Math.max(0, images.findIndex((a) => cover && a.url === cover));
  const [i, setI] = React.useState(coverIdx);
  React.useEffect(() => { setI(coverIdx); /* cover advanced (window completed) → follow it */ // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [coverIdx]);
  const [full, setFull] = React.useState(false);
  // frame follows the image's real shape — a fixed 4:5 letterboxed landscape
  // deck pages behind wide borders (her note, Aug 26)
  const [ar, setAr] = React.useState(null);
  const startRef = React.useRef(null);
  const n = images.length;
  const [dir, setDir] = React.useState(1);
  usePagePreload(images);
  const go = (d) => { setDir(d); setI((p) => (p + d + n) % n); };
  const arrow = { position: "absolute", top: "50%", transform: "translateY(-50%)", width: 28, height: 28, border: "1px solid rgba(143,134,118,0.5)", borderRadius: 14, background: "rgba(255,255,255,0.92)", color: "#1A1A1A", fontFamily: "Georgia, serif", fontSize: 17, lineHeight: "26px", cursor: "pointer", padding: 0, boxShadow: "0 1px 5px rgba(0,0,0,0.18)" };
  // the frame takes the page's own shape once it loads, so the page fills it
  // exactly and grid tap targets can be measured straight off the frame
  const frameRef = React.useRef(null);
  return (
    <div ref={frameRef} style={{ position: "relative", userSelect: "none", touchAction: "pan-y", aspectRatio: ar || "4/5", background: "#F2EFE9", overflow: "hidden" }}
      onPointerDown={(e) => { startRef.current = { x: e.clientX, y: e.clientY }; }}
      onPointerUp={(e) => { const st = startRef.current; startRef.current = null; if (!st) return; const dx = e.clientX - st.x, dy = e.clientY - st.y; if (Math.abs(dx) > 40 && Math.abs(dx) > Math.abs(dy)) { e.stopPropagation(); e.preventDefault(); go(dx < 0 ? 1 : -1); } }}
      onClickCapture={(e) => { const st = startRef.current; if (st && Math.abs(e.clientX - st.x) > 40) { e.stopPropagation(); e.preventDefault(); } }}>
      <img src={images[i].url} alt="" aria-hidden onLoad={(e) => { const im = e.currentTarget; if (im.naturalWidth && im.naturalHeight) setAr(im.naturalWidth + " / " + im.naturalHeight); }} style={{ display: "none" }} />
      <PageTurn images={images} index={i} dir={dir} alt={alt} style={{ position: "absolute", inset: 0 }} />
      {ar && onOpenPost && images[i] && images[i].grid && <GridTaps hostRef={frameRef} map={images[i].grid} fit="contain" onOpen={onOpenPost} />}
      <div style={{ position: "absolute", top: 8, left: 10, fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif", fontSize: 8, letterSpacing: 1.6, textTransform: "uppercase", color: "#71716C", background: "rgba(255,255,255,0.75)", padding: "2px 6px", borderRadius: 1 }}>{images[i].name || ("" + (i + 1) + " / " + n)}</div>
      <button aria-label="previous" onClick={(e) => { e.stopPropagation(); go(-1); }} style={{ ...arrow, left: 6 }}>‹</button>
      <button aria-label="next" onClick={(e) => { e.stopPropagation(); go(1); }} style={{ ...arrow, right: 6 }}>›</button>
      <div style={{ position: "absolute", bottom: 8, left: 0, right: 0, display: "flex", justifyContent: "center", gap: 6 }}>
        {images.map((_, k) => <span key={k} onClick={(e) => { e.stopPropagation(); setI(k); }} style={{ width: 5, height: 5, borderRadius: 3, background: k === i ? "#8F8676" : "rgba(143,134,118,0.35)", cursor: "pointer" }} />)}
      </div>
      <button aria-label="enlarge" title="Present" onClick={(e) => { e.stopPropagation(); setFull(true); }}
        style={{ position: "absolute", bottom: 6, right: 6, width: 28, height: 28, border: "1px solid rgba(143,134,118,0.55)", background: "rgba(255,255,255,0.92)", color: "#4F4B44", fontFamily: "Georgia, serif", fontSize: 15, lineHeight: "26px", cursor: "pointer", borderRadius: 2, padding: 0, boxShadow: "0 1px 4px rgba(0,0,0,0.12)" }}>⤢</button>
      {full && <PresentOverlay images={images} index={i} setIndex={setI} onClose={() => setFull(false)} alt={alt} />}
    </div>
  );
}

// Page flip (her ask Nov 20 2026: the outline took too long to change page and
// "a custom flip like magazine would be nice"). Two halves to that: every page
// is PRELOADED so the next one is already decoded when she taps, and the turn
// is a real page turn - the leaving page lifts on its spine and swings away.
function usePagePreload(images) {
  React.useEffect(() => {
    const keep = (images || []).map((a) => { const im = new Image(); im.decoding = "async"; im.src = a.url; return im; });
    return () => { keep.forEach((im) => { im.src = ""; }); };
  }, [images]);
}
const FLIP_MS = 420;
function PageTurn({ images, index, dir, style, imgStyle, alt }) {
  // the page we are leaving, kept mounted for one turn
  const [prev, setPrev] = React.useState(null);
  const lastRef = React.useRef(index);
  React.useEffect(() => {
    if (lastRef.current === index) return;
    const from = lastRef.current; lastRef.current = index;
    setPrev({ i: from, d: dir, k: Date.now() });
    const t = setTimeout(() => setPrev(null), FLIP_MS);
    return () => clearTimeout(t);
  }, [index, dir]);
  const base = { position: "absolute", inset: 0, width: "100%", height: "100%", objectFit: "contain", display: "block", backfaceVisibility: "hidden" };
  return (
    <div style={{ position: "relative", perspective: "2000px", ...style }}>
      <img src={images[index].url} alt={alt || ""} draggable={false} style={{ ...base, ...imgStyle }} />
      {prev && images[prev.i] && (
        <img key={prev.k} src={images[prev.i].url} alt="" draggable={false}
          style={{ ...base, ...imgStyle, zIndex: 2, transformOrigin: prev.d > 0 ? "left center" : "right center",
                   animation: `lhTurn${prev.d > 0 ? "F" : "B"} ${FLIP_MS}ms cubic-bezier(.33,.0,.2,1) forwards`,
                   boxShadow: "0 0 40px rgba(0,0,0,0.28)" }} />
      )}
    </div>
  );
}
if (typeof document !== "undefined" && !document.getElementById("lh-turn-kf")) {
  const st = document.createElement("style"); st.id = "lh-turn-kf";
  st.textContent = "@keyframes lhTurnF{from{transform:rotateY(0deg);opacity:1}to{transform:rotateY(-118deg);opacity:0}}@keyframes lhTurnB{from{transform:rotateY(0deg);opacity:1}to{transform:rotateY(118deg);opacity:0}}";
  document.head.appendChild(st);
}

// An editorial cover photo on the tile + ⤢ that presents the card's pages
// (the Strategy Outline: cover = the month's most editorial product shot, pages
// = the outline). Tap the photo to open the card as usual.
function CoverPresent({ cover, images, alt }) {
  const [full, setFull] = React.useState(false);
  const [i, setI] = React.useState(0);
  return (
    <div style={{ position: "relative" }}>
      <img src={cover} alt={alt || ""} style={{ display: "block", width: "100%", height: "auto" }} />
      <button aria-label="enlarge" title="Present" onClick={(e) => { e.stopPropagation(); setI(0); setFull(true); }}
        style={{ position: "absolute", bottom: 6, right: 6, width: 28, height: 28, border: "1px solid rgba(143,134,118,0.55)", background: "rgba(255,255,255,0.92)", color: "#4F4B44", fontFamily: "Georgia, serif", fontSize: 15, lineHeight: "26px", cursor: "pointer", borderRadius: 2, padding: 0, boxShadow: "0 1px 4px rgba(0,0,0,0.12)" }}>⤢</button>
      {full && <PresentOverlay images={images} index={i} setIndex={setI} onClose={() => setFull(false)} alt={alt} />}
    </div>
  );
}

// Full-screen "present mode" for a card's image attachments — quiet-luxury:
// deep cream backdrop, the page as large as the viewport allows, thin Georgia
// chevrons, ESC / ✕ / backdrop-tap to leave. Rendered through a portal so no
// ancestor transform can trap the fixed positioning.
function PresentOverlay({ images, index, setIndex, onClose, alt }) {
  const n = images.length;
  const [dir, setDir] = React.useState(1);
  usePagePreload(images);
  const go = React.useCallback((d) => { setDir(d); setIndex((p) => (p + d + n) % n); }, [n, setIndex]);
  const startRef = React.useRef(null);
  React.useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose(); else if (e.key === "ArrowRight") go(1); else if (e.key === "ArrowLeft") go(-1); };
    window.addEventListener("keydown", onKey);
    const prev = document.body.style.overflow; document.body.style.overflow = "hidden";
    return () => { window.removeEventListener("keydown", onKey); document.body.style.overflow = prev; };
  }, [go, onClose]);
  const arrow = { position: "absolute", top: "50%", transform: "translateY(-50%)", width: 46, height: 46, border: "1px solid rgba(255,255,255,0.35)", borderRadius: 23, background: "rgba(255,255,255,0.92)", color: "#1A1A1A", fontFamily: "Georgia, serif", fontSize: 26, lineHeight: "44px", cursor: "pointer", padding: 0, boxShadow: "0 2px 10px rgba(0,0,0,0.35)" };
  return createPortal(
    <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 9999, background: "rgba(24,22,19,0.94)", display: "flex", alignItems: "center", justifyContent: "center", userSelect: "none", touchAction: "pan-y" }}
      onPointerDown={(e) => { startRef.current = { x: e.clientX, y: e.clientY }; }}
      onPointerUp={(e) => { const st = startRef.current; startRef.current = null; if (!st) return; const dx = e.clientX - st.x; if (Math.abs(dx) > 50) { e.stopPropagation(); go(dx < 0 ? 1 : -1); } }}>
      {/* landscape spread: the pages are 16:9, so hold that shape and fill the view */}
      <div onClick={(e) => e.stopPropagation()} style={{ width: "min(94vw, calc(92vh * 16 / 9))", aspectRatio: "16 / 9", boxShadow: "0 8px 60px rgba(0,0,0,0.5)", background: "#F2EFE9" }}>
        <PageTurn images={images} index={index} dir={dir} alt={alt} style={{ width: "100%", height: "100%" }} imgStyle={{ objectFit: "cover" }} />
      </div>
      <div style={{ position: "absolute", top: 16, left: 20, fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif", fontSize: 10, letterSpacing: 2, textTransform: "uppercase", color: "#C9C2B4" }}>{images[index].name || ((index + 1) + " / " + n)}</div>
      <button aria-label="close" onClick={(e) => { e.stopPropagation(); onClose(); }} style={{ position: "absolute", top: 10, right: 14, width: 44, height: 44, border: "none", background: "transparent", color: "#C9C2B4", fontFamily: "Georgia, serif", fontSize: 26, cursor: "pointer", padding: 0 }}>✕</button>
      <button aria-label="previous" onClick={(e) => { e.stopPropagation(); go(-1); }} style={{ ...arrow, left: 14 }}>‹</button>
      <button aria-label="next" onClick={(e) => { e.stopPropagation(); go(1); }} style={{ ...arrow, right: 14 }}>›</button>
      <div style={{ position: "absolute", bottom: 18, left: 0, right: 0, display: "flex", justifyContent: "center", gap: 8 }}>
        {images.map((_, k) => <span key={k} onClick={(e) => { e.stopPropagation(); setIndex(k); }} style={{ width: 6, height: 6, borderRadius: 3, background: k === index ? "#C9C2B4" : "rgba(201,194,180,0.35)", cursor: "pointer" }} />)}
      </div>
    </div>, document.body);
}
const boardBgStyle = (bg) => !bg ? {} : bg.startsWith("linear-gradient") || bg.startsWith("#")
  ? { background: bg }
  : { backgroundImage: `url(${bg})`, backgroundSize: "cover", backgroundPosition: "center" };

// Asset links — Drive convention: <asset root>/<Month>/<Reels|Carousels>/<postNumber>.*
const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthOf = (cardName, listName) => {
  const t = ((cardName || "") + " " + (listName || "")).toLowerCase();
  return MONTH_NAMES.find((m) => t.includes(m)) || null;
};
const postNumOf = (cardName) => { const m = /post\s*(\d+)/i.exec(cardName || ""); return m ? m[1] : null; };
const isReelCard = (cardName) => /\[(.*reel.*)\]/i.test(cardName || "");
const isCarouselCard = (cardName) => /\[(.*carousel.*)\]/i.test(cardName || "");
const driveIdFrom = (link) => ((link || "").match(/[-\w]{25,}/) || [])[0] || null;
const firstVideoUrl = (text) => (String(text || "").match(URL_RX) || []).find((u) => /tiktok\.com|instagram\.com|youtu/.test(u)) || null;
async function driveLs(folderId) {
  const r = await fetch("/api/data?op=drive_list", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ folderId, all: true }) });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error || ("drive_list " + r.status));
  return d.files || [];
}

// Covers are parked in the media store and the card keeps only a short
// reference. Inlining the base64 here is what grew the saved blob past
// Vercel's 4.5MB request limit, at which point every save was refused and a
// whole session of uploads was lost. If the upload can't be stored we fall back
// to the inline data URL rather than dropping the photo.
async function storeImage(dataUrl) {
  try {
    const r = await fetch("/api/data?op=media_put", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ dataUrl }),
    });
    const d = await r.json();
    return r.ok && d.url ? d.url : dataUrl;
  } catch { return dataUrl; }
}

// Card covers default to 1440px @ 0.9 — Instagram wants at least 1080 wide and
// the old 700px default meant every uploaded cover was upscaled and soft. Now
// that images live in the media store instead of the saved blob, the extra
// weight costs nothing at save time.
function fileToCover(file, cb, maxW = 1440, q = 0.9) {
  const fr = new FileReader();
  fr.onload = () => {
    const img = new Image();
    img.onload = async () => {
      const s = Math.min(1, maxW / img.width);
      const cv = document.createElement("canvas");
      cv.width = Math.round(img.width * s); cv.height = Math.round(img.height * s);
      cv.getContext("2d").drawImage(img, 0, 0, cv.width, cv.height);
      cb(await storeImage(cv.toDataURL("image/jpeg", q)));
    };
    img.src = fr.result;
  };
  fr.readAsDataURL(file);
}

// ── Planned cycle generator ──────────────────────────────────────────────────
// Planned cycle — rewritten Sep 16 2026 (Kiabeth): the old recipe built two
// posts a day over ten notional days with a carousel/b-roll format mix. The
// real rhythm is one post a day, seven days a week — Courtney on Mon/Wed/Fri,
// the two of us face to camera on Tue/Thu/Sat/Sun — so 21 posts is three clean
// weeks. Everything generated is a starting point: titles, labels and members
// are ordinary fields she or the copy editor can rename.
function buildPlannedCycle(faces = ["Kiabeth", "Kiaredza"], opts = {}) {
  // One post a day, seven days a week, so 21 posts is exactly three weeks.
  // Courtney weaves in on Mon/Wed/Fri (9 of the 21); Tue/Thu/Sat/Sun are ours
  // and are always face to camera, alternating between the two of us (12).
  // The month's focus (Beauty or Fashion) now runs across the WHOLE cycle
  // rather than alternating day to day — that's what the deck's month tabs
  // encode, and Oct '26 Beauty / Nov '26 Fashion sets the alternation.
  const N = 21;
  // Owner per weekday, straight off row 1 of the FTC Scripts sheet:
  // "KIABETH posts Tuesdays and Sundays. Courtney Mon/Wed/Fri. Kiaredza Thu/Sat."
  // Fixed per person — NOT alternating — so over 21 days it lands
  // Courtney 9, Kiabeth 6, Kiaredza 6.
  const DOW_OWNER = { 0: "Kiabeth", 1: "Courtney", 2: "Kiabeth", 3: "Courtney", 4: "Kiaredza", 5: "Courtney", 6: "Kiaredza" };
  const MON3 = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const start = opts.start ? new Date(opts.start) : (() => {
    const t = new Date(); const x = new Date(t.getFullYear(), t.getMonth(), t.getDate());
    x.setDate(x.getDate() + ((8 - x.getDay()) % 7 || 7)); return x;   // next Monday
  })();
  // Even calendar months are Beauty, odd are Fashion (Oct = 10 → Beauty).
  const niche = opts.niche || ((start.getMonth() + 1) % 2 === 0 ? "Beauty" : "Fashion");
  const cards = [];
  for (let i = 0; i < N; i++) {
    const day = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    const stamp = MON3[day.getMonth()] + " " + day.getDate();
    const n = i + 1;
    const owner = DOW_OWNER[day.getDay()];
    if (owner === "Courtney") {
      cards.push({ n, title: `Post ${n} ${stamp} — Courtney · ${niche}`, niche, member: null, courtney: true });
    } else {
      // Platform tag matches the sheet's E column so a card and its script row
      // are recognisably the same thing.
      cards.push({ n, title: `Post ${n} ${stamp} [IG · Reel · face to camera / TT · FTC] — ${owner} · ${niche}`, niche, member: owner, courtney: false });
    }
  }
  return cards;
}

// Small avatar circle — member photo when uploaded, initials otherwise.
function Avatar({ member, size = 26, ring = "#FFFFFF" }) {
  const s = { width: size, height: size, borderRadius: "50%", border: `2px solid ${ring}`, flexShrink: 0, boxSizing: "border-box" };
  return member && member.avatar
    ? <img src={member.avatar} alt={member.name || ""} title={member.name || ""} style={{ ...s, objectFit: "cover", display: "block" }} />
    : <span title={(member && member.name) || ""} style={{ ...s, background: "#CDBBA7", color: "#FFFFFF", fontFamily: sans, fontSize: size * 0.34, letterSpacing: 0.5, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>{initials(member && member.name)}</span>;
}

// ── Launch Timeline — renders as a month-by-month calendar ────────────────────
// Cards with a launch month group into month panels (click opens the card);
// Pending web-development pages show in their own strip so upcoming site work
// is visible next to the launches it unblocks. Every month Sept 2026 – Aug 2027
// renders whether or not it has launches, and each carries a feature slate:
// the To-be-filmed products shot that month or the two before (beauty films
// every other month) mixed with current top sellers by net sales, 4 slots.
function LaunchCalendar({ items, pending, films = [], onOpen, wide = false }) {
  const [topSellers, setTopSellers] = useState([]);
  useEffect(() => {
    let dead = false;
    const use = (d) => {
      if (dead || !d || !d.byKey) return;
      const pretty = (k) => k.replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
      setTopSellers(Object.entries(d.byKey)
        .filter(([k, v]) => (v.sales30 || 0) > 0 && !/gift card|sample/.test(k))
        .sort((a, b) => (b[1].sales30 || 0) - (a[1].sales30 || 0))
        .slice(0, 6).map(([k, v]) => ({ name: pretty(k), net: v.sales30 })));
    };
    const cached = (window.__lhStats && Date.now() - window.__lhStats.at < 10 * 60 * 1000) ? window.__lhStats.data : null;
    if (cached) { use(cached); return () => { dead = true; }; }
    fetch("/api/data?op=ops_product_stats", { headers: { "x-app-token": localStorage.getItem("lh_token") || "" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d && d.byKey) { window.__lhStats = { at: Date.now(), data: d }; use(d); } })
      .catch(() => {}); // non-owners get a 403 — the slate just shows films
    return () => { dead = true; };
  }, []);
  // Real calendar (Kiaredza's ask): each month is a date grid; a day with a
  // proposed launch is marked and clickable — the drop-down shows the rendering
  // (cover) when there is one, the item name, and its important details.
  const [openDay, setOpenDay] = useState(null); // "YYYY-MM|D"
  const sans = "'Helvetica Neue', Helvetica, Arial, sans-serif";
  const byM = {};
  items.forEach((it) => { (byM[it.ym] = byM[it.ym] || []).push(it); });
  const RANGE = [];
  for (let y = 2026, m = 9; y < 2027 || m <= 8; m = m === 12 ? (y++, 1) : m + 1) RANGE.push(y + "-" + String(m).padStart(2, "0"));
  const yms = [...new Set([...RANGE, ...Object.keys(byM), ...films.map((f) => f.ym).filter(Boolean)])].sort();
  const mIdx = (ym2) => Number(ym2.slice(0, 4)) * 12 + Number(ym2.slice(5, 7));
  const fmt = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }); };
  const DOW = ["S", "M", "T", "W", "T", "F", "S"];
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={wide ? { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: 10, alignItems: "start" } : {}}>
      {yms.map((ym) => {
        const [y, m] = ym.split("-").map(Number);
        const first = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
        const days = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const dayMap = {};
        const undated = [];
        (byM[ym] || []).forEach((it) => { if (it.day) (dayMap[it.day] = dayMap[it.day] || []).push(it.card); else undated.push(it.card); });
        const openHere = openDay && openDay.startsWith(ym + "|") ? Number(openDay.split("|")[1]) : null;
        return (
          <div key={ym} style={{ background: "#FFFFFF", border: "1px solid #E0E0DD", borderRadius: 8, padding: "10px 12px", marginBottom: 8 }}>
            <div style={{ fontFamily: sans, fontSize: 11, fontWeight: 600, letterSpacing: 1.5, textTransform: "uppercase", color: "#1A1A1A", marginBottom: 6 }}>{fmt(ym)}</div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(7,1fr)", gap: 2 }}>
              {DOW.map((d, i2) => <div key={"d" + i2} style={{ fontFamily: sans, fontSize: 7.5, textAlign: "center", color: "#A39B8B" }}>{d}</div>)}
              {Array.from({ length: first }).map((_, i2) => <div key={"e" + i2} />)}
              {Array.from({ length: days }).map((_, i2) => {
                const d = i2 + 1; const has = !!dayMap[d]; const isOpen = openHere === d;
                return (
                  <div key={d} onClick={(e) => { if (!has) return; e.stopPropagation(); setOpenDay(isOpen ? null : ym + "|" + d); }}
                    title={has ? dayMap[d].map((c2) => c2.name).join(" · ") : undefined}
                    style={{ fontFamily: sans, fontSize: 8.5, textAlign: "center", padding: "3px 0", borderRadius: 3, cursor: has ? "pointer" : "default", color: has ? "#FFFFFF" : "#71716C", background: has ? (isOpen ? "#A07848" : "#1A1A1A") : "transparent", fontWeight: has ? 600 : 400 }}>{d}</div>
                );
              })}
            </div>
            {openHere && dayMap[openHere] && (
              <div style={{ marginTop: 8, borderTop: "1px solid #EFEDE7", paddingTop: 8 }}>
                {dayMap[openHere].map((cd) => (
                  <div key={cd.id} style={{ marginBottom: 10 }}>
                    {cd.cover && <img src={cd.cover} alt="" onClick={(e) => { e.stopPropagation(); onOpen(cd.id); }} style={{ width: "100%", height: 120, objectFit: "cover", borderRadius: 6, display: "block", marginBottom: 6, cursor: "pointer" }} />}
                    <div onClick={(e) => { e.stopPropagation(); onOpen(cd.id); }} style={{ fontFamily: sans, fontSize: 12, fontWeight: 600, color: "#1A1A1A", cursor: "pointer", marginBottom: 3 }}>{cd.name}</div>
                    {(cd.desc || "").split("\n").filter((t) => t.trim()).slice(0, 3).map((t, i3) => (
                      <div key={i3} style={{ fontFamily: sans, fontSize: 10.5, lineHeight: 1.5, color: "#71716C" }}>{t}</div>
                    ))}
                    <button onClick={(e) => { e.stopPropagation(); onOpen(cd.id); }}
                      style={{ marginTop: 5, border: "1px solid #E0E0DD", background: "transparent", borderRadius: 1, padding: "4px 10px", fontFamily: sans, fontSize: 8.5, letterSpacing: 1.5, textTransform: "uppercase", color: "#71716C", cursor: "pointer" }}>Open card</button>
                  </div>
                ))}
              </div>
            )}
            {undated.length > 0 && (
              <div style={{ marginTop: 6 }}>
                {undated.map((cd) => (
                  <div key={cd.id} onClick={(e) => { e.stopPropagation(); onOpen(cd.id); }} style={{ display: "flex", gap: 6, alignItems: "center", padding: "3px 0", cursor: "pointer" }}>
                    <span style={{ fontFamily: sans, fontSize: 8, letterSpacing: 1, textTransform: "uppercase", color: "#A39B8B" }}>date tbd</span>
                    <span style={{ fontFamily: sans, fontSize: 11, color: "#1A1A1A" }}>{cd.name}</span>
                  </div>
                ))}
              </div>
            )}
            {(() => {
              // filmed content serves its own month plus the two after it
              const filmsHere = films.filter((f) => f.ym && mIdx(ym) - mIdx(f.ym) >= 0 && mIdx(ym) - mIdx(f.ym) <= 2);
              const launchNames = (byM[ym] || []).map((it) => (it.card.name || "").toLowerCase());
              const slate = filmsHere.slice(0, 4).map((f) => ({ type: "film", name: f.card.name, id: f.card.id }));
              topSellers.forEach((t) => {
                if (slate.length >= 4) return;
                const n2 = t.name.toLowerCase();
                if (slate.some((s) => s.name.toLowerCase().includes(n2) || n2.includes(s.name.toLowerCase()))) return;
                if (launchNames.some((n3) => n3.includes(n2))) return;
                slate.push({ type: "seller", name: t.name, net: t.net });
              });
              return slate.length > 0 && (
                <div style={{ marginTop: 6, borderTop: "1px solid #EFEDE7", paddingTop: 6 }}>
                  <div style={{ fontFamily: sans, fontSize: 7.5, letterSpacing: 1.5, textTransform: "uppercase", color: "#A39B8B", marginBottom: 3 }}>Feature slate · to film + top sellers</div>
                  {slate.map((s, i4) => (
                    <div key={i4} onClick={s.id ? (e) => { e.stopPropagation(); onOpen(s.id); } : undefined}
                      style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, padding: "2px 0", cursor: s.id ? "pointer" : "default" }}>
                      <span style={{ fontFamily: sans, fontSize: 10.5, color: "#1A1A1A", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</span>
                      <span style={{ fontFamily: sans, fontSize: 8, letterSpacing: 1, textTransform: "uppercase", color: s.type === "film" ? "#A07848" : "#A39B8B", flexShrink: 0 }}>{s.type === "film" ? "to film" : "top seller"}</span>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>
        );
      })}
      </div>
      {pending.length > 0 && (
        <div style={{ background: "#FFFFFF", border: "1px dashed #C9C4BA", borderRadius: 8, padding: "10px 12px", marginBottom: 8 }}>
          <div style={{ fontFamily: sans, fontSize: 9, fontWeight: 600, letterSpacing: 1.5, textTransform: "uppercase", color: "#A39B8B", marginBottom: 4 }}>Pending · Web Development</div>
          {pending.map((cd) => (
            <div key={cd.id} onClick={(e) => { e.stopPropagation(); onOpen(cd.id); }} style={{ display: "flex", gap: 8, alignItems: "center", padding: "4px 0", cursor: "pointer" }}>
              <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#A39B8B", flexShrink: 0, marginLeft: 4, marginRight: 4 }} />
              <span style={{ fontFamily: sans, fontSize: 11.5, lineHeight: 1.35, color: "#1A1A1A" }}>{cd.name}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// ── To be filmed — beauty-month calendar ─────────────────────────────────────
// Filming alternates month to month between fashion (The Fold) and beauty;
// August 2026 was fashion, so beauty holds September and every other month
// after — those are the months this board shows, 4 filming slots each. A card
// lands in a month via its launch month; a fashion month only appears if
// something is scheduled there (flagged off-cycle). Unscheduled cards stay in
// the list below the calendar.
function FilmCalendar({ items, onOpen, wide = false }) {
  const sans = "'Helvetica Neue', Helvetica, Arial, sans-serif";
  const byM = {};
  items.forEach((it) => { if (it.ym) (byM[it.ym] = byM[it.ym] || []).push(it.card); });
  const BEAUTY = Array.from({ length: 6 }, (_, i) => { const t = 2026 * 12 + 8 + i * 2; return Math.floor(t / 12) + "-" + String((t % 12) + 1).padStart(2, "0"); });
  const yms = [...new Set([...BEAUTY, ...Object.keys(byM)])].sort();
  const fmt = (ym) => { const [y, m] = ym.split("-").map(Number); return new Date(Date.UTC(y, m - 1, 15)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" }); };
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: "#8F8676", marginBottom: 8 }}>
        Filming alternates with fashion month to month — August 2026 was fashion, so beauty holds September and every other month after. Four products per month.
      </div>
      <div style={wide ? { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: 10, alignItems: "start" } : {}}>
        {yms.map((ym) => {
          const cardsM = byM[ym] || [];
          const isBeauty = BEAUTY.includes(ym);
          return (
            <div key={ym} style={{ background: "#FFFFFF", border: "1px solid #E0E0DD", borderRadius: 8, padding: "10px 12px", marginBottom: 8 }}>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: 8, marginBottom: 6 }}>
                <span style={{ fontFamily: sans, fontSize: 11, fontWeight: 600, letterSpacing: 1.5, textTransform: "uppercase", color: "#1A1A1A" }}>{fmt(ym)}</span>
                <span style={{ fontFamily: sans, fontSize: 8, letterSpacing: 1.2, textTransform: "uppercase", color: isBeauty ? "#A07848" : "#B0483A" }}>{isBeauty ? "Beauty" : "Off-cycle · fashion month"}</span>
              </div>
              {Array.from({ length: Math.max(4, cardsM.length) }).map((_, i2) => { const cd = cardsM[i2];
                return cd ? (
                  <div key={cd.id} onClick={(e) => { e.stopPropagation(); onOpen(cd.id); }} style={{ display: "flex", gap: 8, alignItems: "center", padding: "4px 0", cursor: "pointer" }}>
                    {cd.cover ? <img src={cd.cover} alt="" style={{ width: 28, height: 28, objectFit: "cover", borderRadius: 4, flexShrink: 0 }} /> : <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#A07848", flexShrink: 0, marginLeft: 4, marginRight: 4 }} />}
                    <span style={{ fontFamily: sans, fontSize: 11.5, lineHeight: 1.35, color: "#1A1A1A" }}>{cd.name}</span>
                  </div>
                ) : (
                  <div key={"s" + i2} style={{ fontFamily: sans, fontSize: 10, letterSpacing: 1, textTransform: "uppercase", color: "#C9C4BA", padding: "5px 0" }}>Open slot · {i2 + 1} of 4</div>
                );
              })}
              {cardsM.length > 4 && <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1, textTransform: "uppercase", color: "#B0483A", marginTop: 4 }}>Over capacity — {cardsM.length} of 4</div>}
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ── Hover intelligence panel (owner/admin only — carries financials) ─────────
// Hovering (or long-pressing) a product card in the focused Inventory view
// floats the SKU's live numbers: velocity, money, traffic, conversion, cover,
// Amazon, and the single lever to pull next week.
function StatsHover({ name, anchor, onClose }) {
  const sans = "'Helvetica Neue', Helvetica, Arial, sans-serif";
  const [stats, setStats] = useState(undefined);
  useEffect(() => {
    let dead = false;
    const cached = (window.__lhStats && Date.now() - window.__lhStats.at < 10 * 60 * 1000) ? window.__lhStats.data : null;
    const use = (d) => { if (!dead) setStats(((d || {}).byKey || {})[name.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()] || null); };
    if (cached) use(cached);
    else fetch("/api/data?op=ops_product_stats", { headers: { "x-app-token": localStorage.getItem("lh_token") || "" } })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d && d.byKey) { window.__lhStats = { at: Date.now(), data: d }; use(d); } else use(null); })
      .catch(() => use(null));
    return () => { dead = true; };
  }, [name]);
  if (stats === null) return null;
  const row = (label, val, strong) => (val == null ? null : (
    <div style={{ display: "flex", justifyContent: "space-between", gap: 14, padding: "3px 0" }}>
      <span style={{ fontFamily: sans, fontSize: 9.5, letterSpacing: 1.2, textTransform: "uppercase", color: "#8F8676" }}>{label}</span>
      <span style={{ fontFamily: sans, fontSize: 11.5, fontWeight: strong ? 600 : 500, color: "#1A1A1A", textAlign: "right" }}>{val}</span>
    </div>
  ));
  const arrow = (x) => (x == null ? null : x > 0 ? "▲ " + x + "%" : x < 0 ? "▼ " + Math.abs(x) + "%" : "→ 0%");
  return (
    <div onMouseDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}
      style={{ position: "absolute", zIndex: 120, top: 8, left: 8, right: 8, maxHeight: "calc(100% - 16px)", overflowY: "auto", background: "rgba(255,255,255,0.97)", border: "1px solid #1A1A1A", borderRadius: 2, boxShadow: "0 18px 50px rgba(26,26,26,0.22)", padding: "13px 15px", backdropFilter: "blur(4px)" }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 6 }}>
        <span style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: "#A39B8B" }}>Last 30 days</span>
        <button onClick={onClose} style={{ background: "none", border: "none", color: "#8F8676", cursor: "pointer", fontSize: 12, padding: 0 }}>✕</button>
      </div>
      {stats === undefined && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: "#8F8676" }}>Reading the numbers…</div>}
      {stats && (
        <>
          {row("Units · 7 days", stats.u7 != null ? stats.u7 + (stats.wow != null ? "  " + arrow(stats.wow) : "") : null, true)}
          {row("Net sales · 30d", stats.sales30 != null ? "$" + Number(stats.sales30).toLocaleString() : null)}
          {row("Page visits · 30d", stats.sess30)}
          {row("Page conversion", stats.cvr != null ? stats.cvr + "%" + (stats.storeCvr != null ? " (store " + stats.storeCvr + "%)" : "") : null)}
          {stats.cvrCredited && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 9.5, lineHeight: 1.4, color: "#8F8676", marginTop: 2 }}>Counts buyers who arrived via collections or home — Shopify only tracks landings per page.</div>}
          {row("Repeat buyers", stats.rpt != null ? stats.rpt + "%" : null)}
          {row("Weeks of cover", stats.cover)}
          {stats.amz && row("Amazon · 30d", stats.amz.sold30 + " sold · " + stats.amz.avail + " avail" + (stats.amz.inbound ? " · " + stats.amz.inbound + " inbound" : ""))}
          {stats.lever && (
            <div style={{ marginTop: 8, paddingTop: 8, borderTop: "1px solid #EFEDE7", fontFamily: sans, fontSize: 11, lineHeight: 1.5, color: "#1A1A1A" }}>
              <span style={{ fontWeight: 700 }}>Lever → </span>{stats.lever}
            </div>
          )}
        </>
      )}
    </div>
  );
}

// ── UGC / PR Schedule — the column renders as a Sept–Dec 2026 calendar ───────
// Each month: a mini date grid (the 15th marked — UGC to creators), the PR
// shipment list from the month card underneath; click opens the month card.
function PrCalendar({ monthCards, ugcNote, onOpen, wide = false }) {
  const sans = "'Helvetica Neue', Helvetica, Arial, sans-serif";
  const MONTHS = [["September", 8], ["October", 9], ["November", 10], ["December", 11]];
  const DOW = ["S", "M", "T", "W", "T", "F", "S"];
  return (
    <div style={{ marginBottom: 10 }}>
      <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: "#A39B8B", padding: "2px 6px 8px" }}>2026 · {ugcNote}</div>
      <div style={wide ? { display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(300px, 1fr))", gap: 10, alignItems: "start" } : {}}>
      {MONTHS.map(([nm, mi]) => {
        const card = monthCards.find((x) => (x.name || "").trim().toLowerCase() === nm.toLowerCase());
        const first = new Date(2026, mi, 1).getDay();
        const days = new Date(2026, mi + 1, 0).getDate();
        const bullets = card ? String(card.desc || "").split("\n").map((t) => t.replace(/^[-•]\s*/, "").trim()).filter(Boolean) : [];
        return (
          <div key={nm} onClick={() => card && onOpen(card.id)} title={card ? "Open " + nm : undefined}
            style={{ background: "#FFFFFF", border: "1px solid #E0E0DD", borderRadius: 8, padding: "10px 12px", marginBottom: 8, cursor: card ? "pointer" : "default" }}>
            <div style={{ fontFamily: sans, fontSize: 11, fontWeight: 600, letterSpacing: 1.5, textTransform: "uppercase", color: "#1A1A1A", marginBottom: 6 }}>{nm} <span style={{ color: "#A39B8B", fontWeight: 400 }}>2026</span></div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(7,1fr)", gap: 2, marginBottom: bullets.length ? 8 : 0 }}>
              {DOW.map((d, i) => <div key={"d" + i} style={{ fontFamily: sans, fontSize: 7.5, textAlign: "center", color: "#A39B8B" }}>{d}</div>)}
              {Array.from({ length: first }).map((_, i) => <div key={"e" + i} />)}
              {Array.from({ length: days }).map((_, i) => {
                const d = i + 1; const isUgc = d === 15;
                return (
                  <div key={d} title={isUgc ? "UGC delivered to creators no later than the 15th" : undefined}
                    style={{ fontFamily: sans, fontSize: 8.5, textAlign: "center", padding: "2px 0", borderRadius: 3, color: isUgc ? "#FFFFFF" : "#71716C", background: isUgc ? "#1A1A1A" : "transparent", fontWeight: isUgc ? 600 : 400 }}>{d}</div>
                );
              })}
            </div>
            {bullets.map((b, i) => <div key={i} style={{ fontFamily: sans, fontSize: 10.5, lineHeight: 1.5, color: "#444", padding: "1px 0" }}>• {b}</div>)}
          </div>
        );
      })}
      </div>
    </div>
  );
}

export default function Boards({ data, onSave, team = [], viewer = { name: "", email: "", owner: true }, onSaveTeam, gridPlanner = null, prHub = null, onSavePrHub = null, foldLedger = null, onSaveFoldLedger = null }) {
  const [boards, setBoards] = useState(data || null);
  const [loading, setLoading] = useState(!data);
  const [past, setPast] = useState([]);
  const [future, setFuture] = useState([]);
  const [ws, setWs] = useState(() => { try { const bv = localStorage.getItem("lh_brand_view"); if (bv && bv !== "all" && WORKSPACES.some((w) => w.id === bv)) return bv; return localStorage.getItem("lh_boards_ws") || "lavalle-haus"; } catch { return "lavalle-haus"; } });
  // Picking a brand up top (Content Brain) filters every sub-tab, this one included.
  useEffect(() => { const h = (e) => { const v = e.detail; if (v && v !== "all" && WORKSPACES.some((w) => w.id === v)) setWs(v); }; window.addEventListener("lh-brand-view", h); return () => window.removeEventListener("lh-brand-view", h); }, []);
  useEffect(() => { try { localStorage.setItem("lh_boards_ws", ws); } catch {} }, [ws]);
  // Refresh keeps you on the board you were in (per browser, so it works for
  // every team member too). Validated below once boards load.
  const [open, setOpen] = useState(() => { try { return localStorage.getItem("lh_boards_open") || null; } catch { return null; } });
  // LH Operations folder mode (her ask: too many mixed columns) — the board
  // shows its sections as clickable files; opening one focuses that column.
  const [opsFocus, setOpsFocus] = useState(() => { try { return localStorage.getItem("lh_ops_focus") || null; } catch { return null; } });
  const [statsFor, setStatsFor] = useState(null); // product name whose hover stats panel is open
  // Read a board aloud / take a spoken command (the TikTok Shop findings are
  // meant to be listened to, not read on a phone). See src/voice.js.
  const voice = useVoice();
  const [voiceMenu, setVoiceMenu] = useState(false);
  const [heard, setHeard] = useState("");         // last spoken command, shown back so a misheard one is obvious
  // Navigating away stops the voice — nothing should keep talking over the app.
  useEffect(() => { voice.stop(); voice.stopListening(); setVoiceMenu(false); setHeard(""); }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { try { if (opsFocus) localStorage.setItem("lh_ops_focus", opsFocus); else localStorage.removeItem("lh_ops_focus"); } catch {} }, [opsFocus]);
  const [editCard, setEditCard] = useState(null);
  // Comment/activity attribution follows the login; localStorage only backs up
  // house-password sessions that have no personal name.
  const [me, setMe] = useState(() => { try { return localStorage.getItem("lh_me") || ""; } catch { return ""; } });
  useEffect(() => { if (viewer.name && viewer.name !== me) setMe(viewer.name); }, [viewer.name]); // eslint-disable-line
  useEffect(() => { try { if (me) localStorage.setItem("lh_me", me); } catch {} }, [me]);
  // Display-only refresh: while a reel is in flight, pull the latest board state
  // every ~10s so the card's progress bar reflects reality. The actual advancing
  // (publish_item) is done by a single app-level poller (App.jsx) that runs on any
  // screen — keeping it there avoids two pollers double-firing on the same card.
  const boardsRef = useRef(boards); boardsRef.current = boards;
  useEffect(() => {
    if (!viewer.owner) return;
    const tick = async () => {
      const b = boardsRef.current || {};
      let inflight = false;
      for (const bk in b) for (const cd of ((b[bk] && b[bk].cards) || [])) if (cd.pub && (cd.pub.status === "converting" || cd.pub.status === "processing")) inflight = true;
      if (!inflight) return;
      try { const fresh = await (await fetch("/api/data", { cache: "no-store" })).json(); if (fresh && fresh.boards) setBoards(fresh.boards); } catch {}
    };
    const t = setInterval(tick, 10000);
    return () => clearInterval(t);
  }, [viewer.owner]);
  // Tapping the Boards sub-tab always lands on this home (Content Brain view),
  // even if a board was left open.
  useEffect(() => {
    const onSeg = (e) => { if (e.detail && e.detail.id === "content" && e.detail.seg === "boards") setOpen(null); };
    const onOpenBoard = (e) => setOpen(e.detail || null); // the Boards-chip dropdown jumps straight to a board (her ask Oct 6 2026)
    window.addEventListener("lh-seg-click", onSeg);
    window.addEventListener("lh-open-board", onOpenBoard);
    return () => { window.removeEventListener("lh-seg-click", onSeg); window.removeEventListener("lh-open-board", onOpenBoard); };
  }, []);

  // Recently viewed — per person, like Trello's home strip.
  const [recents, setRecents] = useState(() => { try { return JSON.parse(localStorage.getItem("lh_recent_boards") || "[]"); } catch { return []; } });
  const openBoard = (key) => {
    setOpen(key);
    setRecents((r) => { const next = [key, ...r.filter((x) => x !== key)].slice(0, 6); try { localStorage.setItem("lh_recent_boards", JSON.stringify(next)); } catch {} return next; });
  };
  const tileBg = (b) => (b && b.bg ? boardBgStyle(b.bg) : { background: "linear-gradient(150deg,#EDE9E2,#DDD5C8)" });
  const [bgMenu, setBgMenu] = useState(false);
  // Cliff notes (her ask Nov 20 2026): a strategy card can carry 4-5 plain lines
  // a teammate reads at a glance. The button only appears when the card has them.
  const [cliffOpen, setCliffOpen] = useState(null);
  const [slideshow, setSlideshow] = useState(false); // Analytics board: full-screen video slideshow with takeaways
  const [lookbook, setLookbook] = useState(false); // full-screen swipeable month view of a board's looks
  const [shoots, setShoots] = useState(null); // photoshoot dates from the connected calendar ([{month:"YYYY-MM", label, date}])
  const [linking, setLinking] = useState(null); // progress text while Link assets runs
  const [accessMenu, setAccessMenu] = useState(null); // boardKey whose access editor is open
  // phones: one column at a time, centered — swiping can never strand you on half a column
  const [narrowB, setNarrowB] = useState(typeof window !== "undefined" && window.innerWidth < 640);
  useEffect(() => { const onR = () => setNarrowB(window.innerWidth < 640); window.addEventListener("resize", onR); return () => window.removeEventListener("resize", onR); }, []);
  const [membersMenu, setMembersMenu] = useState(false); // open-board header member panel
  const [profileMember, setProfileMember] = useState(null); // member name whose Trello-style profile card is open
  const [profileActivity, setProfileActivity] = useState(false);
  const [listMenu, setListMenu] = useState(null); // list id whose ⋯ menu is open
  const [dragCard, setDragCard] = useState(null); // card id being dragged (Trello drag & drop)
  const [dropHint, setDropHint] = useState(null); // card id we'd drop before, or "list:<id>" for end-of-list
  const [touchDrag, setTouchDrag] = useState(null); // card id being long-press dragged (phone)
  // Live-reorder preview: while the finger travels, the list re-flows so cards
  // part around the drag — and the drop commits WHEREVER THE GAP IS, never a
  // recalculation at lift (recalculating at lift is what snapped cards back to
  // the bottom when the finger released over a header, gap or sticky bar).
  const [previewAt, setPreviewAt] = useState(null); // { listId, anchorId|null, after }
  const previewRef = useRef(null);
  const [touchPos, setTouchPos] = useState(null); // finger position for the drag ghost
  const touchTimer = useRef(null);
  const touchStartPos = useRef(null);
  const suppressClick = useRef(0);

  // Long-press drag on touch screens, like the Trello app: hold a card ~0.4s,
  // then slide it anywhere. Native listeners because React's are passive and
  // the page must stop scrolling while a card is in hand.
  useEffect(() => {
    if (!touchDrag) return;
    const hintFor = (x, y) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const cardEl = el.closest("[data-dragcard]");
      if (cardEl && cardEl.dataset.dragcard !== touchDrag) {
        const r = cardEl.getBoundingClientRect();
        return { type: "card", cardId: cardEl.dataset.dragcard, listId: cardEl.dataset.draglist, after: y > r.top + r.height / 2 };
      }
      const colEl = el.closest("[data-dragcol]");
      if (colEl) {
        // Not on a card — snap to the NEAREST card in this column by vertical
        // distance. Landing in a 6px gap used to mean "append to the end",
        // which yanked the card straight back to the bottom of the list.
        let best = null, bestD = Infinity;
        colEl.querySelectorAll("[data-dragcard]").forEach((ce) => {
          if (ce.dataset.dragcard === touchDrag) return;
          const r = ce.getBoundingClientRect();
          const d2 = Math.abs(y - (r.top + r.height / 2));
          if (d2 < bestD) { bestD = d2; best = { type: "card", cardId: ce.dataset.dragcard, listId: ce.dataset.draglist, after: y > r.top + r.height / 2 }; }
        });
        return best || { type: "list", listId: colEl.dataset.dragcol };
      }
      return null;
    };
    const lastPos = { x: 0, y: 0 };
    const onMove = (e) => {
      e.preventDefault();
      const t = e.touches[0];
      lastPos.x = t.clientX; lastPos.y = t.clientY;
      setTouchPos({ x: t.clientX, y: t.clientY });
      const h = hintFor(t.clientX, t.clientY);
      if (h) {
        const p = h.type === "card" ? { listId: h.listId, anchorId: h.cardId, after: h.after } : { listId: h.listId, anchorId: null, after: true };
        previewRef.current = p;
        setPreviewAt(p);
      }
      // h === null (sticky bar, page chrome): the last good preview stands
    };
    // While the card is lifted the page can't scroll (deliberate), so the
    // column scrolls itself whenever the finger parks near its edges.
    const scroller = setInterval(() => {
      if (!lastPos.y) return;
      const el = document.elementFromPoint(lastPos.x, lastPos.y);
      const colEl = el && el.closest("[data-dragcol]");
      const scrollEl = colEl && [...colEl.querySelectorAll("div")].find((d2) => d2.scrollHeight > d2.clientHeight + 4 && /auto|scroll/.test(getComputedStyle(d2).overflowY));
      if (scrollEl) {
        const r = scrollEl.getBoundingClientRect();
        if (lastPos.y < r.top + 90) scrollEl.scrollTop -= 16;
        else if (lastPos.y > r.bottom - 90) scrollEl.scrollTop += 16;
      }
      // and the page itself, for reaching other lists on a phone
      if (lastPos.y < 100) window.scrollBy(0, -14);
      else if (lastPos.y > window.innerHeight - 100) window.scrollBy(0, 14);
    }, 50);
    const onEnd = () => {
      const p = previewRef.current;
      if (p) moveCard(touchDrag, p.listId, p.anchorId, p.after);
      suppressClick.current = Date.now();
      previewRef.current = null;
      setPreviewAt(null); setTouchDrag(null); setDragCard(null); setDropHint(null); setTouchPos(null);
    };
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd);
    document.addEventListener("touchcancel", onEnd);
    return () => {
      clearInterval(scroller);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, [touchDrag, boards, open]); // eslint-disable-line

  // Lists reorder like Trello too — drag a column by its header (long-press on phones).
  const [dragList, setDragList] = useState(null);
  const [touchDragList, setTouchDragList] = useState(null);
  const moveList = (listId, beforeListId) => {
    const b = boards[open];
    const moving = b.lists.find((x) => x.id === listId);
    if (!moving || listId === beforeListId) return;
    let rest = b.lists.filter((x) => x.id !== listId);
    if (beforeListId) {
      const i = rest.findIndex((x) => x.id === beforeListId);
      rest = i === -1 ? [...rest, moving] : [...rest.slice(0, i), moving, ...rest.slice(i)];
    } else rest = [...rest, moving];
    patchBoard(open, { lists: rest });
  };
  useEffect(() => {
    if (!touchDragList) return;
    const colFor = (x, y) => {
      const el = document.elementFromPoint(x, y);
      if (!el) return null;
      const colEl = el.closest("[data-dragcol]");
      return colEl && colEl.dataset.dragcol !== touchDragList ? colEl.dataset.dragcol : null;
    };
    const onMove = (e) => {
      e.preventDefault();
      const t = e.touches[0];
      setTouchPos({ x: t.clientX, y: t.clientY });
      const c2 = colFor(t.clientX, t.clientY);
      setDropHint(c2 ? "listmove:" + c2 : null);
    };
    const onEnd = (e) => {
      const t = (e.changedTouches || [])[0];
      const c2 = t ? colFor(t.clientX, t.clientY) : null;
      if (c2) moveList(touchDragList, c2);
      suppressClick.current = Date.now();
      setTouchDragList(null); setDragList(null); setDropHint(null); setTouchPos(null);
    };
    document.addEventListener("touchmove", onMove, { passive: false });
    document.addEventListener("touchend", onEnd);
    document.addEventListener("touchcancel", onEnd);
    return () => {
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, [touchDragList, boards, open]); // eslint-disable-line

  // Move a whole list — cards and all — to another board (Trello's Move list).
  const moveListToBoard = (listId, destKey) => {
    const src = boards[open];
    const dest = boards[destKey];
    const list = src.lists.find((l) => l.id === listId);
    if (!list || !dest || destKey === open) return;
    const movingCards = src.cards.filter((cd) => cd.listId === listId);
    commit({
      ...boards,
      [open]: { ...src, lists: src.lists.filter((l) => l.id !== listId), cards: [...src.cards.filter((cd) => cd.listId !== listId), ...movingCards.map((cd) => ({ id: cd.id, _deleted: true }))] },
      [destKey]: { ...dest, lists: [...dest.lists, list], cards: [...dest.cards, ...movingCards] },
    });
  };

  // Duplicate a card in place (Trello's Copy).
  const duplicateCard = (boardKey, cardId) => {
    const b = boards[boardKey];
    const src = b.cards.find((x) => x.id === cardId);
    if (!src) return;
    const clone = { ...src, id: uid(), name: src.name + " (copy)", done: false, pub: null, comments: [], members: src.members || [] };
    const i = b.cards.findIndex((x) => x.id === cardId);
    patchBoard(boardKey, { cards: [...b.cards.slice(0, i + 1), clone, ...b.cards.slice(i + 1)] });
  };

  // Trello-style drag & drop: drop on a card inserts before it, drop on the
  // list body appends. Order lives in the board's cards array.
  const moveCard = (cardId, toListId, anchorCardId, placeAfter) => {
    const b = boards[open];
    const moving = b.cards.find((x) => x.id === cardId);
    if (!moving || (moving.listId === toListId && anchorCardId === cardId)) return;
    let rest = b.cards.filter((x) => x.id !== cardId);
    // The month view pours both cycles into one schedule column. A card dragged
    // inside it must KEEP its own cycle — its list is what indexes the grid
    // (grid 1 = posts 1-21, grid 2 = 22-42), so adopting the column's list
    // would silently move a post to the wrong grid.
    const schedRx = /^schedule\b/i;
    const fromSched = schedRx.test(((b.lists || []).find((l0) => l0.id === moving.listId) || {}).name || "");
    const toSched = schedRx.test(((b.lists || []).find((l0) => l0.id === toListId) || {}).name || "");
    const keepList = fromSched && toSched;
    const moved = { ...moving, listId: keepList ? moving.listId : toListId }; // _touched is SERVER-assigned; the client never writes it (clock-independence, Sep 7)
    if (anchorCardId) {
      const i = rest.findIndex((x) => x.id === anchorCardId);
      // placeAfter: dropped on the lower half of the anchor card → land below
      // it. Insert-before-only meant dragging DOWN one slot was a no-op.
      rest = i === -1 ? [...rest, moved] : [...rest.slice(0, i + (placeAfter ? 1 : 0)), moved, ...rest.slice(i + (placeAfter ? 1 : 0))];
    } else rest = [...rest, moved];
    patchBoard(open, { cards: rest });
  };
  const [narrow, setNarrow] = useState(() => typeof window !== "undefined" && window.innerWidth < 700);
  useEffect(() => {
    const onR = () => setNarrow(window.innerWidth < 700);
    window.addEventListener("resize", onR);
    return () => window.removeEventListener("resize", onR);
  }, []);
  const teamByName = useMemo(() => { const m = {}; team.forEach((t) => { m[t.name] = t; }); return m; }, [team]);

  // Account health now lives in the ContentBrain component on the home page.
  const setAvatar = (memberName, dataUrl) => {
    if (!onSaveTeam) return;
    onSaveTeam(team.map((t) => (t.name === memberName ? { ...t, avatar: dataUrl } : t)));
  };

  // Board access — board.access = null/[] means everyone with the Content tab;
  // otherwise only the listed roster members (and the owner) see the board.
  const canSee = (b) => {
    if (!b) return false;
    if (viewer.owner || !b.access || !b.access.length) return true;
    return b.access.some((n) => n === viewer.name || (viewer.email && n.toLowerCase() === viewer.email.toLowerCase()));
  };
  const toggleAccess = (boardKey, memberName) => {
    const b = boards[boardKey];
    const cur = b.access || [];
    const next = cur.includes(memberName) ? cur.filter((x) => x !== memberName) : [...cur, memberName];
    commit({ ...boards, [boardKey]: { ...b, access: next.length ? next : null } });
  };

  // Link assets: walk <asset root>/<Month>/<Reels|Carousels> in Drive and stamp
  // each "Post N" card with a direct link to its numbered file.
  const runLinkAssets = async (boardKey) => {
    const b = boards[boardKey];
    let root = b.assetRoot;
    if (!root) {
      root = prompt("Paste the Drive folder that holds the month folders (April, May, June…)");
      if (!root || !driveIdFrom(root)) return;
    }
    setLinking("Reading Drive…");
    try {
      const listName = {}; b.lists.forEach((l) => { listName[l.id] = l.name; });
      const months = [...new Set(b.cards.map((cd) => monthOf(cd.name, listName[cd.listId])).filter(Boolean))];
      const rootEntries = await driveLs(driveIdFrom(root));
      const monthMaps = {};
      for (const m of months) {
        const mf = rootEntries.find((f) => f.folder && f.name.toLowerCase().includes(m));
        if (!mf) continue;
        const inside = await driveLs(mf.id);
        const map = { reels: {}, carousels: {} };
        for (const kind of ["reels", "carousels"]) {
          const sub = inside.find((f) => f.folder && new RegExp(kind.slice(0, -1), "i").test(f.name));
          if (!sub) continue;
          map[kind + "Id"] = sub.id;
          (await driveLs(sub.id)).forEach((f) => { const n = /^(\d+)/.exec(f.name); if (n && !map[kind][n[1]]) map[kind][n[1]] = f; });
        }
        monthMaps[m] = map;
        setLinking("Reading Drive… " + m + " ✓");
      }
      let linked = 0;
      const cards = b.cards.map((cd) => {
        const m = monthOf(cd.name, listName[cd.listId]); const num = postNumOf(cd.name);
        if (!m || !num || !monthMaps[m]) return cd;
        const map = monthMaps[m];
        const kind = isCarouselCard(cd.name) && !isReelCard(cd.name) ? "carousels" : "reels";
        const hit = map[kind][num] || map[kind === "reels" ? "carousels" : "reels"][num];
        const url = hit ? (hit.folder ? "https://drive.google.com/drive/folders/" + hit.id : "https://drive.google.com/file/d/" + hit.id + "/view")
          : map[kind + "Id"] ? "https://drive.google.com/drive/folders/" + map[kind + "Id"] : null;
        if (!url || cd.assetUrl === url) return cd;
        linked++;
        return { ...cd, assetUrl: url };
      });
      commit({ ...boards, [boardKey]: { ...b, assetRoot: root, cards } });
      setLinking(null);
      alert(linked + " cards linked to their Drive assets.");
    } catch (e) {
      setLinking(null);
      alert(String(e.message || e).includes("google") ? "Google Drive isn't connected — open /api/google-auth once, then run this again." : "Link assets failed: " + (e.message || e));
    }
  };

  // Sync covers: pull the numbered files from this brand's Cover Photos ▸ <Month>
  // folder and stamp each "Post N" card's cover. Re-runnable whenever The Loft
  // drops new covers in the folder.
  const runSyncCovers = async (boardKey) => {
    setLinking("Syncing covers…");
    try {
      const tok = localStorage.getItem("lh_token") || "";
      const r = await fetch("/api/data?op=sync_covers", { method: "POST", headers: { "Content-Type": "application/json", "x-app-token": tok }, body: JSON.stringify({ boardKey }) });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || ("sync " + r.status));
      const fresh = await (await fetch("/api/data")).json();
      if (fresh && fresh.boards) setBoards(fresh.boards);
      setLinking(null);
      const msg = (d.report || []).map((x) => x.month + ": " + (x.covered != null ? x.covered + "/" + x.files + " covered" : x.status)).join(" · ");
      alert("Covers synced from Drive — " + (msg || "done"));
    } catch (e) {
      setLinking(null);
      alert(String(e.message || e).includes("google") ? "Google Drive isn't connected — open /api/google-auth once, then run this again." : "Sync covers failed: " + (e.message || e));
    }
  };

  // First run: seed from the Trello export; later runs merge covers/members once.
  useEffect(() => {
    (async () => {
      if (boards && boards._mediaV3) return;
      try {
        const seed = await fetch("/boards-seed.json").then((r) => r.json());
        if (!boards) {
          setBoards(seed);
          onSave && onSave(seed);
        } else {
          const next = { ...boards, _mediaV2: true, _mediaV3: true };
          for (const [key, sb] of Object.entries(seed)) {
            if (key.startsWith("_") || !next[key]) continue;
            const seedById = {};
            (sb.cards || []).forEach((sc) => { seedById[sc.id] = sc; });
            next[key] = { ...next[key], cards: next[key].cards.map((card) => {
              const sc = seedById[card.id];
              if (!sc) return card;
              return {
                ...card,
                // restore the real notes if ours still carry the [link] placeholders
                desc: sc.desc && (!card.desc || card.desc.includes("[link]")) ? sc.desc : card.desc,
                links: (card.links && card.links.length) ? card.links : (sc.links || []),
                attachments: (card.attachments && card.attachments.length) ? card.attachments : (sc.attachments || []),
                members: (card.members && card.members.length) ? card.members : (sc.members || []),
                cover: card.cover || sc.cover || null,
              };
            }) };
          }
          setBoards(next);
          onSave && onSave(next);
        }
      } catch (e) { if (!boards) setBoards({}); }
      setLoading(false);
    })();
  }, []);

  const commit = (next) => { setPast((p) => [...p.slice(-49), boards]); setFuture([]); setBoards(next); onSave && onSave(next); };
  // The Fold · Ledger board (cost + ad-spend sheet) — self-seeds once for the
  // owner so the tile exists without touching the stored seed file.
  useEffect(() => {
    if (!viewer.owner || !boards || !boards["the-fold"] || boards["the-fold-ledger"]) return;
    commit({ ...boards, "the-fold-ledger": { name: "The Fold · Ledger", ws: "the-fold",
      lists: [{ id: "fl-rules", name: "How this board works" }, { id: "fl-notes", name: "Partner notes" }],
      cards: [
        { id: "flc-rules", listId: "fl-rules", name: "RULES — every time we add a new item to The Fold", labels: [], members: [], comments: [],
          desc: "1. WHOLESALE FIRST. Look up what we actually paid in FashionGo order history (fashiongo.net → My Orders → Purchased Items). Never set a price without the cost.\n2. RETAIL = 3–4x WHOLESALE so the price carries its own marketing budget — but HOLD THE 3x FLOOR while clothing sales are still near zero: the $35/day cap can't buy our way past an uncompetitive price. The sheet flags markup red under 3x and taupe over 4x.\n3. ADD THE ROW the same day the item is added to the site: name, SEASON, wholesale, retail, UNITS BOUGHT. Units + wholesale drive the break-even column (units each piece must sell to cover its share of shoot costs plus its own ads).\n4. AD ALLOTMENT: give the piece a monthly ad line from the $35/day pool BEFORE it runs. Concentrate — 2–3 pieces at a time, current season first — never spread the cap thin.\n5. PHOTOS come from Ashe Design's Drive deliveries; the product goes up as a DRAFT and publishes with its drop.\n6. WEEKLY: ads partner updates Spent / CPC / ROAS / Live per piece. Verdicts are automatic — Scale (ROAS ≥ 2.5), Hold (≥ 1.2), Cut (below, after $25 spent). Shift budget toward Scale pieces.\n7. MONTHLY: Close month archives the month (it stays in the Year-to-date view), then re-split allotments from the verdicts and the season we're entering.\n8. HANDOFF: Export CSV or Copy digest — written for the ads partner (or her Claude) to propose next month's per-piece spend and report back." },
        { id: "flc-auto", listId: "fl-rules", name: "Automations wired to this board", labels: [], members: [], comments: [],
          desc: "· This board self-created with the ledger sheet on it; fall-drop pieces and verified shoot costs (from the 2026 receipts email label) were pre-seeded.\n· MONDAYS 8:30 AM — \"TF conversion deep-dive\" scheduled task: carries Friday's Lavalle Haus deep-dive findings to The Fold, sweeps Maison Margiela / The Row / Toteme / Brunello Cucinelli, checks every Fold PDP for breakage.\n· FRIDAYS 8:30 AM — the LH deep-dive now saves its report to disk so Monday's task can read it.\n· Pricing rule (3–4x FashionGo wholesale) is saved in Claude's permanent memory and enforced whenever an item is added." },
      ] } });
  }, [boards, viewer.owner]); // eslint-disable-line
  // Lavalle Sisters · Analytics board (videos being studied + takeaways) —
  // self-seeds once for the owner, the same way the Fold ledger does.
  useEffect(() => {
    if (!viewer.owner || !boards || !boards["lavalle-sisters"] || boards[ANALYTICS_BOARD_KEY]) return;
    commit({ ...boards, [ANALYTICS_BOARD_KEY]: ANALYTICS_BOARD });
  }, [boards, viewer.owner]); // eslint-disable-line
  // Seeded Analytics cards gain their "She wrote:" and "Example:" lines under
  // the takeaway. Only ever ADDS a line a seeded card lacks; her edits stay.
  useEffect(() => {
    const ab = boards && boards[ANALYTICS_BOARD_KEY];
    if (!viewer.owner || !ab || !Array.isArray(ab.cards)) return;
    const PRE = ["She wrote:", "Example:"];
    const seedLines = {};
    ANALYTICS_BOARD.cards.forEach((sc) => { seedLines[sc.id] = PRE.map((pf) => (sc.desc || "").split("\n").find((x) => x.startsWith(pf)) || null); });
    const missing = (cd) => (seedLines[cd.id] || []).filter((l, k) => l && !(cd.desc || "").split("\n").some((x) => x.startsWith(PRE[k])));
    const need = ab.cards.filter((cd) => !cd._deleted && missing(cd).length);
    if (!need.length) return;
    const ids = new Set(need.map((cd) => cd.id));
    commit({ ...boards, [ANALYTICS_BOARD_KEY]: { ...ab, cards: ab.cards.map((cd) => {
      if (!ids.has(cd.id)) return cd;
      const lines = (cd.desc || "").split("\n");
      const add = missing(cd);
      // "She wrote" sits right under the takeaway, the example after it.
      add.forEach((l) => {
        const tk = lines.findIndex((x) => /^Takeaway:/i.test(x));
        const sw = lines.findIndex((x) => x.startsWith("She wrote:"));
        const at = l.startsWith("Example:") && sw >= 0 ? sw + 1 : (tk >= 0 ? tk + 1 : 0);
        lines.splice(at, 0, l);
      });
      return { ...cd, desc: lines.join("\n") };
    }) } });
  }, [boards, viewer.owner]); // eslint-disable-line
  const undo = () => { if (!past.length) return; const prev = past[past.length - 1]; setPast((p) => p.slice(0, -1)); setFuture((f) => [boards, ...f].slice(0, 50)); setBoards(prev); onSave && onSave(prev); };
  const redo = () => { if (!future.length) return; const nxt = future[0]; setFuture((f) => f.slice(1)); setPast((p) => [...p.slice(-49), boards]); setBoards(nxt); onSave && onSave(nxt); };

  const workspace = WORKSPACES.find((w) => w.id === ws) || WORKSPACES[0];
  const _openBoard = open && boards ? boards[open] : null;
  const board = _openBoard && canSee(_openBoard) ? _openBoard : null;
  const folderMode = open === "rh-operations";
  // A column can ship collapsed (list.collapsed) — the archive gives "Posted"
  // that flag so a finished grid's 21 cards stay reachable without filling the
  // board. colOpen overrides per session: undefined = follow the flag.
  const [colOpen, setColOpen] = useState({});
  // Month sub-tabs (her ask Oct 20 2026, "like a google sheet"): lists may
  // carry a `month` name; when any do, a Sheets-style tab strip pins to the
  // bottom and the columns filter to the active month. Untagged lists are
  // month-agnostic (Strategy Outline, the Grid card) and show on EVERY tab.
  // her ask Oct 24 2026: a refresh must LEAVE her on the month she was reading —
  // it used to snap back to the calendar month every reload.
  const monthTabKey = open ? "lh_month_tab_" + open : null;
  const [monthTab, setMonthTab] = useState(() => { try { return monthTabKey ? localStorage.getItem(monthTabKey) : null; } catch { return null; } });
  const pickMonthTab = (m) => { setMonthTab(m); try { if (monthTabKey) localStorage.setItem(monthTabKey, m); } catch {} };
  const MONTH_SEQ = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  // A tab LABEL may be a plain month ("November") or a month plus a part
  // ("Nov PT I" / "Nov PT II") — her ask Nov 20 2026, when one calendar month
  // carries two cycles and the second must not land on the first one's tab.
  // Everything downstream still needs the real month behind the label, so keep
  // the two separate: `activeMonth` is the LABEL, `activeMonthName` the month.
  const MONTH_OF_LABEL = (s0) => {
    const t = String(s0 || "").trim();
    const full = MONTH_SEQ.find((m) => new RegExp("^" + m + "\\b", "i").test(t));
    if (full) return full;
    const ab = /^(jan|feb|mar|apr|may|jun|jul|aug|sept|sep|oct|nov|dec)\b/i.exec(t);
    return ab ? MONTH_SEQ.find((m) => m.toLowerCase().startsWith(ab[1].toLowerCase().replace(/^sept$/, "sep"))) || null : null;
  };
  const boardMonths = board
    ? (() => {
        const seen = [];
        (board.lists || []).forEach((l) => { if (l.month && !seen.includes(l.month)) seen.push(l.month); });
        return seen.sort((a, b) => {
          const ia = MONTH_SEQ.indexOf(MONTH_OF_LABEL(a)), ib = MONTH_SEQ.indexOf(MONTH_OF_LABEL(b));
          if (ia !== ib) return ia - ib;                       // calendar order first
          return seen.indexOf(a) - seen.indexOf(b);            // then the order the columns sit in
        });
      })()
    : [];
  // DATE-DRIVEN month strip (the Fold, Nov 10 2026). A Sisters cycle posts
  // DAILY, so its 21 posts fit inside one calendar month and a `month` tag on
  // the whole column is honest. The Fold posts Tuesday/Thursday, so one
  // 21-post cycle spans about two and a half months: tagging that column
  // "November" labelled Aug 16 \u2013 Dec 31 as a single month and left December
  // with no tab at all (hers, Nov 10 2026: "it says august to november and sub
  // tab says january but theres nothing for december, this makes no sense").
  // So when a board carries no column tags but its Schedule columns hold dated
  // posts, the tabs come from THE DATE IN EACH POST'S NAME and the Schedule
  // columns filter card-by-card. Every other column stays month-agnostic and
  // shows on every tab, exactly as an untagged column does on Sisters.
  const schedColRx = /^schedule\b/i;
  // A card in a Schedule column with NO month in its name is month-agnostic and
  // shows on every tab. That is right for a loose note, but an ABBREVIATED month
  // used to fall through the same hole: "… (Instagram Nov 6)" matched nothing,
  // so a November to-do sat on the December tab too (hers, Nov 12 2026: "makes
  // no sense that this image that was already posted is on decembers log").
  // An abbreviation followed by a day number is a date, so count it.
  const MONTH_ABBR = { jan: "January", feb: "February", mar: "March", apr: "April", may: "May", jun: "June", jul: "July", aug: "August", sep: "September", sept: "September", oct: "October", nov: "November", dec: "December" };
  const monthOfName = (nm) => {
    const m = /\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/i.exec(nm || "");
    if (m) return m[1][0].toUpperCase() + m[1].slice(1).toLowerCase();
    const a = /\b(jan|feb|mar|apr|may|jun|jul|aug|sept|sep|oct|nov|dec)\.?\s+\d{1,2}\b/i.exec(nm || "");
    return a ? MONTH_ABBR[a[1].toLowerCase()] : null;
  };
  const dateMonths = useMemo(() => {
    if (!board || boardMonths.length) return [];
    const first = new Map();
    (board.lists || []).filter((l) => schedColRx.test((l.name || "").trim())).forEach((l) => {
      (board.cards || []).forEach((x) => {
        if (x.listId !== l.id || x._deleted) return;
        const mo = monthOfName(x.name); if (!mo) return;
        const n = Number((/^post\s*(\d+)/i.exec(x.name || "") || [])[1] || 0) || 999;
        if (!first.has(mo) || n < first.get(mo)) first.set(mo, n);
      });
    });
    // Chronological, NOT calendar order: post numbers run forward through the
    // cycle, so the lowest post number in each month puts the tabs in
    // November \u2192 December \u2192 January order instead of January first.
    return [...first.entries()].sort((a, b) => a[1] - b[1]).map(([m]) => m);
  }, [board, boardMonths.length]); // eslint-disable-line
  const monthStrip = boardMonths.length ? boardMonths : dateMonths;
  const byDateMonths = !boardMonths.length && dateMonths.length > 0;
  const nowMonthName = MONTH_SEQ[new Date().getMonth()];
  const activeMonth = monthStrip.length
    ? (monthStrip.includes(monthTab)
        ? monthTab
        : (monthStrip.includes(nowMonthName) ? nowMonthName : (monthStrip.find((m) => MONTH_OF_LABEL(m) === nowMonthName) || monthStrip[0])))
    : null;
  // the calendar month behind the active LABEL, for every rule that matches a month written in a card name
  const activeMonthName = activeMonth ? (MONTH_OF_LABEL(activeMonth) || activeMonth) : null;
  // Per-sub-tab background (her ask Nov 20 2026): each cycle's tab can carry
  // its own photo, so two cycles inside one month don't look like one board.
  // `bgTabs` is {label: url}; the board-level `bg` stays the fallback.
  const bgNow = board ? (((board.bgTabs || {})[activeMonth]) || board.bg || null) : null;
  // How far the posting is planned, not a card count (her ask Oct 5 2026).
  // Lives up here now because the sticky board bar shows it.
  const boardSpan = React.useMemo(() => {
    if (!board) return "";
    const MO_H = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
    const ds = (board.cards || []).filter((cd) => !cd._deleted)
      .map((cd) => /^Post\s*\d+\s+(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\s+([A-Za-z]+)\s+(\d+)/i.exec(cd.name || ""))
      .filter(Boolean)
      .map((m) => { const mo = MO_H[m[1].toLowerCase()]; return mo == null ? null : { t: (mo >= 6 ? mo : mo + 12) * 40 + Number(m[2]), lb: m[1].slice(0, 3) + " " + Number(m[2]) }; })
      .filter(Boolean).sort((a, b) => a.t - b.t);
    if (ds.length > 1) return "planned " + ds[0].lb + " \u2013 " + ds[ds.length - 1].lb;
    return (board.cards || []).length + " cards";
  }, [board]);
  // A card that NAMES a tab belongs to that tab only (her ask Nov 20 2026: two
  // strategy cards showed on one tab because both resolve to "November"). Match
  // the longest label first so "Nov PT II" wins over "Nov PT I", which is a
  // prefix of it.
  // A label may be abbreviated ("Nov PT II") while the card spells the month out
  // ("Strategy Outline — November PT II"). Compare on both forms, so the month
  // rule can still see a November sibling and last month's card steps aside.
  const expandLabel = (l) => { const m = MONTH_OF_LABEL(l); if (!m) return l; return m + String(l).slice(String(l).split(/\s+/)[0].length); };
  const labelForms = (l) => [String(l).toLowerCase(), expandLabel(l).toLowerCase()];
  const labelsByLen = [...monthStrip].sort((a, b) => expandLabel(b).length - expandLabel(a).length).filter((l) => l.length > 3);
  // a label that is not a month sorts by where its column sits, not by calendar
  const labelOfName = (nm) => { const t = String(nm || "").toLowerCase(); return labelsByLen.find((l) => labelForms(l).some((f) => t.includes(f))) || null; };
  // On a date-driven board the cycles are a STORAGE split (grid 1 = posts 1-21,
  // grid 2 = 22-42), not something the month view should show. A month that
  // straddles the boundary used to render both columns side by side — hers,
  // Nov 12 2026: "there also shouldnt be two columns for december. It should
  // always be 1-21 and if month breaks into next month it should still say
  // 1-21 but just first card should be continuation of where that 1-21 log
  // left off." So render only the FIRST schedule column and pour every
  // schedule card dated in this month into it, in post order.
  const schedListIds = board && byDateMonths ? board.lists.filter((l) => schedColRx.test((l.name || "").trim())).map((l) => l.id) : [];
  const monthLists = board
    ? (boardMonths.length
        ? board.lists.filter((l) => !l.month || l.month === activeMonth)
        : board.lists.filter((l) => !schedListIds.length || !schedListIds.includes(l.id) || l.id === schedListIds[0]))
    : [];
  useEffect(() => { let v = null; try { v = open ? localStorage.getItem("lh_month_tab_" + open) : null; } catch {} setMonthTab(v || null); }, [open]);
  useEffect(() => { if (opsFocus && board && folderMode && !board.lists.some((l0) => l0.id === opsFocus)) setOpsFocus(null); }, [opsFocus, board, folderMode]);
  useEffect(() => {
    try { window.dispatchEvent(new CustomEvent("lh-board-state", { detail: !!open })); } catch {}
    try {
      if (open) {
        localStorage.setItem("lh_boards_open", open);
        // The board you are IN defines the brand context: switching to Grids /
        // Schedule / Analytics follows this board's brand without re-picking.
        const wOp = WORKSPACES.find((w0) => (w0.boards || []).includes(open));
        if (wOp && ["lavalle-sisters", "lavalle-haus", "the-fold"].includes(wOp.id)) {
          localStorage.setItem("lh_brand_view", wOp.id);
          window.dispatchEvent(new CustomEvent("lh-brand-view", { detail: wOp.id }));
        }
      } else localStorage.removeItem("lh_boards_open");
    } catch {}
  }, [open]);
  useEffect(() => { if (open && boards && Object.keys(boards).length > 1 && (!boards[open] || !canSee(boards[open]))) setOpen(null); }, [open, boards]); // restored board gone or not allowed → boards home (never while data is still loading)

  const memberPool = useMemo(() => {
    const set = new Set(team.map((t) => t.name).filter(Boolean));
    if (boards) Object.values(boards).forEach((b) => { if (b && b.cards) b.cards.forEach((x) => (x.members || []).forEach((m) => set.add(m))); });
    return [...set].sort();
  }, [boards, team]);

  // name → roster email (loose match: exact, or first names line up)
  const emailFor = (name) => {
    const n = (name || "").trim().toLowerCase();
    const hit = team.find((t) => t.email && (
      t.name.trim().toLowerCase() === n ||
      n.startsWith(t.name.trim().toLowerCase().split(" ")[0]) ||
      t.name.trim().toLowerCase().startsWith(n.split(" ")[0])
    ));
    return hit ? hit.email : null;
  };

  // email everyone tagged on the card (except whoever made the change)
  const notify = (card, summary, extraNames = []) => {
    const names = new Set([...(card.members || []), ...extraNames]);
    names.forEach((m) => {
      if (me && m.trim().toLowerCase().startsWith(me.trim().toLowerCase().split(" ")[0])) return;
      const to = emailFor(m);
      if (!to) return;
      fetch("/api/data?op=notify", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ to, subject: "Board update — " + card.name, itemTitle: card.name, itemDetail: summary, assignedBy: me || "Lavalle Haus OS Boards" }),
      }).catch(() => {});
    });
  };

  if (loading || !boards) return <div style={{ fontFamily: sans, fontSize: 12, letterSpacing: 2, color: c.sub, textAlign: "center", padding: 50 }}>OPENING THE BOARDS…</div>;

  const boardsIndex = {};
  Object.entries(boards).forEach(([k, b]) => { if (!k.startsWith("_") && b && b.lists) boardsIndex[k] = { name: b.name, lists: b.lists }; });

  const editing = editCard && boards[editCard.boardKey]
    ? (editCard.isNew ? { id: null, listId: editCard.listId, name: "", desc: "", due: null, labels: [], members: [], cover: null, comments: [] } : boards[editCard.boardKey].cards.find((x) => x.id === editCard.cardId))
    : null;

  const patchBoard = (bk, patch, base) => commit({ ...(base || boards), [bk]: { ...(base || boards)[bk], ...patch } });

  const sysComment = (text) => ({ id: uid(), by: me || "Someone", text, at: new Date().toISOString(), sys: true });

  const saveCard = (vals, targetBoardKey) => {
    const srcKey = editCard.boardKey;
    const destKey = targetBoardKey || srcKey;
    const old = editCard.isNew ? null : boards[srcKey].cards.find((x) => x.id === editCard.cardId);
    // describe what changed, for activity + email
    const changes = [];
    if (old) {
      if (old.name !== vals.name) changes.push("renamed");
      if ((old.desc || "") !== (vals.desc || "")) changes.push("notes updated");
      if ((old.due || null) !== (vals.due || null)) changes.push("due date " + (vals.due ? new Date(vals.due).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "cleared"));
      if ((old.cover || null) !== (vals.cover || null)) changes.push(vals.cover ? "cover updated" : "cover removed");
      if (JSON.stringify(old.labels || []) !== JSON.stringify(vals.labels || [])) changes.push("tags updated");
      if (destKey !== srcKey) changes.push("moved to " + boardsIndex[destKey].name);
      else if (old.listId !== vals.listId) changes.push("moved to “" + (boardsIndex[destKey].lists.find((l) => l.id === vals.listId) || {}).name + "”");
      if ((old.done || false) !== (vals.done || false)) changes.push(vals.done ? "marked done" : "reopened");
      const added = (vals.members || []).filter((m) => !(old.members || []).includes(m));
      if (added.length) changes.push("tagged " + added.join(", "));
    }
    const summary = old ? (changes.length ? changes.join(" · ") : null) : "card created";
    const withActivity = summary ? [...(vals.comments || []), sysComment(summary)] : (vals.comments || []);
    const cardOut = editCard.isNew
      ? { id: uid(), ...vals, comments: withActivity }
      : { ...old, ...vals, comments: withActivity };

    if (destKey === srcKey) {
      const nextCards = editCard.isNew ? [...boards[srcKey].cards, cardOut] : boards[srcKey].cards.map((x) => (x.id === editCard.cardId ? cardOut : x));
      // any custom tag on the saved card joins the board's saved-tags bank
      patchBoard(srcKey, { cards: nextCards, tagBank: unionTagBank(boards[srcKey], nextCards) });
    } else {
      // cross-board move: remove from source, add to destination
      const next = { ...boards };
      next[srcKey] = { ...next[srcKey], cards: [...next[srcKey].cards.filter((x) => x.id !== editCard.cardId), { id: editCard.cardId, _deleted: true }] }; // tombstone: the server only deletes cards told to delete
      next[destKey] = { ...next[destKey], cards: [...next[destKey].cards, cardOut] };
      next[destKey].tagBank = unionTagBank(boards[destKey], next[destKey].cards);
      commit(next);
    }
    if (summary && (cardOut.members || []).length) notify(cardOut, summary);
    setEditCard(null);
  };

  // Saved-tags bank management from the card sheet: explicit add (typed tag),
  // remove (hides it from presets — cards already tagged keep it), rename
  // (bank + every card on the board carrying it).
  const tagBankAct = (bk, action) => {
    const bd = boards[bk]; if (!bd) return;
    const bank = [...bankOf(bd)];
    const hidden = (bd.tagBankHidden || []);
    if (action.add) {
      const n = String(action.add.n || "").trim(); if (!n || isHouseTag(n)) return;
      const k = n.toLowerCase();
      const nb = bank.some((t) => t.n.toLowerCase() === k) ? bank : [...bank, { n, c: action.add.c || "#E9E6DF" }];
      patchBoard(bk, { tagBank: nb, tagBankHidden: hidden.filter((h) => String(h).toLowerCase() !== k) });
    } else if (action.remove) {
      const k = String(action.remove).toLowerCase();
      patchBoard(bk, { tagBank: bank.filter((t) => t.n.toLowerCase() !== k), tagBankHidden: [...hidden.filter((h) => String(h).toLowerCase() !== k), action.remove] });
    } else if (action.rename) {
      const from = String(action.rename.from || ""), to = String(action.rename.to || "").trim();
      if (!to || isHouseTag(to)) return;
      const kf = from.toLowerCase();
      const nb = bank.map((t) => (t.n.toLowerCase() === kf ? { ...t, n: to } : t));
      const cards = bd.cards.map((cd) => {
        if (!(cd.labels || []).some((L) => (((typeof L === "string" ? L : L && L.n) || "").toLowerCase() === kf))) return cd;
        return { ...cd, labels: cd.labels.map((L) => { const nm = ((typeof L === "string" ? L : L && L.n) || ""); if (nm.toLowerCase() !== kf) return L; return typeof L === "string" ? { n: to, c: "#E9E6DF" } : { ...L, n: to }; }) };
      });
      patchBoard(bk, { tagBank: nb, cards });
    }
  };

  // Persist a single field (e.g. cover) immediately, without closing the sheet —
  // so a change survives even if the sheet is dismissed by tapping the backdrop.
  const patchCard = (partial) => {
    if (!editCard || editCard.isNew) return;
    const bk = editCard.boardKey;
    if (!boards[bk]) return;
    patchBoard(bk, { cards: boards[bk].cards.map((x) => (x.id === editCard.cardId ? { ...x, ...partial } : x)) });
  };

  // Analytics board: her verdict on a studied video (a label) and her one-line
  // why (a "Her note:" line), from the slideshow or straight from the tile.
  const rateCard = (bk, cardId, v) => { if (!boards[bk]) return; patchBoard(bk, { cards: boards[bk].cards.map((x) => (x.id === cardId ? { ...x, labels: withTaste(x.labels, v) } : x)) }); };
  const noteCard = (bk, cardId, text) => { if (!boards[bk]) return; patchBoard(bk, { cards: boards[bk].cards.map((x) => (x.id === cardId ? { ...x, desc: withNote(x.desc, text) } : x)) }); };

  const deleteCard = () => {
    const bk = editCard.boardKey;
    const card = boards[bk].cards.find((x) => x.id === editCard.cardId);
    patchBoard(bk, { cards: [...boards[bk].cards.filter((x) => x.id !== editCard.cardId), { id: editCard.cardId, _deleted: true }] }); // tombstone: the server only deletes cards told to delete
    if (card && (card.members || []).length) notify(card, "card removed from " + boards[bk].name);
    setEditCard(null);
  };

  const toggleDone = (bk, cardId) => {
    const card = boards[bk].cards.find((x) => x.id === cardId);
    const nowDone = !card.done;
    patchBoard(bk, { cards: boards[bk].cards.map((x) => (x.id === cardId ? { ...x, done: nowDone, comments: [...(x.comments || []), sysComment(nowDone ? "marked done" : "reopened")] } : x)) });
    if ((card.members || []).length) notify(card, nowDone ? "marked done — posted" : "reopened");
    // Last post of a 21-grid: back the grid up to Drive and move its cards to
    // "Posted". The server does the work and refuses unless Drive took a copy.
    if (nowDone) {
      const lst = (boards[bk].lists || []).find((l) => l.id === card.listId);
      if (lst && /^(?:schedule|grid)\b.*\d+\s*[-\u2013]\s*\d+/i.test(String(lst.name || ""))) {
        const rest = boards[bk].cards.filter((x) => x.listId === card.listId && x.id !== cardId && !x._deleted);
        if (rest.length && rest.every((x) => x.done)) {
          setTimeout(() => {
            fetch("/api/data?op=grid_archive", { method: "POST", headers: { "Content-Type": "application/json", "x-app-token": localStorage.getItem("lh_token") || "" }, body: JSON.stringify({ board: bk, listId: lst.id }) })
              .then((r) => r.json()).then((d) => { if (d && d.archived) window.location.reload(); }).catch(() => {});
          }, 1500); // let the blob save land first
        }
      }
    }
  };

  const addComment = (bk, cardId, text) => {
    const card = boards[bk].cards.find((x) => x.id === cardId);
    const entry = { id: uid(), by: me || "Someone", text, at: new Date().toISOString() };
    patchBoard(bk, { cards: boards[bk].cards.map((x) => (x.id === cardId ? { ...x, comments: [...(x.comments || []), entry] } : x)) });
    // @mentions: notify anyone named after an @
    const mentioned = memberPool.filter((m) => new RegExp("@" + m.split(" ")[0], "i").test(text));
    notify(card, (me || "Someone") + " commented: " + text.slice(0, 140), mentioned);
  };

  const renameList = (l) => {
    const name = prompt("Rename list", l.name);
    if (!name || !name.trim()) return;
    patchBoard(open, { lists: board.lists.map((x) => (x.id === l.id ? { ...x, name: name.trim() } : x)) });
  };
  const deleteList = (l) => {
    const n = board.cards.filter((x) => x.listId === l.id).length;
    if (!confirm(n ? `Delete the list "${l.name}" and its ${n} card${n === 1 ? "" : "s"}?` : `Delete the empty list "${l.name}"?`)) return;
    patchBoard(open, { lists: board.lists.filter((x) => x.id !== l.id), cards: [...board.cards.filter((x) => x.listId !== l.id), ...board.cards.filter((x) => x.listId === l.id).map((x) => ({ id: x.id, _deleted: true }))] });
  };

  const ghost = { background: "transparent", border: `1px solid ${c.line}`, borderRadius: 1, color: c.sub, fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", padding: "7px 12px", cursor: "pointer" };

  return (
    <div>
      <style>{"@keyframes lhpulse{0%,100%{opacity:.35}50%{opacity:1}}@keyframes lhslide{0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}"}</style>
      {/* Click-anywhere backdrop: closes any open header/tile popup. z-index must
          stay BELOW the board header's own stacking context (position:relative;
          zIndex:30 on line ~690) — otherwise it paints over the popups trapped
          inside that context and eats their clicks (e.g. the bg "Upload" button).
          At z:12 it covers the board body (z:0) to catch outside clicks, while the
          header + its popups (z:30+) stay above it and remain clickable. */}
      {(accessMenu || membersMenu || bgMenu || profileMember) && (
        <div onClick={() => { setAccessMenu(null); setMembersMenu(false); setBgMenu(false); setProfileMember(null); setProfileActivity(false); }}
          style={{ position: "fixed", inset: 0, zIndex: 12 }} />
      )}
      {/* undo / redo — identity comes from the login now, no picker needed */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12, flexWrap: "wrap" }}>
        <button onClick={undo} disabled={!past.length} style={{ ...ghost, color: past.length ? c.sub : c.line, cursor: past.length ? "pointer" : "default" }}>Undo</button>
        <button onClick={redo} disabled={!future.length} style={{ ...ghost, color: future.length ? c.sub : c.line, cursor: future.length ? "pointer" : "default" }}>Redo</button>
        <span style={{ fontFamily: sans, fontSize: 10, color: c.sub, opacity: 0.7 }}>{past.length ? `${past.length} change${past.length === 1 ? "" : "s"} this session` : "no changes yet"}</span>
      </div>

      {/* home: every workspace and its boards on one page — Trello's "Boards" home */}
      {!board ? (
        <div>
          {/* the Content Brain — Business Brain's node map for the three accounts */}
          <ContentBrain boards={boards} gridPlanner={gridPlanner} />

          {/* recently viewed — Trello's home strip, personal to each member */}
          {recents.filter((k) => boards[k] && boards[k].lists && canSee(boards[k])).length > 0 && (
            <div style={{ marginBottom: 26 }}>
              <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 8 }}>Recently viewed</div>
              <div style={{ display: "flex", gap: 10, overflowX: "auto", paddingBottom: 4 }}>
                {recents.filter((k) => boards[k] && boards[k].lists && canSee(boards[k])).slice(0, 6).map((k) => (
                  <div key={k} onClick={() => openBoard(k)} style={{ flex: "0 0 172px", borderRadius: 8, overflow: "hidden", border: `1px solid ${c.line}`, background: c.bg, cursor: "pointer" }}>
                    <div style={{ height: 62, ...tileBg(boards[k]) }} />
                    <div style={{ padding: "8px 12px", fontFamily: sans, fontSize: 12, color: c.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{boards[k].name}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
          {WORKSPACES.filter((w) => viewer.owner || [...w.boards, ...Object.keys(boards).filter((k) => !k.startsWith("_") && boards[k] && boards[k].ws === w.id)].some((key) => boards[key] && boards[key].lists && canSee(boards[key]))).map((w) => (
            <div key={w.id} style={{ marginBottom: 30 }}>
              <div style={{ marginBottom: 10 }}>
                <span style={{ fontFamily: sans, fontSize: 12.5, letterSpacing: 2, textTransform: "uppercase", color: c.ink, fontWeight: 500 }}>{w.label}</span>
                <span style={{ fontFamily: sans, fontSize: 10.5, color: c.sub, marginLeft: 10 }}>{w.tagline}</span>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(220px, 1fr))", gap: 12 }}>
          {[...w.boards, ...Object.keys(boards).filter((k) => !k.startsWith("_") && boards[k] && boards[k].ws === w.id && !w.boards.includes(k))].filter((key) => canSee(boards[key])).map((key) => {
            const b = boards[key];
            if (!b || !b.lists) return null;
            const done = b.cards.filter((x) => x.done).length;
            return (
              <div key={key} onClick={() => openBoard(key)}
                style={{ position: "relative", textAlign: "left", background: c.bg, border: `1px solid ${c.line}`, borderRadius: 8, cursor: "pointer", boxShadow: "0 1px 3px rgba(26,26,26,0.05)", zIndex: accessMenu === key ? 90 : "auto" }}>
                <div style={{ height: 190, position: "relative", borderRadius: "7px 7px 0 0", overflow: "hidden", ...tileBg(b) }}>
                  {viewer.owner && <div style={{ position: "absolute", top: 8, right: 8, display: "flex", gap: 4 }}>
                    <button title="Rename board" onClick={(e) => { e.stopPropagation(); const name = prompt("Rename board", b.name); if (name && name.trim()) commit({ ...boards, [key]: { ...b, name: name.trim() } }); }}
                      style={{ background: "rgba(255,255,255,0.85)", border: "none", borderRadius: 5, cursor: "pointer", color: c.sub, fontSize: 11, padding: "3px 7px" }}>✎</button>
                    <button title="Delete board" onClick={(e) => { e.stopPropagation(); if (!confirm(`Delete the board "${b.name}"${b.cards.length ? " and its " + b.cards.length + " cards" : ""}?`)) return; const next = { ...boards }; delete next[key]; commit(next); }}
                      style={{ background: "rgba(255,255,255,0.85)", border: "none", borderRadius: 5, cursor: "pointer", color: c.sub, fontSize: 12, padding: "3px 7px" }}>×</button>
                  </div>}
                </div>
                <div style={{ padding: "10px 14px 12px" }}>
                <div style={{ fontFamily: sans, fontSize: 14.5, color: c.ink }}>{b.name}</div>
                <div style={{ fontFamily: sans, fontSize: 10, letterSpacing: 1.2, textTransform: "uppercase", color: c.sub, marginTop: 5 }}>
                  {b.lists.length} lists · {b.cards.length} cards{done ? " · " + done + " done" : ""}
                </div>
                {viewer.owner && (
                  <div style={{ position: "relative", marginTop: 8 }}>
                    <button title="Who can open this board" onClick={(e) => { e.stopPropagation(); setAccessMenu(accessMenu === key ? null : key); }}
                      style={{ background: "transparent", border: `1px solid ${c.line}`, borderRadius: 6, padding: "3px 9px", fontFamily: sans, fontSize: 9, letterSpacing: 1.2, textTransform: "uppercase", color: b.access && b.access.length ? c.taupe : c.sub, cursor: "pointer" }}>
                      {b.access && b.access.length ? b.access.length + " member" + (b.access.length > 1 ? "s" : "") : "Everyone"}
                    </button>
                    {accessMenu === key && (
                      <div onClick={(e) => e.stopPropagation()} style={{ position: "absolute", top: "calc(100% + 4px)", left: 0, zIndex: 80, background: "#FFFFFF", border: `1px solid ${c.line}`, borderRadius: 8, boxShadow: "0 10px 30px rgba(26,26,26,0.14)", padding: 12, width: 220 }}>
                        <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 6 }}>Who can open this board</div>
                        <button onClick={() => { commit({ ...boards, [key]: { ...b, access: null } }); }}
                          style={{ display: "block", width: "100%", textAlign: "left", background: !b.access || !b.access.length ? c.card : "transparent", border: `1px solid ${c.line}`, borderRadius: 6, padding: "6px 9px", fontFamily: sans, fontSize: 11.5, color: c.ink, cursor: "pointer", marginBottom: 6 }}>
                          {!b.access || !b.access.length ? "✓ " : ""}Everyone with the Content tab
                        </button>
                        {team.map((t) => (
                          <label key={t.id || t.name} style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 2px", cursor: "pointer" }}>
                            <input type="checkbox" checked={!!(b.access || []).includes(t.name)} onChange={() => toggleAccess(key, t.name)} />
                            <span style={{ fontFamily: sans, fontSize: 12, color: c.ink }}>{t.name}</span>
                          </label>
                        ))}
                        {!team.length && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: c.sub }}>Add people on the Team roster first.</div>}
                        <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10, color: c.sub, marginTop: 6 }}>Checking names hides this board from everyone else. You always see everything.</div>
                      </div>
                    )}
                  </div>
                )}
                </div>
              </div>
            );
          })}
          {viewer.owner && (<button onClick={() => { const name = prompt("New board name"); if (!name || !name.trim()) return; const key = "b" + uid(); commit({ ...boards, [key]: { name: name.trim(), ws: w.id, lists: [{ id: uid(), name: "To do" }], cards: [] } }); }}
            style={{ background: "transparent", border: `1px dashed ${c.line}`, borderRadius: 1, minHeight: 92, cursor: "pointer", fontFamily: sans, fontSize: 10, letterSpacing: 2, textTransform: "uppercase", color: c.sub }}>
            + Board
          </button>)}
              </div>
            </div>
          ))}
        </div>
      ) : (
        <>
        {/* BOARD BAR — the way back, always on screen.
            A board is taller than the window, so a header that scrolls away
            leaves you stranded: the only fixed thing left up top was the main
            tab row, which has no "all boards" in it (her ask Nov 21 2026 —
            "think like a website with main nav bar"). This pins under the main
            nav instead, and carries a switcher so you can cross to another
            board without going home first.
            It MUST stay a sibling of the board box, never a child: that box is
            overflow-x hidden, which makes it a scroll container, and sticky
            inside it would pin to the box and silently never reach the
            viewport. Verified pinned at top: 42 against the live app. */}
        <div style={{ position: "sticky", top: 42, zIndex: 35, margin: "0 -24px", padding: "8px 24px", display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", rowGap: 6, background: "rgba(250,249,247,0.96)", backdropFilter: "blur(8px)", WebkitBackdropFilter: "blur(8px)", borderBottom: `1px solid ${c.line}`, borderTop: `1px solid ${c.line}` }}>
          <button onClick={() => setOpen(null)} title="Back to every board"
            style={{ background: "none", border: "none", cursor: "pointer", fontFamily: sans, fontSize: 10, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, padding: 0, flexShrink: 0 }}>← All boards</button>
          <span style={{ width: 1, height: 15, background: c.line, flexShrink: 0 }} />
          <div style={{ fontFamily: sans, fontSize: 15, fontWeight: 300, color: c.ink, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>{board.name}</div>
          <div style={{ fontFamily: sans, fontSize: 10, color: c.sub, flexShrink: 0 }}>{boardSpan}</div>
          <select value={open} onChange={(e) => openBoard(e.target.value)} title="Jump to another board"
            style={{ marginLeft: "auto", flexShrink: 0, maxWidth: 210, background: "#FFFFFF", border: `1px solid ${c.line}`, borderRadius: 1, fontFamily: sans, fontSize: 9.5, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, padding: "5px 8px", cursor: "pointer" }}>
            {Object.keys(boards).filter((k) => !k.startsWith("_") && boards[k] && boards[k].lists && canSee(boards[k])).map((k) => <option key={k} value={k} style={{ color: "#1A1A1A", textTransform: "none" }}>{boards[k].name}</option>)}
          </select>
        </div>
        <div style={{ padding: 12, margin: "0 -24px", minHeight: "calc(100vh - 235px)", boxSizing: "border-box", overflowX: "hidden", ...boardBgStyle(bgNow) }}>
          <div style={{ position: "relative", zIndex: 30, display: "flex", alignItems: "center", gap: 12, marginBottom: 12, flexWrap: "wrap", background: bgNow ? "rgba(255,255,255,0.85)" : "transparent", backdropFilter: bgNow ? "blur(6px)" : "none", WebkitBackdropFilter: bgNow ? "blur(6px)" : "none", borderRadius: 8, padding: bgNow ? "8px 12px" : "0 0 2px" }}>
            <div style={{ marginLeft: "auto", display: "flex", gap: 6, alignItems: "center", position: "relative", flexWrap: "wrap", justifyContent: "flex-end", rowGap: 6, minWidth: 0 }}>
              {(() => {
                const members = board.access && board.access.length ? team.filter((t) => board.access.includes(t.name)) : team;
                const shown = members.slice(0, 5);
                return (
                  <button onClick={() => setMembersMenu(!membersMenu)} title="Who can open this board"
                    style={{ display: "flex", alignItems: "center", background: "none", border: "none", cursor: "pointer", padding: 0, marginRight: 4 }}>
                    {shown.map((t, i) => <span key={t.id || t.name} style={{ marginLeft: i ? -8 : 0, display: "inline-flex" }}><Avatar member={t} /></span>)}
                    {members.length > shown.length && <span style={{ marginLeft: -8, width: 26, height: 26, borderRadius: "50%", border: "2px solid #FFFFFF", background: c.card, color: c.sub, fontFamily: sans, fontSize: 9, display: "inline-flex", alignItems: "center", justifyContent: "center", boxSizing: "border-box" }}>+{members.length - shown.length}</span>}
                    {!members.length && <span style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, border: `1px solid ${c.line}`, borderRadius: 6, padding: "4px 9px" }}>Members</span>}
                  </button>
                );
              })()}
              {membersMenu && profileMember && (() => {
                // Trello's member profile card: banner, big avatar, @handle, actions.
                const t = teamByName[profileMember] || { name: profileMember };
                const handle = "@" + ((t.email && !/^(info|ops|hello|contact)@/.test(t.email)) ? t.email.split("@")[0] : (t.name || "").toLowerCase().replace(/[^a-z0-9]+/g, ""));
                const canEditPhoto = viewer.owner || t.name === viewer.name;
                const myCards = board.cards.filter((cd) => (cd.members || []).includes(t.name));
                const activity = board.cards.flatMap((cd) => (cd.comments || []).filter((x) => x.by === t.name).map((x) => ({ ...x, cardName: cd.name }))).sort((a, b) => String(b.at || "").localeCompare(String(a.at || ""))).slice(0, 5);
                const row = { display: "block", width: "100%", textAlign: "left", background: "none", border: "none", padding: "12px 16px", fontFamily: sans, fontSize: 13.5, color: "#F2F0EC", cursor: "pointer" };
                return (
                  <div onClick={(e) => e.stopPropagation()} style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, zIndex: 70, width: 300, borderRadius: 2, overflow: "hidden", boxShadow: "0 14px 40px rgba(26,26,26,0.3)" }}>
                    <div style={{ position: "relative", height: 78, background: "linear-gradient(120deg, #CDBBA7, #8F8676)" }}>
                      <button onClick={() => { setProfileMember(null); setProfileActivity(false); }}
                        style={{ position: "absolute", top: 8, right: 8, width: 28, height: 28, background: "rgba(0,0,0,0.15)", border: "1.5px solid rgba(255,255,255,0.8)", borderRadius: 6, color: "#FFFFFF", cursor: "pointer", fontSize: 14, lineHeight: 1 }}>×</button>
                      <div style={{ position: "absolute", left: 16, top: 26, display: "flex", gap: 14, alignItems: "center" }}>
                        <Avatar member={t} size={68} ring="#FFFFFF" />
                        <div>
                          <div style={{ fontFamily: sans, fontSize: 16, fontWeight: 600, color: "#FFFFFF", textShadow: "0 1px 3px rgba(0,0,0,0.15)" }}>{t.name}</div>
                          <div style={{ fontFamily: sans, fontSize: 11.5, color: "rgba(255,255,255,0.9)" }}>{handle}</div>
                        </div>
                      </div>
                    </div>
                    <div style={{ background: "#2B2A28", padding: "26px 0 8px" }}>
                      {canEditPhoto ? (
                        <label style={{ ...row, boxSizing: "border-box" }}>
                          Edit profile info
                          <span style={{ display: "block", fontFamily: sans, fontSize: 10.5, color: "rgba(242,240,236,0.55)", marginTop: 2 }}>{t.avatar ? "Change their photo" : "Upload their photo"} · {t.email || "no email on roster"}</span>
                          <input type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { const f = e.target.files && e.target.files[0]; if (f) fileToCover(f, (u) => setAvatar(t.name, u), 200, 0.8); }} />
                        </label>
                      ) : (
                        <div style={{ ...row, cursor: "default" }}>{t.email || "no email on roster"}</div>
                      )}
                      <div style={{ height: 1, background: "rgba(255,255,255,0.12)", margin: "2px 16px" }} />
                      <button onClick={() => setProfileActivity(!profileActivity)} style={row}>View member's board activity</button>
                      {profileActivity && (
                        <div style={{ padding: "0 16px 10px" }}>
                          <div style={{ fontFamily: sans, fontSize: 10, letterSpacing: 1.5, textTransform: "uppercase", color: "rgba(242,240,236,0.5)", margin: "4px 0 6px" }}>On {myCards.length} card{myCards.length === 1 ? "" : "s"} here</div>
                          {myCards.slice(0, 4).map((cd) => <div key={cd.id} style={{ fontFamily: sans, fontSize: 11.5, color: "#F2F0EC", padding: "2px 0", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>· {cd.name}</div>)}
                          {activity.length > 0 && <div style={{ fontFamily: sans, fontSize: 10, letterSpacing: 1.5, textTransform: "uppercase", color: "rgba(242,240,236,0.5)", margin: "8px 0 6px" }}>Recent activity</div>}
                          {activity.map((a, i) => (
                            <div key={i} style={{ fontFamily: sans, fontSize: 11, color: "rgba(242,240,236,0.8)", padding: "2px 0" }}>
                              {a.sys ? a.text : '"' + String(a.text).slice(0, 50) + '"'} <span style={{ color: "rgba(242,240,236,0.45)" }}>— {a.cardName ? String(a.cardName).slice(0, 26) : ""}{a.at ? " · " + new Date(a.at).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : ""}</span>
                            </div>
                          ))}
                          {!myCards.length && !activity.length && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: "rgba(242,240,236,0.6)" }}>Nothing on this board yet.</div>}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })()}
              {membersMenu && !profileMember && (
                <div onClick={(e) => e.stopPropagation()} style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, zIndex: 70, background: "#FFFFFF", border: `1px solid ${c.line}`, borderRadius: 8, boxShadow: "0 10px 30px rgba(26,26,26,0.14)", padding: 14, width: 270 }}>
                  <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 8 }}>Board members</div>
                  {viewer.owner && (
                    <button onClick={() => patchBoard(open, { access: null })}
                      style={{ display: "block", width: "100%", textAlign: "left", background: !board.access || !board.access.length ? c.card : "transparent", border: `1px solid ${c.line}`, borderRadius: 6, padding: "6px 9px", fontFamily: sans, fontSize: 11.5, color: c.ink, cursor: "pointer", marginBottom: 8 }}>
                      {!board.access || !board.access.length ? "✓ " : ""}Everyone with the Content tab
                    </button>
                  )}
                  {team.map((t) => {
                    const inBoard = !board.access || !board.access.length || board.access.includes(t.name);
                    const canEditPhoto = viewer.owner || t.name === viewer.name;
                    return (
                      <div key={t.id || t.name} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 0", opacity: inBoard ? 1 : 0.45 }}>
                        <button onClick={() => { setProfileMember(t.name); setProfileActivity(false); }} title="View profile"
                          style={{ display: "flex", alignItems: "center", gap: 10, flex: 1, minWidth: 0, background: "none", border: "none", padding: 0, cursor: "pointer", textAlign: "left" }}>
                          <Avatar member={t} size={40} ring={c.line} />
                          <span style={{ flex: 1, minWidth: 0 }}>
                            <span style={{ display: "block", fontFamily: sans, fontSize: 13, fontWeight: 500, color: c.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.name}</span>
                            <span style={{ display: "block", fontFamily: sans, fontSize: 10.5, color: c.sub, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.email || (t.role || "team member")}</span>
                          </span>
                        </button>
                        {canEditPhoto && (
                          <label title="Upload their profile photo" style={{ border: `1px solid ${c.line}`, borderRadius: 6, padding: "3px 8px", fontFamily: sans, fontSize: 8.5, letterSpacing: 1, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
                            {t.avatar ? "Photo ✓" : "+ Photo"}
                            <input type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { const f = e.target.files && e.target.files[0]; if (f) fileToCover(f, (u) => setAvatar(t.name, u), 200, 0.8); }} />
                          </label>
                        )}
                        {viewer.owner && (
                          <button title="Remove from the team list (their name comes off every card too)"
                            onClick={() => {
                              if (!window.confirm("Remove " + t.name + " from the team list? Their name comes off every card too.")) return;
                              const bs = {};
                              Object.entries(boards).forEach(([bk2, b2]) => {
                                bs[bk2] = b2 && b2.cards ? { ...b2, cards: b2.cards.map((cd2) => ((cd2.members || []).includes(t.name) ? { ...cd2, members: cd2.members.filter((m2) => m2 !== t.name) } : cd2)) } : b2;
                              });
                              commit(bs);
                              if (onSaveTeam) onSaveTeam(team.filter((x2) => x2.name !== t.name));
                            }}
                            style={{ border: `1px solid ${c.line}`, background: "transparent", borderRadius: 6, padding: "3px 8px", fontFamily: sans, fontSize: 8.5, letterSpacing: 1, textTransform: "uppercase", color: c.red, cursor: "pointer" }}>Remove</button>
                        )}
                        {viewer.owner && <input type="checkbox" title="Can open this board" checked={inBoard}
                          onChange={() => {
                            const startFrom = board.access && board.access.length ? board.access : team.map((x) => x.name);
                            const next = inBoard ? startFrom.filter((n) => n !== t.name) : [...startFrom, t.name];
                            patchBoard(open, { access: next.length >= team.length ? null : next });
                          }} />}
                      </div>
                    );
                  })}
                  {!team.length && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: c.sub }}>Add people on the Team roster first.</div>}
                  {viewer.owner && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10, color: c.sub, marginTop: 8 }}>Untick someone and the board disappears for them. Photos show wherever members appear.</div>}
                </div>
              )}
              {/* the 15-min automations already link assets + flow covers on the brand boards (her ask, Oct 5 2026) */}
              {!["the-fold", "lavalle-sisters"].includes(open) && <button onClick={() => runLinkAssets(open)} disabled={!!linking} style={{ ...ghost, opacity: linking ? 0.5 : 1 }} title="Match every Post N card to its numbered reel/carousel in Drive">{linking || "Link assets"}</button>}
              {viewer.owner && !["the-fold", "lavalle-sisters"].includes(open) && <button onClick={() => runSyncCovers(open)} disabled={!!linking} style={{ ...ghost, opacity: linking ? 0.5 : 1 }} title="Pull numbered covers from this brand's Cover Photos ▸ Month folder onto each Post N card">{linking || "⟳ Sync covers"}</button>}
              {open === ANALYTICS_BOARD_KEY && <button onClick={() => setSlideshow(true)} style={{ ...ghost, background: c.ink, color: "#FFFFFF", borderColor: c.ink }} title="Watch this board's videos three across, with the takeaway under each">▶ Slideshow</button>}
              {open !== "the-fold" && open !== ANALYTICS_BOARD_KEY && <button onClick={() => setLookbook(true)} style={ghost} title="Swipe through this board's looks by launch month">◫ Lookbook</button>}
              {/* Read the board out loud, and take a spoken command. Hidden
                  entirely on a browser with no speech support rather than
                  shipped as a control that does nothing. */}
              {ttsSupported() && (() => {
                const spoken = (list) => (board.cards || []).filter((cd) => cd.listId === list.id && !cd._deleted && !/^—[\s\S]*—$/.test((cd.name || "").trim()));
                const sumList = (board.lists || []).find((l) => /^summary$/i.test((l.name || "").trim())) || (board.lists || [])[0];
                const sumCards = sumList ? spoken(sumList) : [];
                const hasSummary = /^summary$/i.test(((sumList || {}).name || "").trim()) && sumCards.length > 0;
                const readList = (l) => { const cs = spoken(l); if (cs.length) voice.speak([l.name + "."].concat(cs.map(cardSpeech)), l.name); };
                const readBoard = () => voice.speak((board.lists || []).reduce((acc, l) => { const cs = spoken(l); return cs.length ? acc.concat([l.name + "."], cs.map(cardSpeech)) : acc; }, []), board.name);
                const onCommand = (t) => {
                  setHeard(t);
                  if (isStopCommand(t)) { voice.stop(); return; }
                  if (isNextCommand(t)) { voice.next(); return; }
                  const l = matchList(t, board.lists || []);
                  if (l) { readList(l); return; }
                  if (/\b(everything|whole|all|board)\b/.test(t)) { readBoard(); return; }
                  if (hasSummary) voice.speak(sumCards.map(cardSpeech), sumList.name);
                };
                return (
                  <>
                    {/* Nothing speaks until this is pressed, and ▶/⏸ picks up
                        where it left off rather than starting over. */}
                    <button onClick={() => (voice.speaking ? voice.pause() : voice.paused ? voice.play() : hasSummary ? voice.speak(sumCards.map(cardSpeech), sumList.name) : readBoard())}
                      style={{ ...ghost, display: "inline-flex", alignItems: "center", gap: 7, color: voice.speaking || voice.paused ? c.ink : c.sub }}
                      title={voice.speaking ? "Pause" : voice.paused ? "Carry on from where it stopped" : hasSummary ? "Read the Summary card aloud" : "Read this board aloud, column by column"}>
                      {voice.speaking ? <>❚❚ Pause</> : voice.paused ? <>▶ Play</> : <><SpeakerIcon /> {hasSummary ? "Read me the summary" : "Read this board"}</>}
                    </button>
                    {(voice.speaking || voice.paused) && (
                      <>
                        <button onClick={voice.next} style={ghost} title="Skip to the next sentence">Next ▸</button>
                        <button onClick={voice.stop} style={{ ...ghost, color: c.red, borderColor: "#E2CFCB" }} title="Stop and go back to the start">■ Stop</button>
                      </>
                    )}
                    {srSupported() && (
                      <button onClick={() => (voice.listening ? voice.stopListening() : voice.listen(onCommand))}
                        style={{ ...ghost, display: "inline-flex", alignItems: "center", gap: 7, borderColor: voice.listening ? c.taupe : c.line, color: voice.listening ? c.ink : c.sub }}
                        title={'Say "read summary", "the standard", "how do we compare", "the backlog", "next" or "stop"'}>
                        <MicIcon color={voice.listening ? c.ink : c.taupe} /> {voice.listening ? "Listening…" : "Ask"}
                      </button>
                    )}
                    <button onClick={() => setVoiceMenu(!voiceMenu)} style={ghost} title="Choose the voice and the speed">Voice ▾</button>
                    {voiceMenu && (
                      <div onClick={(e) => e.stopPropagation()} style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, zIndex: 65, background: "#FFFFFF", border: `1px solid ${c.line}`, borderRadius: 8, boxShadow: "0 10px 30px rgba(26,26,26,0.14)", padding: 14, width: 260, textAlign: "left" }}>
                        <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 8 }}>Reading voice</div>
                        <select value={voice.voiceURI} onChange={(e) => voice.chooseVoice(e.target.value)}
                          style={{ width: "100%", border: `1px solid ${c.line}`, borderRadius: 6, padding: "7px 8px", fontFamily: sans, fontSize: 11.5, color: c.ink, background: "#FFFFFF", marginBottom: 12 }}>
                          <option value="">This device's default</option>
                          {voice.voices.filter((v) => /^en/i.test(v.lang)).map((v) => <option key={v.voiceURI} value={v.voiceURI}>{v.name}</option>)}
                          {voice.voices.some((v) => !/^en/i.test(v.lang)) && <optgroup label="Other languages">
                            {voice.voices.filter((v) => !/^en/i.test(v.lang)).map((v) => <option key={v.voiceURI} value={v.voiceURI}>{v.name} · {v.lang}</option>)}
                          </optgroup>}
                        </select>
                        {!voice.voices.length && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: -6, marginBottom: 12 }}>Still loading this device's voices.</div>}
                        <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 6 }}>Speed · {voice.rate.toFixed(2)}×</div>
                        <input type="range" min="0.6" max="1.6" step="0.05" value={voice.rate} onChange={(e) => voice.chooseRate(e.target.value)} style={{ width: "100%", marginBottom: 12, accentColor: c.taupe }} />
                        <button onClick={() => voice.speak("This is how the board will sound.", "Test")}
                          style={{ width: "100%", background: "transparent", border: `1px solid ${c.line}`, borderRadius: 6, padding: "7px 0", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.ink, cursor: "pointer" }}>Hear it</button>
                        {srSupported() && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: 10, lineHeight: 1.5 }}>Ask for: read summary · the standard · how do we compare · the backlog · on camera · next · stop</div>}
                      </div>
                    )}
                  </>
                );
              })()}
              <button onClick={() => setBgMenu(!bgMenu)} style={ghost} title="Change the board background">▦ Background</button>
              <button onClick={() => {
                const existing = board.lists.find((l) => /^planned\s*1\s*[-–]\s*21$/i.test((l.name || "").trim()));
                const already = existing ? board.cards.filter((cd) => cd.listId === existing.id).length : 0;
                if (already && !window.confirm(`"Planned 1-21" already has ${already} card${already === 1 ? "" : "s"}. Add another 21 below them?`)) return;
                const listId = existing ? existing.id : uid();
                const lists = existing ? board.lists : [...board.lists, { id: listId, name: "Planned 1-21" }];
                // The beauty/fashion + face-to-camera cadence is the Lavalle
                // Sisters recipe. Other boards get a plain numbered cycle rather
                // than inheriting a rhythm that was never meant for them.
                const sisters = open === "lavalle-sisters";
                const made = sisters
                  ? buildPlannedCycle().map((p) => ({
                      id: uid(), listId, name: p.title,
                      // Courtney's Mon/Wed/Fri days carry her chip so the weave
                      // is readable at a glance and the strategy PDF can tell
                      // her posts from ours (it scores only ours).
                      labels: p.courtney ? ["Courtney", p.niche] : [p.niche],
                      members: p.member ? [p.member] : [],
                      desc: "", done: false, comments: [],
                    }))
                  : Array.from({ length: 21 }, (_, i) => ({
                      id: uid(), listId, name: `Post ${i + 1}`,
                      labels: [], members: [], desc: "", done: false, comments: [],
                    }));
                patchBoard(open, { lists, cards: [...board.cards, ...made] });
              }} style={{ ...ghost, display: ["the-fold", "lavalle-sisters"].includes(open) ? "none" : undefined }} title="Create the next 21 planned posts — niche paired by day, formats balanced">✦ Plan next 21</button>
              <button onClick={() => { const name = prompt("New list name"); if (name && name.trim()) patchBoard(open, { lists: [...board.lists, { id: uid(), name: name.trim() }] }); }}
                style={ghost}>+ List</button>
              {bgMenu && (
                <div style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, zIndex: 60, background: "#FFFFFF", border: `1px solid ${c.line}`, borderRadius: 8, boxShadow: "0 10px 30px rgba(26,26,26,0.14)", padding: 12, width: 230 }}>
                  <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 8 }}>Board background</div>
                  <label style={{ display: "block", textAlign: "center", border: `1px solid ${c.line}`, borderRadius: 6, padding: "8px 0", fontFamily: sans, fontSize: 9.5, letterSpacing: 2, textTransform: "uppercase", color: c.ink, cursor: "pointer", marginBottom: 8 }}>
                    ⇪ Upload photo
                    <input type="file" accept="image/*" style={{ display: "none" }}
                      onChange={(e) => { const f = e.target.files && e.target.files[0]; if (f) fileToCover(f, (dataUrl) => { patchBoard(open, { bg: dataUrl }); setBgMenu(false); }, 1600, 0.7); }} />
                  </label>
                  <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
                    {BG_PRESETS.map((p) => (
                      <button key={p.id} title={p.id} onClick={() => { patchBoard(open, { bg: p.css }); setBgMenu(false); }}
                        style={{ flex: 1, height: 34, borderRadius: 6, border: board.bg === p.css ? `2px solid ${c.ink}` : `1px solid ${c.line}`, background: p.css, cursor: "pointer" }} />
                    ))}
                  </div>
                  {board.bg && <button onClick={() => { patchBoard(open, { bg: null }); setBgMenu(false); }}
                    style={{ width: "100%", background: "transparent", border: `1px solid ${c.line}`, borderRadius: 6, padding: "7px 0", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.red, cursor: "pointer" }}>Remove background</button>}
                </div>
              )}
            </div>
          </div>
          {(voice.speaking || voice.paused || heard) && (
            <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "0 14px 10px", padding: "7px 12px", background: "rgba(255,255,255,0.94)", border: `1px solid ${c.line}`, borderRadius: 8, position: "relative", zIndex: 26, maxWidth: 560 }}>
              {voice.speaking && <span style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", background: c.taupe, animation: "lhpulse 1.1s ease-in-out infinite", flexShrink: 0 }} />}
              <span style={{ flex: 1, minWidth: 0, fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: c.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {voice.speaking ? "Reading " + (voice.nowReading || "this board") : voice.paused ? "Paused · " + (voice.nowReading || "this board") : "Heard “" + heard + "”"}
              </span>
              {voice.speaking || voice.paused
                ? <>
                    <button onClick={() => (voice.speaking ? voice.pause() : voice.play())} style={{ ...ghost, padding: "4px 10px", flexShrink: 0 }}>{voice.speaking ? "❚❚ Pause" : "▶ Play"}</button>
                    <button onClick={voice.stop} style={{ ...ghost, padding: "4px 10px", color: c.red, borderColor: "#E2CFCB", flexShrink: 0 }}>■ Stop</button>
                  </>
                : <button onClick={() => setHeard("")} style={{ ...ghost, padding: "4px 10px", flexShrink: 0 }}>Clear</button>}
            </div>
          )}
          {folderMode && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, margin: "0 14px 10px", position: "relative", zIndex: 25 }}>
              {opsFocus ? (
                <button onClick={() => setOpsFocus(null)}
                  style={{ border: "1px solid #E0E0DD", background: "rgba(255,255,255,0.94)", borderRadius: 1, padding: "7px 14px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.ink, cursor: "pointer" }}>← All sections</button>
              ) : (
                <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: "#FFFFFF", textShadow: "0 1px 8px rgba(26,26,26,0.5)" }}>Tap a section to open it</div>
              )}
            </div>
          )}
          {folderMode && !opsFocus && (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(320px, 88vw), 1fr))", gap: 16, padding: "0 14px 20px", maxWidth: 1140, position: "relative", zIndex: 20 }}>
              {board.lists.map((l) => {
                const csF = board.cards.filter((x) => x.listId === l.id && (viewer.owner || /kiaredza/i.test(viewer.name || "") || !/^automations\b/i.test(x.name || "")));
                const covF = (csF.find((x) => x.cover) || {}).cover;
                return (
                  <button key={l.id} onClick={() => setOpsFocus(l.id)}
                    style={{ textAlign: "left", background: "rgba(255,255,255,0.97)", border: "1px solid #E0E0DD", borderRadius: 8, padding: 0, overflow: "hidden", cursor: "pointer", boxShadow: "0 1px 3px rgba(26,26,26,0.06)" }}>
                    <div style={{ height: 200, background: "linear-gradient(150deg,#EDE9E2,#DDD5C8)", overflow: "hidden", display: "flex", alignItems: "center", justifyContent: "center" }}>
                      {covF
                        ? <img src={covF} alt="" style={{ width: "100%", height: "100%", objectFit: "cover", display: "block" }} />
                        : <span style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 15, color: "#A39B8B" }}>{l.name}</span>}
                    </div>
                    <div style={{ padding: "14px 16px 15px" }}>
                      <div style={{ fontFamily: sans, fontSize: 15.5, fontWeight: 500, color: c.ink }}>{l.name}</div>
                      <div style={{ fontFamily: sans, fontSize: 10, letterSpacing: 1.5, textTransform: "uppercase", color: "#8F8676", marginTop: 5 }}>{csF.length} card{csF.length === 1 ? "" : "s"}</div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
          {open === "the-fold-ledger" && onSaveFoldLedger && (
            // The label's running cost + ad-spend sheet lives ON this board —
            // her ads partner works from it; columns below hold partner notes.
            <div style={{ background: "rgba(250,249,247,0.96)", border: `1px solid ${c.line}`, borderRadius: 2, padding: "12px 14px", marginBottom: 14 }}>
              <FoldLedger data={foldLedger} onSave={onSaveFoldLedger} viewer={viewer} />
            </div>
          )}
          {open === "pr-refillery-haus" && onSavePrHub && (
            // The PR hub (the Notion migration's folder tables) lives ON this
            // board — her ask: everything PR + UGC centrally in one place.
            <div style={{ background: "rgba(250,249,247,0.96)", border: `1px solid ${c.line}`, borderRadius: 2, padding: "6px 4px", marginBottom: 14 }}>
              <PRHub data={prHub} onSave={onSavePrHub} />
            </div>
          )}
          {open === "rd" && (() => {
            // R&D mirrors the LH Operations Launch Timeline — SAME cards, read
            // live and opened in place, so supplier ETAs and launch dates stay
            // one source of truth while she works R&D at a glance.
            const ops = boards["rh-operations"]; if (!ops || !ops.lists) return null;
            const lt = ops.lists.find((l0) => /^launch timeline$/i.test((l0.name || "").trim())); if (!lt) return null;
            const items = ops.cards.filter((x) => x.listId === lt.id && (x.launchMonth || x.due)).map((x) => { const ym = String(x.launchMonth || x.due).slice(0, 7); const day = x.due && String(x.due).slice(0, 7) === ym ? Number(String(x.due).slice(8, 10)) || null : null; return { card: x, ym, day }; });
            const wd = ops.lists.find((l0) => /^web development/i.test((l0.name || "").trim()));
            const pending = wd ? ops.cards.filter((x) => x.listId === wd.id && (x.labels || []).some((lb) => (((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase()) === "pending")) : [];
            const fl = ops.lists.find((l0) => /^to be filmed/i.test((l0.name || "").trim()));
            const films = fl ? ops.cards.filter((x) => x.listId === fl.id && x.launchMonth).map((x) => ({ card: x, ym: String(x.launchMonth).slice(0, 7) })) : [];
            return (
              <div style={{ background: "rgba(250,249,247,0.96)", border: `1px solid ${c.line}`, borderRadius: 2, padding: "12px 14px 4px", marginBottom: 14 }}>
                <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: "#A39B8B", marginBottom: 8 }}>Launch Timeline · live from LH Operations — open a card to edit the shared plan</div>
                <LaunchCalendar wide items={items} pending={pending} films={films} onOpen={(id) => setEditCard({ boardKey: "rh-operations", cardId: id })} />
              </div>
            );
          })()}
          {/* The Virtual Wardrobe tab runs the app itself, not a card that links
              out to it — her Nov 20 2026 note: "theres nothing embeded when i
              click on that subtab". Same origin, so its closet data and sign-in
              behave exactly as they do full screen. The cards stay underneath. */}
          {/virtual ward/i.test(String(activeMonth || "")) && (
            <div style={{ border: `1px solid ${c.line}`, borderRadius: 2, overflow: "hidden", marginBottom: 14, background: "#FBFAF8" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 12px", borderBottom: `1px solid ${c.line}`, fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: "#A39B8B" }}>
                <span>Virtual Wardrobe · running here in the app</span>
                <a href="/wardrobe/" target="_blank" rel="noopener" style={{ marginLeft: "auto", textTransform: "none", letterSpacing: 0, fontSize: 11, color: c.ink }}>Open full screen ↗</a>
              </div>
              <iframe src="/wardrobe/" title="Virtual Wardrobe" style={{ display: "block", width: "100%", height: "min(1100px, calc(100vh - 200px))", minHeight: 560, border: 0, background: "#FBFAF8" }} />
            </div>
          )}
          <div style={{ display: "flex", gap: 12, overflowX: "auto", alignItems: "flex-start", paddingBottom: 16, scrollSnapType: "x mandatory", scrollPadding: "0 12px", WebkitOverflowScrolling: "touch" }}>
            {(folderMode ? board.lists.filter((l) => l.id === opsFocus) : monthLists).map((l) => {
              // the Automations card is for the owners' eyes only (her rule Oct 5 2026)
              let cards = board.cards.filter((x) => x.listId === l.id && (viewer.owner || /kiaredza/i.test(viewer.name || "") || !/^automations\b/i.test(x.name || "")));
              // Month-agnostic columns (Strategy Outline) hold one card PER MONTH —
              // "Strategy Outline — October 2026" was showing on the November tab
              // (her note Oct 24 2026). A card that names another month hides only
              // once its twin for the active month exists, so a lone card (the Links
              // card, named for the working month) never disappears.
              if (byDateMonths && schedColRx.test((l.name || "").trim())) {
                // Schedule column: every schedule card DATED in the active
                // month, from either cycle, in post order — one continuous log.
                // A card with no month in its name (a loose note) is
                // month-agnostic and stays on every tab.
                const postNo = (nm) => Number((/^post\s*(\d+)/i.exec(nm || "") || [])[1] || 0);
                cards = board.cards
                  .filter((x) => schedListIds.includes(x.listId) && (viewer.owner || /kiaredza/i.test(viewer.name || "") || !/^automations\b/i.test(x.name || "")))
                  .filter((x) => { const mo = monthOfName(x.name); return !mo || mo === activeMonthName; })
                  .sort((a, b) => postNo(a.name) - postNo(b.name)); // a card with no post number (a to-do, a note) sorts to the top
              } else if (activeMonth && !l.month) {
                // Every OTHER column falls through to the twin rule below, the
                // same one month-tagged boards use: a card naming another month
                // steps aside only once its twin for the active month exists.
                // That is what puts each "Grid - <Month> (auto)" card on its own
                // tab while a lone card (the Links card) never disappears.
                const stem = (nm) => { const m = /^(.*?)(january|february|march|april|may|june|july|august|september|october|november|december)\b(.*)$/i.exec(nm || ""); return m ? { pre: m[1].toLowerCase().trim(), mo: m[2].toLowerCase(), post: m[3].toLowerCase().trim() } : null; };
                // A card can name a SPAN, not one month ("Strategy Outline —
                // November-December 2026"). Matching only the first month left
                // both Fold outlines on the November tab, because the twin rule
                // compares the tail too and "-december 2026" never equals
                // "-march 2027" (hers, Nov 12 2026: "both strategy outlines are
                // still showing in november"). Cover every month the span runs
                // through instead, so each outline sits on its own months.
                const MOS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
                const spanOf = (nm) => {
                  const all = String(nm || "").toLowerCase().match(/\b(january|february|march|april|may|june|july|august|september|october|november|december)\b/g);
                  if (!all || !all.length) return null;
                  const a = MOS.indexOf(all[0]), b = MOS.indexOf(all[all.length - 1]);
                  const out = []; for (let i = 0; i < 12; i++) { const k = (a + i) % 12; out.push(MOS[k]); if (k === b) break; }
                  return out;
                };
                const am = String(activeMonthName || activeMonth).toLowerCase();
                // a card naming a tab is scoped to it and skips the month rule
                cards = cards.filter((x) => { const lb = labelOfName(x.name); return !lb || lb === activeMonth; });
                const mine = cards.map((x) => ({ x, st: stem(x.name), sp: spanOf(x.name) }));
                // Months the strip actually has a tab for. A card naming a month
                // with NO tab (last cycle's outline once the tabs moved on) has
                // nowhere to live, and used to fall through onto every tab —
                // hers, Nov 20 2026: "still seeing 2 strategies".
                const tabMonths = new Set(monthStrip.map((m) => String(MONTH_OF_LABEL(m) || m).toLowerCase()));
                cards = mine.filter(({ st, sp }) => {
                  if (!sp) return true;                       // no month named — shows on every tab
                  if (sp.includes(am)) return true;           // this tab is inside the card's span
                  if (!sp.some((m) => tabMonths.has(m))) return false;   // names only months with no tab
                  // names another month: step aside only if a sibling in the
                  // same family actually covers this tab, so a lone card never
                  // vanishes
                  return !mine.some((o) => o.sp && o.sp.includes(am) && o.st && st && o.st.pre === st.pre);
                }).map(({ x }) => x);
              }
              // UGC / PR Schedule column renders as a Sept–Dec 2026 calendar;
              // its month cards + schedule note feed the calendar instead of
              // the normal stack. Anything else (paired film items…) stays a card.
              const isCalL = /^ugc\s*\/\s*pr\s*schedule$/i.test((l.name || "").trim());
              const calMonthsL = isCalL ? cards.filter((x) => /^(september|october|november|december)$/i.test((x.name || "").trim())) : [];
              const calNoteL = isCalL ? cards.find((x) => /ugc\/?\s*pr\s*schedule/i.test((x.name || "").trim())) : null;
              if (isCalL) cards = cards.filter((x) => !calMonthsL.includes(x) && x !== calNoteL);
              // Launch Timeline renders as a month calendar; dated cards move
              // into the panels, undated ones stay as a normal stack below.
              const isLaunchL = /^launch timeline$/i.test((l.name || "").trim());
              const launchItemsL = isLaunchL ? cards.filter((x) => x.launchMonth || x.due).map((x) => { const ym = String(x.launchMonth || x.due).slice(0, 7); const day = x.due && String(x.due).slice(0, 7) === ym ? Number(String(x.due).slice(8, 10)) || null : null; return { card: x, ym, day }; }) : [];
              const webPendL = isLaunchL ? (() => { const wd = board.lists.find((l2) => /^web development/i.test((l2.name || "").trim())); return wd ? board.cards.filter((x) => x.listId === wd.id && (x.labels || []).some((lb) => (((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase()) === "pending")) : []; })() : [];
              // To-be-filmed cards feed the calendar's feature slates. Month comes
              // from the card's launch month, else a month-name label (Sept–Dec
              // reads as 2026, Jan–Aug as 2027 — the planning horizon).
              const filmsL = isLaunchL ? (() => {
                const fl = board.lists.find((l2) => /^to be filmed/i.test((l2.name || "").trim())); if (!fl) return [];
                const MN = { january: 1, february: 2, march: 3, april: 4, may: 5, june: 6, july: 7, august: 8, september: 9, october: 10, november: 11, december: 12 };
                return board.cards.filter((x) => x.listId === fl.id && !/^notes?$/i.test((x.name || "").trim())).map((x) => {
                  let ym = x.launchMonth ? String(x.launchMonth).slice(0, 7) : null;
                  if (!ym) { const lbl = (x.labels || []).map((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase()).find((s) => MN[s]); if (lbl) ym = (MN[lbl] >= 9 ? 2026 : 2027) + "-" + String(MN[lbl]).padStart(2, "0"); }
                  return { card: x, ym };
                });
              })() : [];
              if (isLaunchL) cards = cards.filter((x) => !x.launchMonth && !x.due);
              const isFilmL = /^to be filmed/i.test((l.name || "").trim());
              const filmItemsL = isFilmL ? cards.filter((x) => x.launchMonth).map((x) => ({ card: x, ym: String(x.launchMonth).slice(0, 7) })) : [];
              if (isFilmL) cards = cards.filter((x) => !x.launchMonth);
              const statsHoverOk = folderMode && opsFocus && viewer.owner && /^inventory$/i.test((l.name || "").trim());
              // The Automations card is the owner's plain-English map of what runs
              // on its own — admin reference, not something the team works from.
              if (!viewer.owner) cards = cards.filter((x) => !/^automations\b/i.test(x.name || ""));
              if (touchDrag && previewAt) {
                const dragged = board.cards.find((x) => x.id === touchDrag);
                cards = cards.filter((x) => x.id !== touchDrag);
                if (dragged && previewAt.listId === l.id) {
                  let at = previewAt.anchorId ? cards.findIndex((x) => x.id === previewAt.anchorId) : cards.length;
                  if (at < 0) at = cards.length; else if (previewAt.after) at += 1;
                  cards = [...cards.slice(0, at), dragged, ...cards.slice(at)];
                }
              }
              const isColl = colOpen[l.id] === undefined ? !!l.collapsed : !colOpen[l.id];
              if (isColl) return (
                <div key={l.id} onClick={() => setColOpen((p) => ({ ...p, [l.id]: true }))}
                  title={`${l.name} — ${cards.length} card${cards.length === 1 ? "" : "s"} (click to open)`}
                  style={{ flex: "0 0 46px", scrollSnapAlign: narrowB ? "center" : "start", background: "rgba(250,249,247,0.94)", border: `1px solid ${c.line}`, borderRadius: 2, padding: "12px 0 10px", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
                  <span style={{ fontFamily: sans, fontSize: 11, color: c.sub }}>▸</span>
                  <div style={{ writingMode: "vertical-rl", fontFamily: sans, fontSize: 12, fontWeight: 500, color: c.ink, letterSpacing: 0.5 }}>
                    {l.name} <span style={{ color: c.sub, fontSize: 11 }}>{cards.length}</span>
                  </div>
                </div>
              );
              return (
                <div key={l.id} data-dragcol={l.id}
                  onDragOver={(e) => { if (dragCard) { e.preventDefault(); setDropHint("list:" + l.id); } else if (dragList && dragList !== l.id) { e.preventDefault(); setDropHint("listmove:" + l.id); } }}
                  onDrop={(e) => { if (dragCard) { e.preventDefault(); moveCard(dragCard, l.id, null); } else if (dragList && dragList !== l.id) { e.preventDefault(); moveList(dragList, l.id); } setDragCard(null); setDragList(null); setDropHint(null); }}
                  style={{ ...(folderMode && opsFocus ? { flex: "0 0 100%", maxWidth: "100%", minWidth: 0 } : { flex: narrowB ? "0 0 88vw" : "0 0 276px" }), scrollSnapAlign: narrowB ? "center" : "start", background: "rgba(250,249,247,0.94)", backdropFilter: "blur(4px)", WebkitBackdropFilter: "blur(4px)", border: `1px solid ${c.line}`, borderRadius: 2, padding: "12px 10px 10px", opacity: (dragList === l.id || touchDragList === l.id) ? 0.45 : 1, outline: dropHint === "list:" + l.id ? "2px solid #A39B8B" : "none", outlineOffset: -2, boxShadow: dropHint === "listmove:" + l.id ? "inset 3px 0 0 #A39B8B" : "none" }}>
                  <div
                    draggable
                    onDragStart={(e) => { e.stopPropagation(); setDragList(l.id); e.dataTransfer.effectAllowed = "move"; }}
                    onDragEnd={() => { setDragList(null); setDropHint(null); }}
                    onTouchStart={(e) => {
                      const t0 = e.touches[0];
                      touchStartPos.current = { x: t0.clientX, y: t0.clientY };
                      clearTimeout(touchTimer.current);
                      touchTimer.current = setTimeout(() => {
                        setTouchDragList(l.id); setDragList(l.id); setTouchPos({ x: t0.clientX, y: t0.clientY });
                        if (navigator.vibrate) navigator.vibrate(30);
                      }, 400);
                    }}
                    onTouchMove={(e) => {
                      if (touchDragList) return;
                      const t0 = e.touches[0]; const s = touchStartPos.current;
                      if (s && Math.hypot(t0.clientX - s.x, t0.clientY - s.y) > 8) clearTimeout(touchTimer.current);
                    }}
                    onTouchEnd={() => { if (!touchDragList) clearTimeout(touchTimer.current); }}
                    title="Drag to reorder this list"
                    style={{ display: "flex", alignItems: "center", gap: 6, padding: "0 6px 8px", position: "relative", cursor: "grab", WebkitUserSelect: "none", userSelect: "none", WebkitTouchCallout: "none" }}>
                    {l.collapsed && (
                      <span onClick={(e) => { e.stopPropagation(); setColOpen((p) => ({ ...p, [l.id]: false })); }}
                        title="Collapse this column" style={{ fontFamily: sans, fontSize: 11, color: c.sub, cursor: "pointer" }}>▾</span>
                    )}
                    <div style={{ flex: 1, fontFamily: sans, fontSize: 12.5, fontWeight: 500, color: c.ink }}>
                      {l.name} <span style={{ color: c.sub, fontSize: 11 }}>{cards.length}</span>
                      {(() => {
                        // her rule (Sep 28): a Schedule column says what dates it spans, so the team never guesses
                        if (!/^schedule/i.test((l.name || "").trim())) return null;
                        const MO_L = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
                        const ds = cards.map((cd) => /^Post\s*\d+\s+(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\s+([A-Za-z]+)\s+(\d+)/i.exec(cd.name || "")).filter(Boolean)
                          .map((m) => { const mo = MO_L.indexOf(m[1].toLowerCase()); return mo < 0 ? null : { t: (mo >= 6 ? mo : mo + 12) * 40 + Number(m[2]), lb: m[1].slice(0, 3) + " " + Number(m[2]) }; })
                          .filter(Boolean).sort((a, b) => a.t - b.t);
                        if (!ds.length) return null;
                        return <div style={{ fontFamily: sans, fontSize: 10.5, fontWeight: 400, color: c.sub, marginTop: 1 }}>{ds[0].lb}{ds.length > 1 ? " – " + ds[ds.length - 1].lb : ""}</div>;
                      })()}
                    </div>
                    <button onClick={() => setListMenu(listMenu === l.id ? null : l.id)} title="List actions" style={{ background: "none", border: "none", cursor: "pointer", color: c.sub, fontSize: 14, padding: "0 4px", lineHeight: 1 }}>⋯</button>
                    {listMenu === l.id && (
                      <div style={{ position: "absolute", top: "calc(100% + 2px)", right: 0, zIndex: 60, background: "#FFFFFF", border: `1px solid ${c.line}`, borderRadius: 8, boxShadow: "0 10px 30px rgba(26,26,26,0.18)", padding: 6, width: 190 }}>
                        <button onClick={() => { setListMenu(null); renameList(l); }} style={{ display: "block", width: "100%", textAlign: "left", background: "none", border: "none", borderRadius: 6, padding: "7px 10px", fontFamily: sans, fontSize: 12, color: c.ink, cursor: "pointer" }}>Rename list</button>
                        <div style={{ borderTop: `1px solid ${c.line}`, margin: "4px 6px", paddingTop: 4 }}>
                          <div style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 1.5, textTransform: "uppercase", color: c.taupe, padding: "2px 4px 4px" }}>Move list to board</div>
                          {Object.entries(boards).filter(([k, b2]) => !k.startsWith("_") && b2 && b2.lists && k !== open && canSee(b2)).map(([k, b2]) => (
                            <button key={k} onClick={() => { setListMenu(null); if (confirm('Move "' + l.name + '" and its ' + cards.length + ' cards to "' + b2.name + '"?')) moveListToBoard(l.id, k); }}
                              style={{ display: "block", width: "100%", textAlign: "left", background: "none", border: "none", borderRadius: 6, padding: "6px 10px", fontFamily: sans, fontSize: 11.5, color: c.ink, cursor: "pointer", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>→ {b2.name}</button>
                          ))}
                        </div>
                        <button onClick={() => { setListMenu(null); deleteList(l); }} style={{ display: "block", width: "100%", textAlign: "left", background: "none", border: "none", borderRadius: 6, padding: "7px 10px", fontFamily: sans, fontSize: 12, color: c.red, cursor: "pointer", borderTop: `1px solid ${c.line}` }}>Delete list</button>
                      </div>
                    )}
                  </div>
                  <div style={folderMode && opsFocus ? { display: "flex", flexDirection: "column", gap: 12 } : { display: "flex", flexDirection: "column", gap: 6, maxHeight: "calc(100vh - 285px)", overflowY: "auto" }}>
                    {folderMode && opsFocus && <style>{".lh-strip::-webkit-scrollbar{height:5px}.lh-strip::-webkit-scrollbar-thumb{background:rgba(163,155,139,0.45);border-radius:3px}.lh-strip::-webkit-scrollbar-thumb:hover{background:rgba(163,155,139,0.7)}.lh-strip::-webkit-scrollbar-track{background:transparent}.lh-strip{scrollbar-width:thin;scrollbar-color:rgba(163,155,139,0.45) transparent}"}</style>}
                    {isCalL && <div style={{ gridColumn: "1 / -1" }}><PrCalendar wide={folderMode && !!opsFocus} monthCards={calMonthsL} ugcNote={((calNoteL && calNoteL.desc) || "UGC delivered to creators no later than the 15th").replace(/^[-•\s]*/, "")} onOpen={(id) => setEditCard({ boardKey: open, cardId: id })} /></div>}
                    {isLaunchL && <div style={{ gridColumn: "1 / -1" }}><LaunchCalendar wide={folderMode && !!opsFocus} items={launchItemsL} pending={webPendL} films={filmsL} onOpen={(id) => setEditCard({ boardKey: open, cardId: id })} /></div>}
                    {isFilmL && <div style={{ gridColumn: "1 / -1" }}><FilmCalendar wide={folderMode && !!opsFocus} items={filmItemsL} onOpen={(id) => setEditCard({ boardKey: open, cardId: id })} /></div>}
                    {(() => {
                      const renderCard = (card) => (
                      <div key={card.id} data-dragcard={card.id} data-draglist={l.id}
                        onClick={() => { if (Date.now() - suppressClick.current < 500) return; setEditCard({ boardKey: open, cardId: card.id }); }}
                        draggable={!(folderMode && opsFocus)}
                        onDragStart={(e) => { if (folderMode && opsFocus) { e.preventDefault(); return; } setDragCard(card.id); e.dataTransfer.effectAllowed = "move"; }}
                        onDragEnd={() => { setDragCard(null); setDropHint(null); }}
                        onDragOver={(e) => { if (dragCard && dragCard !== card.id) { e.preventDefault(); e.stopPropagation(); setDropHint(card.id); } }}
                        onDrop={(e) => { if (dragCard && dragCard !== card.id) { e.preventDefault(); e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); moveCard(dragCard, l.id, card.id, e.clientY > r.top + r.height / 2); } setDragCard(null); setDropHint(null); }}
                        onMouseEnter={() => { if (statsHoverOk && !/^(—|⚠|pre-orders|automations)/i.test((card.name || "").trim())) { clearTimeout(window.__lhHovT); window.__lhHovT = setTimeout(() => setStatsFor(card.name), 350); } }}
                        onMouseLeave={() => { clearTimeout(window.__lhHovT); window.__lhHovT = setTimeout(() => setStatsFor(null), 250); }}
                        onTouchStart={(e) => {
                          if (folderMode && opsFocus) { if (statsHoverOk && !/^(—|⚠|pre-orders|automations)/i.test((card.name || "").trim())) { clearTimeout(window.__lhHovT); window.__lhHovT = setTimeout(() => setStatsFor(card.name), 420); } return; }
                          const t = e.touches[0];
                          touchStartPos.current = { x: t.clientX, y: t.clientY };
                          clearTimeout(touchTimer.current);
                          touchTimer.current = setTimeout(() => {
                            setTouchDrag(card.id); setDragCard(card.id); setTouchPos({ x: t.clientX, y: t.clientY });
                            if (navigator.vibrate) navigator.vibrate(30);
                          }, 300);
                        }}
                        onTouchMove={(e) => {
                          if (touchDrag) return;
                          const t = e.touches[0]; const s = touchStartPos.current;
                          if (s && Math.hypot(t.clientX - s.x, t.clientY - s.y) > 8) clearTimeout(touchTimer.current);
                        }}
                        onTouchEnd={() => { if (!touchDrag) clearTimeout(touchTimer.current); }}
                        style={{ ...(folderMode && opsFocus ? (/^(—|⚠|pre-orders|automations)/i.test((card.name || "").trim()) ? { width: "100%" } : { flex: "0 0 300px", minWidth: 300, position: "relative", overflow: "visible" }) : {}), flexShrink: 0, background: /^—[\s\S]*—$/.test((card.name || "").trim()) ? "#E7E2D7" : c.bg, border: `1px solid ${/^—[\s\S]*—$/.test((card.name || "").trim()) ? "#D6CFBF" : c.line}`, borderRadius: 8, cursor: "pointer", opacity: (dragCard === card.id || touchDrag === card.id) ? 0.4 : card.done ? 0.62 : 1, overflow: "hidden", boxShadow: "0 1px 2px rgba(26,26,26,0.06)", outline: dropHint === card.id ? "2px solid #A39B8B" : "none", outlineOffset: 2, WebkitUserSelect: "none", userSelect: "none", WebkitTouchCallout: "none" }}>
                        {statsHoverOk && statsFor === card.name && <StatsHover name={card.name} onClose={() => setStatsFor(null)} />}
                        {(() => {
                          const imgs = (card.attachments || []).filter((a) => a && a.url && /^image\//.test(a.type || "") );
                          const coverIsPage = !card.cover || imgs.some((a) => a.url === card.cover);
                          // a grid window's photos open their own post card, not this one
                          const openPost = (id) => setEditCard({ boardKey: open, cardId: id });
                          if (imgs.length >= 2 && coverIsPage) return <CoverCarousel images={imgs} alt={card.name} cover={card.cover} onOpenPost={openPost} />;
                          if (card.cover && imgs.length >= 2) return <CoverPresent cover={card.cover} images={imgs} alt={card.name} />;
                          if (!card.cover) return null;
                          const wideT = folderMode && opsFocus;
                          return <GridCover src={card.cover} grid={(imgs.find((a) => a.url === card.cover) || {}).grid || null} fit={wideT ? "cover" : "contain"} onOpenPost={openPost}
                            imgStyle={wideT ? { display: "block", width: "100%", aspectRatio: "4 / 5", objectFit: "cover" } : { display: "block", width: "100%", height: "auto" }} />;
                        })()}
                        {card.approved && <div style={{ position: "absolute", top: 6, right: 6, background: "#5a7a5a", color: "#fff", fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif", fontSize: 8, letterSpacing: 1.5, textTransform: "uppercase", padding: "3px 7px", borderRadius: 2 }}>Caption OK</div>}  {/* the checkbox is "Approve caption + hashtags" — a bare "Approved" read as "the reel is ready" */}
                        <div style={{ padding: "9px 11px" }}>
                          {/* live unit counts on the card face (from the sync's ⟳ lines) */}
                          {(() => {
                            const mS = /^⟳ Shopify · (≈?\d+)/.exec(card.desc || "");
                            const mA = /⟳ Amazon · (\d+) available(?: · (\d+) inbound)?/.exec(card.desc || "");
                            const mP = /^⟳ Pre-order · (\d+)/m.exec(card.desc || "");
                            if (!mS && !mA && !mP) return null;
                            const chipC = { display: "inline-flex", alignItems: "center", gap: 4, fontFamily: sans, fontSize: 9.5, fontWeight: 600, letterSpacing: 0.5, color: c.ink, background: "#EFEDE7", borderRadius: 4, padding: "3px 8px" };
                            return (
                              <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 7 }}>
                                {mS && <span style={{ ...chipC, background: "#C6CCCF" }} title="Units in stock on the Shopify site">Shopify {mS[1]}</span>}
                                {mA && <span style={{ ...chipC, background: "#E9E6DF" }} title="Units available in Amazon FBA">Amazon {mA[1]}{mA[2] ? " · " + mA[2] + " inbound" : ""}</span>}
                                {mP && <span style={{ ...chipC, background: "#D9CFC1" }} title="Pre-order units incoming">Pre-order {mP[1]}</span>}
                              </div>
                            );
                          })()}
                          {(card.labels || []).length > 0 && (
                            <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 7 }}>
                              {(card.labels || []).slice(0, 6).map((lb, i) => { const L = normLabel(lb); return (
                                <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 5, fontFamily: sans, fontSize: 9.5, fontWeight: 500, letterSpacing: 0.5, color: labelText(L.c), background: L.c, borderRadius: 4, padding: "3px 8px", border: /^#fff/i.test(L.c) ? "1px solid #1A1A1A" : "none" }}>{/^#fff/i.test(L.c) && <span style={{ width: 7, height: 7, background: "#1A1A1A", display: "inline-block" }} />}{L.n}</span>
                              ); })}
                            </div>
                          )}
                          <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                            {!/^—[\s\S]*—$/.test((card.name || "").trim()) && <button
                              onClick={(e) => { e.stopPropagation(); toggleDone(open, card.id); }}
                              title={card.done ? "Mark not done" : "Mark done — posted"}
                              style={{ flexShrink: 0, width: 16, height: 16, borderRadius: "50%", border: `1.5px solid ${(card.done || (card.pub && card.pub.status === "published")) ? c.green : c.line}`, background: (card.done || (card.pub && card.pub.status === "published")) ? c.green : "transparent", color: c.bg, fontSize: 10, lineHeight: 1, cursor: "pointer", padding: 0, marginTop: 1 }}>
                              {(card.done || (card.pub && card.pub.status === "published")) ? "✓" : ""}
                            </button>}
                            {/^—[\s\S]*—$/.test((card.name || "").trim())
                              ? <div style={{ flex: 1, textAlign: "center", fontFamily: sans, fontSize: 10.5, letterSpacing: 4, textTransform: "uppercase", color: "#6E675C", padding: "2px 0" }}>{(card.name || "").trim().replace(/^—\s*|\s*—$/g, "")}</div>
                              : <div style={{ flex: 1, fontFamily: sans, fontSize: 12.5, lineHeight: 1.45, color: c.ink, textDecoration: (card.done || (card.pub && card.pub.status === "published")) ? "line-through" : "none" }}>{card.name}
                                  {/^automations\b/i.test(card.name || "") && <span title="Only Kiabeth + Kiaredza see this card" style={{ display: "inline-block", marginLeft: 6, verticalAlign: "1px", background: "#EEECE6", border: `1px solid ${c.line}`, borderRadius: 9, padding: "1px 8px", fontFamily: sans, fontSize: 8.5, letterSpacing: 1, textTransform: "uppercase", color: c.taupe }}>K + K only</span>}
                                </div>}
                            {/* read this card aloud — same ring as the done-circle opposite it */}
                            {ttsSupported() && !/^—[\s\S]*—$/.test((card.name || "").trim()) && (
                              <button onClick={(e) => { e.stopPropagation(); voice.speak(cardSpeech(card), card.name); }}
                                title="Read this card aloud"
                                style={{ flexShrink: 0, width: 18, height: 18, borderRadius: "50%", border: `1px solid ${c.line}`, background: "transparent", cursor: "pointer", padding: 0, marginTop: 0, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>
                                <SpeakerIcon size={9} />
                              </button>
                            )}
                          </div>
                          {/* Synopsis cards (her ask Jan 1 2027): a card whose notes open with a
                              "Synopsis" line gets a real play button, and a link written as
                              ?board=<key> opens that board in place instead of a new tab. */}
                          {(() => {
                            const jump = (card.links || []).map((L) => { const m = /[?&]board=([\w:-]+)/.exec(String((L && L.u) || "")); return m && boards && boards[m[1]] && canSee(boards[m[1]]) ? { key: m[1], n: (L && L.n) || boards[m[1]].name } : null; }).filter(Boolean);
                            const syn = ttsSupported() && /^\s*synopsis\b/im.test(card.desc || "");
                            if (!jump.length && !syn) return null;
                            const mine = voice.nowReading === card.name;
                            const pill = { fontFamily: sans, fontSize: 10, letterSpacing: 1, textTransform: "uppercase", borderRadius: 14, padding: "5px 11px", cursor: "pointer", border: `1px solid ${c.ink}` };
                            return (
                              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8, paddingLeft: 24 }}>
                                {syn && (
                                  <button onClick={(e) => { e.stopPropagation(); if (mine && voice.speaking) voice.pause(); else if (mine && voice.paused) voice.play(); else voice.speak(cardSpeech(card), card.name); }}
                                    title="Hear the synopsis read aloud"
                                    style={{ ...pill, background: c.ink, color: c.bg }}>
                                    {mine && voice.speaking ? "❚❚ Pause" : mine && voice.paused ? "▶ Resume" : "▶ Play synopsis"}
                                  </button>
                                )}
                                {jump.map((j) => (
                                  <button key={j.key} onClick={(e) => { e.stopPropagation(); openBoard(j.key); }}
                                    title={"Open the " + j.n}
                                    style={{ ...pill, background: "transparent", color: c.ink }}>
                                    ↗ {j.n}
                                  </button>
                                ))}
                              </div>
                            );
                          })()}
                          {((card.labels && card.labels.length > 0) || card.due || (card.members && card.members.length > 0) || (card.comments && card.comments.filter((x) => !x.sys).length > 0) || card.assetUrl || card.exampleUrl || firstVideoUrl(card.desc) || (card.checklist && card.checklist.length > 0) || (Array.isArray(card.cliff) && card.cliff.length > 0)) && (
                            <div style={{ display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center", marginTop: 6, paddingLeft: 24 }}>
                              {Array.isArray(card.cliff) && card.cliff.length > 0 && (
                                <button onClick={(e) => { e.stopPropagation(); setCliffOpen(cliffOpen === card.id ? null : card.id); }}
                                  style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 1, textTransform: "uppercase", color: c.taupe, border: `1px solid ${c.line}`, borderRadius: 6, padding: "2px 7px", background: cliffOpen === card.id ? "#EEECE6" : c.bg, cursor: "pointer" }}>
                                  ≡ Cliff notes
                                </button>
                              )}
                              {card.due && (
                                <span style={{ display: "inline-flex", alignItems: "center", gap: 3, fontFamily: sans, fontSize: 9.5, background: card.done ? "#DFE8DF" : new Date(card.due) < new Date() ? "#F3E3E0" : "#EEECE6", color: card.done ? c.green : new Date(card.due) < new Date() ? c.red : c.ink, borderRadius: 4, padding: "2px 7px" }}>
                                  {card.done ? "✓" : "◦"} {new Date(card.due).toLocaleDateString("en-US", { month: "short", day: "numeric" })}
                                </span>
                              )}
                              {(card.hook || card.desc) && <span title="Has hook/caption" style={{ fontFamily: sans, fontSize: 11, color: c.sub }}>≡</span>}
                              {(card.checklist || []).length > 0 && (
                                <span title="Checklist" style={{ fontFamily: sans, fontSize: 9, color: (card.checklist || []).every((x) => x.done) ? "#FFFFFF" : c.sub, background: (card.checklist || []).every((x) => x.done) ? c.green : "transparent", border: (card.checklist || []).every((x) => x.done) ? "none" : `1px solid ${c.line}`, borderRadius: 4, padding: "1px 6px" }}>
                                  ✓ {(card.checklist || []).filter((x) => x.done).length}/{(card.checklist || []).length}
                                </span>
                              )}
                              {(card.exampleUrl || firstVideoUrl(card.desc)) && (
                                <a href={card.exampleUrl || firstVideoUrl(card.desc)} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} title="Example video"
                                  style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 1, textTransform: "uppercase", color: c.taupe, border: `1px solid ${c.line}`, borderRadius: 6, padding: "2px 7px", textDecoration: "none", background: c.bg }}>▷ Example</a>
                              )}
                              {card.assetUrl && (
                                <a href={card.assetUrl} target="_blank" rel="noopener noreferrer" onClick={(e) => e.stopPropagation()} title="Open this post's asset in Drive"
                                  style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 1, textTransform: "uppercase", color: c.taupe, border: `1px solid ${c.line}`, borderRadius: 6, padding: "2px 7px", textDecoration: "none", background: c.bg }}>▸ Asset</a>
                              )}
                              {card.pub && card.pub.status === "scheduled" && card.pub.auto && card.pub.at && (
                                <span title={"Auto-publishes to " + (card.pub.platform || "Instagram") + " @" + card.pub.account + " · " + new Date(card.pub.at).toLocaleString()}
                                  style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 0.8, color: "#FFFFFF", background: c.green, borderRadius: 6, padding: "2px 7px" }}>
                                  ⏱ {card.pub.platform === "tiktok" ? "TikTok" : "IG"} @{card.pub.account} · {new Date(card.pub.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })} {new Date(card.pub.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
                                </span>
                              )}
                              {card.pub && card.pub.status === "published" && (
                                <span title={"Posted to " + (card.pub.platform || "Instagram") + " @" + card.pub.account + " · " + new Date(card.pub.publishedAt).toLocaleString()}
                                  style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 0.8, color: c.green, border: `1px solid ${c.green}`, borderRadius: 6, padding: "2px 7px" }}>
                                  ✓ {card.pub.platform === "tiktok" ? "TikTok" : "IG"} @{card.pub.account}
                                </span>
                              )}
                              {card.pub && card.pub.status === "failed" && <span title={card.pub.error} style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 1, color: c.red }}>✗ publish failed</span>}
                              {(card.comments || []).filter((x) => !x.sys).length > 0 && <span style={{ fontFamily: sans, fontSize: 9, color: c.sub }}>✎ {(card.comments || []).filter((x) => !x.sys).length}</span>}
                              {(card.links || []).length > 0 && <span style={{ fontFamily: sans, fontSize: 9, color: c.sub }}>↗︎ {(card.links || []).length}</span>}
                              {(card.attachments || []).length > 0 && <span title={(card.attachments || []).length + " photos"} style={{ fontFamily: sans, fontSize: 9, color: c.sub }}>⊞ {(card.attachments || []).length}</span>}
                              {(card.members || []).map((m, i) => (
                                <span key={"m" + i} style={{ display: "inline-flex" }}><Avatar member={teamByName[m] || { name: m }} size={20} ring="#FFFFFF" /></span>
                              ))}
                            </div>
                          )}
                          {card.pub && (card.pub.status === "converting" || card.pub.status === "processing") && (
                            <div style={{ marginTop: 8, paddingLeft: 24 }}>
                              <div style={{ display: "flex", justifyContent: "space-between", fontFamily: sans, fontSize: 8.5, letterSpacing: 0.8, textTransform: "uppercase", color: c.taupe, marginBottom: 3 }}>
                                <span><span style={{ display: "inline-block", width: 6, height: 6, borderRadius: "50%", background: c.taupe, marginRight: 5, animation: "lhpulse 1.1s ease-in-out infinite" }} />{card.pub.status === "converting" ? "Converting video…" : "Posting to Instagram…"}</span>
                                <span>{card.pub.status === "converting" ? "Step 1 of 2" : "Step 2 of 2"}</span>
                              </div>
                              <div style={{ height: 4, background: "#EEECE6", borderRadius: 3, overflow: "hidden", position: "relative" }}>
                                <div style={{ height: "100%", width: card.pub.status === "converting" ? "45%" : "85%", background: c.taupe, borderRadius: 3, transition: "width .5s ease" }} />
                                <div style={{ position: "absolute", top: 0, left: 0, height: "100%", width: "30%", background: "linear-gradient(90deg,transparent,rgba(255,255,255,0.6),transparent)", animation: "lhslide 1.4s linear infinite" }} />
                              </div>
                            </div>
                          )}
                          {open === ANALYTICS_BOARD_KEY && analyticsSlideOf(card) && <TasteRow card={card} onRate={(id, v) => rateCard(open, id, v)} onNote={(id, t) => noteCard(open, id, t)} />}
                        </div>
                      </div>
                      );
                      if (!(folderMode && opsFocus)) {
                        if (!/^schedule/i.test((l.name || "").trim())) return cards.map(renderCard);
                        // month dividers inside the Schedule columns (her ask Oct 5
                        // 2026) — synthesized from the card dates so a re-date can
                        // never leave a stale divider behind
                        const moOfS = (cd) => { const m = /^post\s*\d+\s+\w+\s+([A-Za-z]+)\s+\d+/i.exec(cd.name || ""); return m ? m[1].toUpperCase() : null; };
                        const outS = []; let prevMoS = null;
                        cards.forEach((cd, iS) => {
                          const moS = moOfS(cd);
                          if (moS && moS !== prevMoS) outS.push(
                            <div key={"mo" + iS} style={{ flexShrink: 0, background: "#E7E2D7", border: "1px solid #D6CFBF", borderRadius: 8, padding: "8px 10px", textAlign: "center", fontFamily: sans, fontSize: 10.5, letterSpacing: 4, textTransform: "uppercase", color: "#6E675C" }}>{moS}</div>
                          );
                          if (moS) prevMoS = moS;
                          outS.push(renderCard(cd));
                        });
                        return outS;
                      }
                      // one row per category: dividers/banners break the flow; each
                      // run of products becomes a single sideways-scrolling strip
                      const out = []; let run = [];
                      const flushRun = () => { if (run.length) { out.push(<div key={"strip" + out.length} className="lh-strip" style={{ display: "flex", gap: 12, overflowX: "auto", alignItems: "stretch", paddingBottom: 6, WebkitOverflowScrolling: "touch", overscrollBehaviorX: "contain" }}>{run.map(renderCard)}</div>); run = []; } };
                      cards.forEach((cardR) => { if (/^(—|⚠|pre-orders|automations)/i.test((cardR.name || "").trim())) { flushRun(); out.push(renderCard(cardR)); } else run.push(cardR); });
                      flushRun();
                      return out;
                    })()}
                  </div>
                  <button onClick={() => setEditCard({ boardKey: open, listId: l.id, isNew: true })}
                    style={{ width: "100%", marginTop: 6, textAlign: "left", background: "transparent", border: "none", borderRadius: 8, color: c.sub, fontFamily: sans, fontSize: 12.5, padding: "7px 8px", cursor: "pointer" }}>+ Add a card</button>
                </div>
              );
            })}
            {dragList && (
              <div
                onDragOver={(e) => { e.preventDefault(); setDropHint("listmove:end"); }}
                onDrop={(e) => { e.preventDefault(); moveList(dragList, null); setDragList(null); setDropHint(null); }}
                style={{ flex: "0 0 90px", alignSelf: "stretch", minHeight: 120, border: `2px dashed ${dropHint === "listmove:end" ? "#A39B8B" : c.line}`, borderRadius: 2, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub }}>
                End
              </div>
            )}
          </div>
          {cliffOpen && (() => {
            const cc = (board.cards || []).find((x) => x.id === cliffOpen);
            if (!cc || !Array.isArray(cc.cliff) || !cc.cliff.length) return null;
            return (
              <div onClick={() => setCliffOpen(null)}
                style={{ position: "fixed", inset: 0, zIndex: 300, background: "rgba(26,26,26,0.28)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
                <div onClick={(e) => e.stopPropagation()}
                  style={{ background: "#FAF9F7", border: `1px solid ${c.line}`, borderRadius: 10, boxShadow: "0 18px 50px rgba(0,0,0,0.25)", width: "min(520px, 100%)", maxHeight: "72vh", display: "flex", flexDirection: "column" }}>
                  <div style={{ padding: "16px 20px 10px", borderBottom: `1px solid ${c.line}`, display: "flex", alignItems: "baseline", gap: 10 }}>
                    <div style={{ fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase", color: c.taupe }}>Cliff notes</div>
                    <div style={{ fontFamily: sans, fontSize: 11.5, color: c.sub, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cc.name}</div>
                    <button onClick={() => setCliffOpen(null)} style={{ marginLeft: "auto", border: "none", background: "transparent", color: c.sub, fontSize: 18, lineHeight: 1, cursor: "pointer", padding: 0 }}>×</button>
                  </div>
                  <div style={{ padding: "14px 20px 20px", overflowY: "auto" }}>
                    {cc.cliff.map((raw, i) => {
                      // a note is either a plain line or {n: the line, w: why / an example}
                      const ln = typeof raw === "string" ? raw : (raw && raw.n) || "";
                      const why = typeof raw === "string" ? "" : (raw && raw.w) || "";
                      // a note may carry the post it refers to: img = thumbnail, cap = its caption, u = the permalink
                      const img = typeof raw === "string" ? "" : (raw && raw.img) || "";
                      const cap = typeof raw === "string" ? "" : (raw && raw.cap) || "";
                      const pu = typeof raw === "string" ? "" : (raw && raw.u) || "";
                      return (
                        <div key={i} style={{ display: "flex", gap: 10, padding: "11px 0", borderBottom: i < cc.cliff.length - 1 ? `1px solid ${c.line}` : "none" }}>
                          <span style={{ fontFamily: sans, fontSize: 11, color: c.taupe, flexShrink: 0, width: 14, paddingTop: 2 }}>{i + 1}</span>
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <div style={{ fontFamily: sans, fontSize: 14, lineHeight: 1.45, color: c.ink }}>{ln}</div>
                            {why && <div style={{ fontFamily: sans, fontSize: 12.5, lineHeight: 1.5, color: c.sub, marginTop: 3 }}>{why}</div>}
                            {img && (
                              <div style={{ display: "flex", gap: 9, marginTop: 7, alignItems: "flex-start" }}>
                                <a href={pu || img} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} style={{ flexShrink: 0 }}>
                                  <img src={img} alt="" style={{ width: 54, height: 68, objectFit: "cover", borderRadius: 4, border: `1px solid ${c.line}`, display: "block" }} />
                                </a>
                                {cap && <div style={{ fontFamily: "Georgia, serif", fontSize: 12, lineHeight: 1.45, color: c.sub, fontStyle: "italic" }}>{cap}</div>}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })()}
          {monthStrip.length > 0 && (
            // Sheets-style month tabs, pinned bottom-left (her ask Oct 20 2026)
            // paddingBottom carries the phone's home-indicator inset (viewport-fit=cover
            // puts bottom:0 UNDER it, where iOS swallows taps — her bug, Oct 21 2026):
            // the strip's background still reaches the screen edge, the buttons sit above it.
            <div style={{ position: "fixed", bottom: 0, left: 0, zIndex: 200, display: "flex", alignItems: "flex-end", gap: 0, background: "rgba(237,233,226,0.97)", borderTop: "1px solid #D6CFBF", borderRight: "1px solid #D6CFBF", borderRadius: "0 6px 0 0", padding: "0 10px env(safe-area-inset-bottom, 0px) 6px", boxShadow: "0 -2px 10px rgba(26,26,26,0.08)" }}>
              {monthStrip.map((m) => (
                <button key={m} onClick={() => pickMonthTab(m)}
                  style={{ border: "1px solid " + (m === activeMonth ? "#D6CFBF" : "transparent"), borderBottom: "none", background: m === activeMonth ? "#FAF9F7" : "transparent", borderRadius: "6px 6px 0 0", margin: "6px 1px 0", padding: "10px 16px 11px", fontFamily: sans, fontSize: 11, letterSpacing: 1, textTransform: "uppercase", fontWeight: m === activeMonth ? 600 : 400, color: m === activeMonth ? c.ink : "#8F8676", cursor: "pointer", touchAction: "manipulation", WebkitTapHighlightColor: "transparent" }}>
                  {m}
                </button>
              ))}
            </div>
          )}
          {touchDragList && touchPos && (() => {
            const l0 = board.lists.find((x) => x.id === touchDragList);
            return l0 ? (
              <div style={{ position: "fixed", left: touchPos.x - 60, top: touchPos.y - 46, zIndex: 400, pointerEvents: "none", background: "rgba(250,249,247,0.97)", border: `1px solid ${c.line}`, borderRadius: 2, boxShadow: "0 14px 34px rgba(0,0,0,0.3)", padding: "10px 16px", transform: "rotate(2deg)", fontFamily: sans, fontSize: 12, fontWeight: 500, color: c.ink, maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                ⣿ {l0.name}
              </div>
            ) : null;
          })()}
          {touchDrag && touchPos && (() => {
            const cd = board.cards.find((x) => x.id === touchDrag);
            return cd ? (
              <div style={{ position: "fixed", left: touchPos.x - 70, top: touchPos.y - 60, zIndex: 400, pointerEvents: "none", width: 140, background: "#FFFFFF", border: `1px solid ${c.line}`, borderRadius: 8, boxShadow: "0 14px 34px rgba(0,0,0,0.3)", overflow: "hidden", transform: "rotate(3deg)" }}>
                {cd.cover && <img src={cd.cover} alt="" style={{ display: "block", width: "100%", height: 54, objectFit: "cover" }} />}
                <div style={{ padding: "7px 10px", fontFamily: sans, fontSize: 10.5, color: c.ink, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cd.name}</div>
              </div>
            ) : null;
          })()}
          {narrow && (
            <div style={{ position: "fixed", bottom: 14, left: "50%", transform: "translateX(-50%)", zIndex: 90, display: "flex", gap: 8, alignItems: "center", background: "rgba(29,32,34,0.95)", borderRadius: 2, padding: "8px 14px", boxShadow: "0 8px 24px rgba(0,0,0,0.3)" }}>
              <button onClick={() => setOpen(null)} style={{ background: "none", border: "none", color: "#E8E6E1", fontFamily: sans, fontSize: 12, cursor: "pointer", padding: 0 }}>☰ Boards</button>
              <select value={open} onChange={(e) => openBoard(e.target.value)} title="Switch boards"
                style={{ background: "transparent", color: "#E8E6E1", border: "1px solid rgba(255,255,255,0.25)", borderRadius: 14, fontFamily: sans, fontSize: 12, padding: "3px 8px", maxWidth: 160 }}>
                {Object.keys(boards).filter((k) => !k.startsWith("_") && boards[k] && boards[k].lists && canSee(boards[k])).map((k) => <option key={k} value={k} style={{ color: "#1A1A1A" }}>{boards[k].name}</option>)}
              </select>
            </div>
          )}
        </div>
        </>
      )}

      {editing && (
        <CardSheet
          key={editCard.cardId || "new"}
          card={editing}
          boardKey={editCard.boardKey}
          boardsIndex={boardsIndex}
          isNew={!!editCard.isNew}
          memberPool={memberPool}
          me={me}
          autoTag={(() => {
            const bd = boards[editCard.boardKey];
            const active = !!(bd && bd.ws === "pr-ugc");
            const list = ((bd && bd.lists) || []).find((l) => l.id === (editing.listId || editCard.listId));
            const label = ((bd && /ugc/i.test(bd.name)) || (list && /ugc/i.test(list.name))) ? "UGC" : "PR";
            const nums = ((bd && bd.cards) || []).map((cd) => { const m = (cd.name || "").match(new RegExp("^" + label + "\\s+(\\d+)")); return m ? parseInt(m[1]) : 0; });
            return { active, label, nextNum: (nums.length ? Math.max(0, ...nums) : 0) + 1 };
          })()}
          tagBank={bankOf(boards[editCard.boardKey])}
          onTagBank={(action) => tagBankAct(editCard.boardKey, action)}
          onClose={() => setEditCard(null)}
          onOpenCard={(id) => setEditCard({ boardKey: editCard.boardKey, cardId: id })}
          onSave={saveCard}
          onPatch={patchCard}
          onDuplicate={editCard.isNew ? null : () => { duplicateCard(editCard.boardKey, editCard.cardId); setEditCard(null); }}
          onDelete={editCard.isNew ? null : deleteCard}
          onComment={(text) => addComment(editCard.boardKey, editCard.cardId, text)}
        />
      )}
      {slideshow && board && <AnalyticsSlideshow board={board} onClose={() => setSlideshow(false)} onRate={(id, v) => rateCard(open, id, v)} onNote={(id, t) => noteCard(open, id, t)} />}
      {lookbook && board && <LookbookView board={/marketing pr/i.test((board.name || "")) && boards["the-fold"] ? boards["the-fold"] : board} shoots={shoots} onClose={() => setLookbook(false)} />}
    </div>
  );
}

// Monthly lookbook — a full-screen, swipeable gallery of a board's looks grouped
// by each card's launch month (falls back to grouping by list if none are set).
// Shows the shoot date for the month when a matching calendar event exists.
function LookbookView({ board, shoots, onClose }) {
  const monthKey = (c) => c.launchMonth || null;
  const cards = (board.cards || []).filter((c) => c.cover);
  const byMonth = {};
  cards.forEach((c) => { const k = monthKey(c); if (k) (byMonth[k] = byMonth[k] || []).push(c); });
  let groups;
  if (Object.keys(byMonth).length) {
    groups = Object.keys(byMonth).sort().map((k) => ({ key: k, label: monthLabel(k), cards: byMonth[k] }));
  } else {
    // No launch months set yet — group by list so the view is useful immediately.
    groups = (board.lists || []).map((l) => ({ key: l.id, label: l.name, cards: cards.filter((c) => c.listId === l.id) })).filter((g) => g.cards.length);
  }
  const [gi, setGi] = useState(0);
  const [si, setSi] = useState(0);
  const g = groups[gi] || { label: "—", cards: [] };
  const shot = (shoots || []).find((s) => s.month === g.key);
  const touchX = useRef(null);
  const go = (d) => { const n = g.cards.length; if (!n) return; setSi((p) => (p + d + n) % n); };
  useEffect(() => { setSi(0); }, [gi]);
  useEffect(() => {
    const onKey = (e) => { if (e.key === "ArrowRight") go(1); else if (e.key === "ArrowLeft") go(-1); else if (e.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }); // eslint-disable-line
  const card = g.cards[si];
  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 400, background: "#141310", display: "flex", flexDirection: "column" }}>
      {/* top bar: month tabs + close */}
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 18px", borderBottom: "1px solid rgba(255,255,255,0.1)" }}>
        <div style={{ fontFamily: sans, fontSize: 11, letterSpacing: 2.5, textTransform: "uppercase", color: "#EDE9E2" }}>{board.name} · Lookbook</div>
        <div style={{ flex: 1, display: "flex", gap: 6, overflowX: "auto", justifyContent: "center", WebkitOverflowScrolling: "touch" }}>
          {groups.map((gg, i) => (
            <button key={gg.key} onClick={() => setGi(i)} style={{ flexShrink: 0, background: i === gi ? "#EDE9E2" : "transparent", color: i === gi ? "#1a1a1a" : "rgba(237,233,226,0.6)", border: `1px solid ${i === gi ? "#EDE9E2" : "rgba(237,233,226,0.25)"}`, borderRadius: 2, padding: "5px 14px", fontFamily: sans, fontSize: 10, letterSpacing: 1, textTransform: "uppercase", cursor: "pointer", whiteSpace: "nowrap" }}>{gg.label}</button>
          ))}
        </div>
        <button onClick={onClose} style={{ background: "transparent", border: "1px solid rgba(237,233,226,0.4)", borderRadius: 6, color: "#EDE9E2", width: 32, height: 32, fontSize: 16, cursor: "pointer" }}>×</button>
      </div>
      {/* shoot-date banner */}
      <div style={{ textAlign: "center", padding: "8px 16px", fontFamily: sans, fontSize: 11, letterSpacing: 1, color: shot ? "#CDBBA7" : "rgba(237,233,226,0.4)" }}>
        {shot ? "Shoot with Sacia · " + shot.label : "Shoot date — connect your calendar to show it here"}
      </div>
      {/* swipeable stage */}
      <div style={{ flex: 1, position: "relative", display: "flex", alignItems: "center", justifyContent: "center", overflow: "hidden" }}
        onTouchStart={(e) => { touchX.current = e.touches[0].clientX; }}
        onTouchEnd={(e) => { if (touchX.current == null) return; const dx = e.changedTouches[0].clientX - touchX.current; if (Math.abs(dx) > 45) go(dx < 0 ? 1 : -1); touchX.current = null; }}>
        {card ? (
          <>
            {g.cards.length > 1 && <button onClick={() => go(-1)} style={arrowBtn("left")}>‹</button>}
            <div style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", padding: "6px 16px 16px" }}>
              <img src={card.cover} alt={card.name} style={{ maxHeight: "calc(100vh - 210px)", maxWidth: "min(560px, 92vw)", objectFit: "contain", borderRadius: 3, boxShadow: "0 20px 60px rgba(0,0,0,0.5)" }} />
              <div style={{ marginTop: 12, fontFamily: sans, fontSize: 13, letterSpacing: 1, color: "#EDE9E2" }}>{card.name}</div>
            </div>
            {g.cards.length > 1 && <button onClick={() => go(1)} style={arrowBtn("right")}>›</button>}
          </>
        ) : (
          <div style={{ fontFamily: sans, fontSize: 12, color: "rgba(237,233,226,0.5)", textAlign: "center", padding: 30 }}>No looks with a cover image in this {Object.keys(byMonth).length ? "month" : "list"} yet.</div>
        )}
      </div>
      {/* dots */}
      {g.cards.length > 1 && (
        <div style={{ display: "flex", gap: 6, justifyContent: "center", padding: "10px 0 18px" }}>
          {g.cards.map((_, i) => <div key={i} onClick={() => setSi(i)} style={{ width: i === si ? 20 : 7, height: 7, borderRadius: 4, background: i === si ? "#CDBBA7" : "rgba(237,233,226,0.3)", cursor: "pointer", transition: "width .2s" }} />)}
        </div>
      )}
    </div>
  );
}
const arrowBtn = (side) => ({ position: "absolute", [side]: 10, top: "50%", transform: "translateY(-50%)", zIndex: 2, background: "rgba(0,0,0,0.35)", border: "1px solid rgba(237,233,226,0.3)", color: "#EDE9E2", width: 44, height: 44, borderRadius: "50%", fontSize: 22, cursor: "pointer", lineHeight: 1 });
const monthLabel = (k) => { const m = /^(\d{4})-(\d{2})$/.exec(k); if (!m) return k; return new Date(Number(m[1]), Number(m[2]) - 1, 1).toLocaleDateString("en-US", { month: "long", year: "numeric" }); };

// ── Hashtag picker (her ask Nov 21 2026) ───────────────────────────────────
// Sits under the Caption box, because that's where the hashtags live now (her
// rule Sep 26: caption + tags are written together, no separate box). Pick a
// niche, tap the tags you want, and they go into the caption text itself — so
// nothing new has to be stored and every publish path keeps working unchanged.
// Tap a tag that's already in the caption to take it back out.
// The niches come straight off the board's "Hashtags" card, which she curates;
// "Top performers" and "Courtney recent" are the two lines the app maintains.
// Not shown on Courtney's cards: her captions are her own words (house rule).
// ── The Hashtags card itself, read as dropdowns (her ask Nov 21 2026) ────────
// Opening the bank card used to mean scrolling a wall of words. Same niche
// convention as the picker (a line ending in a colon names a niche), parsed
// from the live text so it follows whatever she types, with the earned numbers
// fetched from the bank op. Tap a tag to copy it; the text box below stays the
// place to edit, so nothing here can quietly rewrite her bank.
function bankGroupsFrom(desc) {
  const groups = [];
  let cur = null;
  const flush = () => { if (cur) groups.push(cur); cur = null; };
  const lines = String(desc || "").split(/\n/);
  lines.forEach((raw, i) => {
    const line = raw.replace(/\\#/g, "#").trim();
    if (!line) return;
    const head = /^([A-Za-z][^:#\n]{0,44}):\s*(.*)$/.exec(line);
    if (head && !/^https?$/i.test(head[1]) && !/^\/\//.test(head[2])) {
      flush();
      const auto = /\(auto\)\s*$/i.test(head[1]);
      cur = { niche: head[1].replace(/\s*\(auto\)\s*$/i, "").trim() || "General", auto, note: "", tags: [], head: i, last: i, explicit: true };
      if (!head[2]) return;
    }
    if (!cur) cur = { niche: "General", auto: false, note: "", tags: [], head: i, last: i, explicit: false };
    cur.last = i;
    const body = head && cur.head === i ? head[2] : line;
    for (const t of (String(body).match(/#[A-Za-z0-9_]+/g) || [])) {
      if (!cur.tags.some((x) => x.toLowerCase() === t.toLowerCase())) cur.tags.push(t);
    }
    const prose = String(body).replace(/#[A-Za-z0-9_]+/g, "").replace(/^\^+/, "").replace(/\s+/g, " ").trim();
    if (prose.length > 12) cur.note = (cur.note ? cur.note + " " : "") + prose;
  });
  flush();
  // a named niche with nothing in it yet is worth showing; loose prose is not
  return groups.filter((g) => g.tags.length || g.explicit);
}

function HashtagBankView({ boardKey, desc, setDesc }) {
  const [pick, setPick] = useState("");
  const [stats, setStats] = useState(null);
  const [copied, setCopied] = useState("");
  const [add, setAdd] = useState("");
  useEffect(() => {
    fetch("/api/data?op=hashtag_bank" + (boardKey === "lavalle-sisters" ? "" : "&board=" + encodeURIComponent(boardKey)))
      .then((r) => r.json())
      .then((d) => {
        const m = {};
        for (const g of (d && d.groups) || []) for (const x of g.tags || []) {
          if (x && typeof x === "object" && x.reach) m[String(x.t).toLowerCase()] = x;
        }
        setStats(m);
      })
      .catch(() => setStats({}));
  }, [boardKey]);
  const groups = useMemo(() => bankGroupsFrom(desc), [desc]);
  useEffect(() => { if (groups.length && !groups.some((g) => g.niche === pick)) setPick(groups[0].niche); }, [groups.length]); // eslint-disable-line
  const group = groups.find((g) => g.niche === pick) || groups[0] || null;
  const total = groups.reduce((n, g) => n + g.tags.length, 0);
  const num = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
  const nice = (g) => (g.auto ? g.niche.charAt(0) + g.niche.slice(1).toLowerCase() + " · auto" : g.niche);
  const copy = (t) => {
    try { navigator.clipboard.writeText(t); } catch (e) { /* clipboard blocked — the chip still shows the tag */ }
    setCopied(t); setTimeout(() => setCopied(""), 1200);
  };
  // adding goes into the selected niche's own lines, so her order is kept
  const addTag = () => {
    const t = "#" + String(add).replace(/[^A-Za-z0-9_]/g, "");
    if (t.length < 3 || !group) return;
    if (new RegExp("(^|[^A-Za-z0-9_])" + t + "(?![A-Za-z0-9_])", "i").test(desc)) { setAdd(""); return; }
    const lines = String(desc || "").split(/\n/);
    lines[group.last] = (lines[group.last] || "").replace(/\s+$/, "") + " " + t;
    setDesc(lines.join("\n"));
    setAdd("");
  };
  if (!groups.length) return null;
  return (
    <div style={{ border: `1px solid ${c.line}`, borderRadius: 1, padding: 12, marginBottom: 12, background: c.card }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
        <select value={pick} onChange={(e) => setPick(e.target.value)}
          style={{ background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: "7px 10px", fontFamily: sans, fontSize: 12, color: c.ink, maxWidth: "100%" }}>
          {groups.map((g) => <option key={g.niche} value={g.niche}>{nice(g)} ({g.tags.length})</option>)}
        </select>
        <span style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub }}>
          {total} in the bank across {groups.length} {groups.length === 1 ? "niche" : "niches"}
        </span>
      </div>
      {group && !group.tags.length && (
        <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: c.sub }}>Nothing banked under this one yet.</div>
      )}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {group && group.tags.map((t) => {
          const s = stats && stats[t.toLowerCase()];
          const on = copied === t;
          return (
            <button key={t} onClick={() => copy(t)} title={s ? "Best post with this tag: " + num(s.reach) + " reach" + (s.saves ? ", " + s.saves + " saved" : "") : "Tap to copy"}
              style={{ border: `1px solid ${on ? c.ink : c.line}`, background: on ? c.ink : c.bg, color: on ? "#fff" : c.ink, borderRadius: 1, padding: "5px 9px", fontFamily: sans, fontSize: 11.5, cursor: "pointer", lineHeight: 1.2 }}>
              {on ? "copied" : t}{!on && s && <span style={{ opacity: 0.6, fontSize: 10, marginLeft: 5 }}>{num(s.reach)} reach{s.saves ? ", " + s.saves + " saved" : ""}</span>}
            </button>
          );
        })}
      </div>
      {group && group.note && (
        <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: 10, lineHeight: 1.5 }}>{group.note}</div>
      )}
      <div style={{ display: "flex", gap: 6, marginTop: 10, alignItems: "center" }}>
        <input value={add} onChange={(e) => setAdd(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); addTag(); } }}
          placeholder={"Add a tag to " + (group ? group.niche.toLowerCase() : "this niche")}
          style={{ flex: 1, minWidth: 0, background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: "6px 9px", fontFamily: sans, fontSize: 11.5, color: c.ink }} />
        <button onClick={addTag} disabled={String(add).replace(/[^A-Za-z0-9_]/g, "").length < 2}
          style={{ border: `1px solid ${c.line}`, background: "transparent", borderRadius: 1, padding: "6px 10px", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>Add</button>
      </div>
    </div>
  );
}

function HashtagPicker({ boardKey, desc, setDesc }) {
  const [open, setOpen] = useState(false);
  const [bank, setBank] = useState(null);
  const [pick, setPick] = useState("");
  useEffect(() => {
    if (!open || bank) return;
    fetch("/api/data?op=hashtag_bank" + (boardKey === "lavalle-sisters" ? "" : "&board=" + encodeURIComponent(boardKey)))
      .then(async (r) => { const d = await r.json(); if (!r.ok) throw new Error(d.error || r.status); return d; })
      .then(setBank)
      .catch((e) => setBank({ error: String(e.message || e) }));
  }, [open]); // eslint-disable-line
  // app-maintained lines first, then her own niches in the order she wrote them
  const groups = useMemo(() => {
    const g = (bank && bank.groups) || [];
    return [...g].sort((a, b) => (b.auto ? 1 : 0) - (a.auto ? 1 : 0));
  }, [bank]);
  useEffect(() => { if (!pick && groups.length) setPick(groups[0].niche); }, [groups.length]); // eslint-disable-line
  const group = groups.find((g) => g.niche === pick) || groups[0] || null;
  const used = useMemo(() => new Set((String(desc || "").match(/#[A-Za-z0-9_]+/g) || []).map((t) => t.toLowerCase())), [desc]);
  const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const toggle = (t) => {
    if (used.has(t.toLowerCase())) {
      setDesc(String(desc).replace(new RegExp("[ \\t]*" + esc(t) + "(?![A-Za-z0-9_])", "gi"), "")
        .replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trimEnd());
      return;
    }
    const base = String(desc || "").trimEnd();
    setDesc(!base ? t : base + (/#[A-Za-z0-9_]+$/.test(base) ? " " : "\n\n") + t);
  };
  const nudge = used.size >= 4;
  const chip = (on) => ({
    border: `1px solid ${on ? c.ink : c.line}`, background: on ? c.ink : c.bg, color: on ? "#fff" : c.ink,
    borderRadius: 1, padding: "5px 9px", fontFamily: sans, fontSize: 11.5, cursor: "pointer", lineHeight: 1.2,
  });
  const num = (n) => (n >= 1000 ? (n / 1000).toFixed(1) + "k" : String(n));
  // the app writes its two lines in caps so they stand out ON the card; in the
  // dropdown that reads as shouting
  const nice = (g) => (g.auto ? g.niche.charAt(0) + g.niche.slice(1).toLowerCase() + " · auto" : g.niche);
  return (
    <div style={{ marginBottom: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <button onClick={() => setOpen(!open)}
          style={{ border: `1px dashed ${c.line}`, background: "transparent", borderRadius: 1, padding: "5px 10px", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
          {open ? "Close hashtags" : "+ Hashtags"}
        </button>
        <span style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: nudge ? "#9b5e5e" : c.sub }}>
          {used.size === 0 ? "none in the caption yet" : used.size + (used.size === 1 ? " in the caption" : " in the caption") + (nudge ? " — two is plenty" : "")}
        </span>
      </div>
      {open && (
        <div style={{ border: `1px solid ${c.line}`, borderRadius: 1, padding: 12, marginTop: 8, background: c.card }}>
          {!bank && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: c.sub }}>Reading the bank…</div>}
          {bank && bank.error && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: "#9b5e5e" }}>Couldn't read the bank: {bank.error}</div>}
          {bank && !bank.error && !groups.length && (
            <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: c.sub }}>
              No Hashtags card on this board yet. Add a card called "Hashtags" and write your niches on it, one per line, like "Fashion: #slowfashion #naturalfibers".
            </div>
          )}
          {group && (<>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, flexWrap: "wrap" }}>
              <select value={pick} onChange={(e) => setPick(e.target.value)}
                style={{ background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: "7px 10px", fontFamily: sans, fontSize: 12, color: c.ink, maxWidth: "100%" }}>
                {groups.map((g) => <option key={g.niche} value={g.niche}>{nice(g)} ({g.tags.length})</option>)}
              </select>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
              {group.tags.map((x) => {
                const t = typeof x === "string" ? x : x.t;
                const on = used.has(t.toLowerCase());
                const stat = typeof x === "object" && x.reach ? num(x.reach) + " reach" + (x.saves ? ", " + x.saves + " saved" : "") : null;
                return (
                  <button key={t} onClick={() => toggle(t)} title={stat ? "Best post with this tag: " + stat : "Tap to add to the caption"} style={chip(on)}>
                    {t}{stat && <span style={{ opacity: 0.6, fontSize: 10, marginLeft: 5 }}>{stat}</span>}
                  </button>
                );
              })}
            </div>
            {group.note && (
              <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: 10, lineHeight: 1.5 }}>{group.note}</div>
            )}
            {group.auto && /top performers/i.test(group.niche) && (
              <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: 10, lineHeight: 1.5 }}>
                These were on posts that beat this account's own median reach. One post is one data point, so read it as "worth another go", not proof.
              </div>
            )}
          </>)}
        </div>
      )}
    </div>
  );
}

function CardSheet({ card, boardKey, boardsIndex, isNew, memberPool, me, autoTag, tagBank, onTagBank, onClose, onSave, onPatch, onDelete, onComment, onDuplicate, onOpenCard }) {
  const coverImgRef = React.useRef(null); // measured so a grid cover's tap targets line up
  // click the board (backdrop) or press ESC to leave the card — the × is not the only way out
  React.useEffect(() => {
    const onKey = (e) => { if (e.key === "Escape") onClose && onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  // App.jsx's stale-tab self-heal must never reload the page out from under an
  // open card — this flag holds it off until the sheet closes.
  React.useEffect(() => { window.__lhCardSheetOpen = true; return () => { window.__lhCardSheetOpen = false; }; }, []);
  const [name, setName] = useState(card.name);
  // Internal ops board (LH Operations): cards are data entry — status, notes,
  // owner, dates, photos — with every posting/Instagram feature switched off.
  const [bankRaw, setBankRaw] = useState(false); // the bank card's raw text, tucked away (her ask Nov 21 2026)
  const opsMode = boardKey === "rh-operations";
  const [hook, setHook] = useState(card.hook || "");
  const [tags, setTags] = useState(card.tags || "");
  const [approved, setApproved] = useState(!!card.approved);
  const [draft, setDraft] = useState(card.draft || {});
  const [draftNotes, setDraftNotes] = useState(card.draftNotes || {});
  const [showPoint3, setShowPoint3] = useState(!!(card.draft && card.draft.point3));
  const [showResolved, setShowResolved] = useState(false);
  const [noteOn, setNoteOn] = useState(null);
  const [noteText, setNoteText] = useState("");
  const draftBeats = [
    { key: "intro", label: "Intro", hint: "How it opens — the first 2 seconds" },
    { key: "point1", label: "Main point 1", hint: "" },
    { key: "point2", label: "Main point 2", hint: "" },
    ...(showPoint3 || draft.point3 ? [{ key: "point3", label: "Main point 3", hint: "" }] : []),
    { key: "close", label: "Close", hint: "How it lands — CTA or last line" },
  ];
  const addDraftNote = (beatKey) => {
    const t = noteText.trim();
    if (!t) return;
    const n = { id: uid(), text: t, by: (typeof me === "string" && me.trim()) || "Me", at: new Date().toISOString(), resolved: false };
    setDraftNotes({ ...draftNotes, [beatKey]: [...(draftNotes[beatKey] || []), n] });
    setNoteText(""); setNoteOn(null);
  };
  // Her report Oct 29 2026: a save refused as stale alerts and auto-reloads,
  // and whatever she had just typed in the caption box went with it. The text
  // now survives the reload — it is mirrored to localStorage on every
  // keystroke and read back when the sheet reopens, and only cleared once the
  // SAVED card actually carries it. Drafts older than a week are dropped.
  const draftKey = card && card.id ? "lh_draft_" + boardKey + "_" + card.id : null;
  const readDraft = () => {
    if (!draftKey) return null;
    try {
      const raw = localStorage.getItem(draftKey);
      if (raw == null) return null;
      const d = JSON.parse(raw);
      if (!d || typeof d.v !== "string") return null;
      if (Date.now() - (d.t || 0) > 7 * 86400000) { localStorage.removeItem(draftKey); return null; }
      return d.v;
    } catch (e) { return null; }
  };
  const [desc, setDescRaw] = useState(() => { const d = readDraft(); return d != null && d !== (card.desc || "") ? d : (card.desc || ""); });
  const [descRecovered] = useState(() => { const d = readDraft(); return d != null && d !== (card.desc || ""); });
  const setDesc = (v) => {
    setDescRaw(v);
    if (!draftKey) return;
    try { if (v === (card.desc || "")) localStorage.removeItem(draftKey); else localStorage.setItem(draftKey, JSON.stringify({ t: Date.now(), v })); } catch (e) {}
  };
  // once the server copy catches up, the draft has done its job
  useEffect(() => { if (draftKey && (card.desc || "") === desc) { try { localStorage.removeItem(draftKey); } catch (e) {} } }, [card.desc]);
  const [exampleUrl, setExampleUrl] = useState(card.exampleUrl || firstVideoUrl(card.desc) || "");
  // Her rule Nov 21 2026: the beat sheet is only for an FTC — a post where one
  // of us talks to camera off a script. A b-roll or a carousel needs nothing
  // but the example video (Courtney's from her 12, or one found for us when we
  // are tagged). Old cards infer it: a script row or a started draft means FTC.
  const [ftc, setFtc] = useState(typeof card.ftc === "boolean" ? card.ftc : (!!card.ftcRow || !!(card.draft && Object.keys(card.draft).length)));
  const [exEdit, setExEdit] = useState(false);
  // Sarah's sheet comments come back as a PROPOSAL, never as a replacement —
  // the live words stay put until they're accepted here.
  const [ftcProp, setFtcProp] = useState(card.ftcProposal || null);
  const [ftcBusy, setFtcBusy] = useState(false);
  const FTC_LABELS = { name: "Script title", hook: "On-screen hook", intro: "Open (spoken hook)", point1: "Nugget 1", point2: "Nugget 2", point3: "Nugget 3", close: "Close", desc: "Caption" };
  const clearFtcChip = () => setLabels((cur) => cur.filter((L) => !/rewrite proposed/i.test((typeof L === "string" ? L : (L && L.n)) || "")));
  const ftcResolve = async (accept) => {
    if (ftcBusy || !ftcProp) return; setFtcBusy(true);
    if (accept) {
      const ch = ftcProp.changes || {};
      if (ch.name) setName(ch.name.to);
      if (ch.hook) setHook(ch.hook.to);
      if (ch.desc) setDesc(ch.desc.to);
      const beats = Object.fromEntries(Object.entries(ch).filter(([k]) => !["name", "hook", "desc"].includes(k)).map(([k, v]) => [k, v.to]));
      if (Object.keys(beats).length) setDraft((d) => ({ ...d, ...beats }));
    }
    clearFtcChip();
    setFtcProp(null);
    // the text above is saved by the sheet's own autosave; this only clears the
    // pending proposal on the stored card so it can't come back on refresh
    try { await fetch("/api/data?op=sisters_ftc_apply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cardId: card.id, dismiss: true }) }); } catch (e) {}
    setFtcBusy(false);
  };
  // PR/UGC auto-title: on a PR + UGC board, resolve the creator @handle from the
  // linked TikTok/IG video and title the card "PR N [@handle]" (or "UGC N […]").
  // Only fills blank or already-auto titles, so a custom name is never clobbered.
  useEffect(() => {
    if (!autoTag || !autoTag.active) return;
    const url = (exampleUrl || "").trim();
    if (!/tiktok\.com|instagram\.com/i.test(url)) return;
    const cur = (name || "").trim();
    const isAuto = !cur || /^new card$/i.test(cur) || /^(PR|UGC)\s+\d+/i.test(cur) || /^(PR|UGC) example/i.test(cur);
    if (!isAuto) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch("/api/data?op=resolve_handle", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url }) });
        const d = await r.json();
        if (cancelled || !d.handle) return;
        const existing = (cur.match(/^(?:PR|UGC)\s+(\d+)/i) || [])[1];
        setName(`${autoTag.label} ${existing || autoTag.nextNum} [${d.handle}]`);
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [exampleUrl, autoTag && autoTag.active]); // eslint-disable-line
  const [checklist, setChecklist] = useState(card.checklist || []);
  const [checkInput, setCheckInput] = useState("");
  const [prePro, setPrePro] = useState(false); // Pre-production accordion (example video + rough draft), collapsed by default
  const [pub, setPub] = useState(card.pub || null);
  const [pubAccounts, setPubAccounts] = useState(null); // connected IG accounts (owner only — 403 hides the section)
  // UGC outreach card state
  const [outreachEmail, setOutreachEmail] = useState(card.outreachEmail || "");
  const [emailBody, setEmailBody] = useState(card.emailBody || UGC_EMAIL_BODY);
  const [refExamples, setRefExamples] = useState(() => { const r = card.refExamples || []; return [r[0] || "", r[1] || "", r[2] || ""]; });
  const [dmCopied, setDmCopied] = useState(false);
  const [emailState, setEmailState] = useState("");
  const isOutreach = !!(autoTag && autoTag.active && autoTag.label === "UGC"); // UGC → full DM/email/PDF automation
  const isPrUgc = !opsMode && !!(autoTag && autoTag.active); // PR or UGC → the "3 videos we loved" suggestions only
  const brandAcct = igForBoardName((boardsIndex[boardKey] || {}).name); // locked IG handle for this board's brand
  const [postingNow, setPostingNow] = useState(false);
  const [plannCopied, setPlannCopied] = useState(false);
  // Where this post goes — Instagram (our auto-poster) and/or TikTok (handed to
  // Plann). Independent, so a post can be IG-only, TikTok-only, or both.
  const [dest, setDest] = useState(card.dest || { ig: true, tiktok: false });
  // Live elapsed timer while a reel is converting/processing, so it's obvious the
  // post is still working (not frozen) even for a 2-minute video.
  const [elapsed, setElapsed] = useState(0);
  const postStartRef = useRef(null);
  useEffect(() => {
    const inflight = pub && (pub.status === "converting" || pub.status === "processing");
    if (!inflight) { postStartRef.current = null; setElapsed(0); return; }
    if (!postStartRef.current) postStartRef.current = Date.now();
    setElapsed(Math.floor((Date.now() - postStartRef.current) / 1000));
    const t = setInterval(() => setElapsed(Math.floor((Date.now() - postStartRef.current) / 1000)), 1000);
    return () => clearInterval(t);
  }, [pub && pub.status]); // eslint-disable-line
  const mmss = (s) => Math.floor(s / 60) + ":" + String(s % 60).padStart(2, "0");
  useEffect(() => { fetch("/api/data?op=instagram_status").then((r) => (r.ok ? r.json() : null)).then((d) => d && setPubAccounts(d.accounts || [])).catch(() => {}); }, []);
  const dtLocal = (iso) => { if (!iso) return ""; const d = new Date(iso); const p = (n) => String(n).padStart(2, "0"); return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes()); };
  const [due, setDue] = useState(card.due ? card.due.slice(0, 10) : "");
  const [launchMonth, setLaunchMonth] = useState(card.launchMonth || ""); // "YYYY-MM" — groups looks in the Lookbook view
  const [labels, setLabels] = useState((card.labels || []).map(normLabel));
  const [labelName, setLabelName] = useState("");
  const [labelColor, setLabelColor] = useState(LABEL_PALETTE[2].c);
  const [destBoard, setDestBoard] = useState(boardKey);
  const [listId, setListId] = useState(card.listId);
  const [members, setMembers] = useState(card.members || []);
  const [memberInput, setMemberInput] = useState("");
  const [cover, setCover] = useState(card.cover || null);
  const [done, setDone] = useState(!!card.done);
  const [commentText, setCommentText] = useState("");
  const [links, setLinks] = useState(card.links || []);
  const [fmt, setFmt] = useState(card.fmt || null); // Courtney's format pick (Reel/Carousel), same on IG + TT
  const [linkName, setLinkName] = useState("");
  const [linkUrl, setLinkUrl] = useState("");
  // Two Drive-asset buttons — cover photo + reel/carousel — each editable inline.
  const coverLinkOf = (cd) => cd.coverUrl || ((cd.links || []).find((l) => /cover/i.test(l.n)) || {}).u || "";
  const [coverUrl, setCoverUrl] = useState(coverLinkOf(card));
  const [presenting, setPresenting] = useState(false); // full-screen page viewer from inside the card
  const [presentIdx, setPresentIdx] = useState(0);
  const [themeFb, setThemeFb] = useState(""); // feedback draft on the Theme sheet
  const [themeBusy, setThemeBusy] = useState(false);
  const [themeLive, setThemeLive] = useState(null); // freshly re-evaluated Theme card
  const [themeFull, setThemeFull] = useState(false); // theme present mode (full screen)
  const [themePage, setThemePage] = useState(0); // which section the present view shows
  const [themePosts, setThemePosts] = useState(null); // which stat group's posts are unfolded
  const [assetUrlState, setAssetUrlState] = useState(card.assetUrl || "");
  const [carouselUrl, setCarouselUrl] = useState(card.carouselUrl || ""); // dual-format posts: separate carousel slot beside the reel
  const [editCover, setEditCover] = useState(false);
  const [editAsset, setEditAsset] = useState(false);
  const [editCarousel, setEditCarousel] = useState(false);
  const [attachments, setAttachments] = useState(card.attachments || []);
  const input = { width: "100%", boxSizing: "border-box", background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: "9px 12px", fontFamily: sans, fontSize: 13, color: c.ink, outline: "none" };
  const label = { fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, margin: "14px 0 4px" };
  // Set the cover AND persist it right away for existing cards, so the change
  // sticks even if the sheet is dismissed by tapping outside instead of Save.
  const applyCover = (val) => { setCover(val); if (!isNew && onPatch) onPatch({ cover: val || null }); };
  const addMember = (m) => { const v = (m || "").trim(); if (!v || members.includes(v)) return; setMembers([...members, v]); setMemberInput(""); };
  const addLabel = () => { const n = labelName.trim(); if (!n) return; setLabels([...labels, { n, c: labelColor }]); if (!isHouseTag(n)) onTagBank && onTagBank({ add: { n, c: labelColor } }); setLabelName(""); };
  // saved-tags bank UI state: inline rename + tap-×-twice removal (no native dialogs)
  const [bankRename, setBankRename] = useState(null); // {from, to, c}
  const [bankRemove, setBankRemove] = useState(null); // tag name armed for removal
  const [manageTags, setManageTags] = useState(false); // saved-tag management collapsed behind a toggle (dropdown handles adding)
  const commitBankRename = () => {
    if (!bankRename) return;
    const to = bankRename.to.trim();
    if (!to || to === bankRename.from) { setBankRename(null); return; }
    onTagBank && onTagBank({ rename: { from: bankRename.from, to } });
    setLabels((cur) => cur.map((L) => { const nm = ((typeof L === "string" ? L : L && L.n) || ""); if (nm.toLowerCase() !== bankRename.from.toLowerCase()) return L; return typeof L === "string" ? { n: to, c: bankRename.c } : { ...L, n: to }; }));
    setBankRename(null);
  };
  const destLists = (boardsIndex[destBoard] || {}).lists || [];
  const comments = (card.comments || []);
  // Auto-save: persist an existing card ~0.6s after the last edit, so nobody has
  // to press Save. Skips the first render and new (unsaved) cards.
  const autoSkip = useRef(true);
  useEffect(() => {
    if (isNew || !onPatch) return;
    if (autoSkip.current) { autoSkip.current = false; return; }
    const t = setTimeout(() => {
      if (!name.trim()) return;
      const patch = { fmt: fmt || null, ftc, name: name.trim(), hook: hook.trim() || null, approved, tags: tags.trim() || null, draft: Object.keys(draft).length ? draft : null, draftNotes: Object.keys(draftNotes).length ? draftNotes : null, desc, exampleUrl: exampleUrl.trim() || null, coverUrl: coverUrl.trim() || null, assetUrl: assetUrlState.trim() || null, carouselUrl: carouselUrl.trim() || null, due: due ? due + "T12:00:00.000Z" : null, launchMonth: launchMonth || null, labels, members, cover, links, checklist, attachments, outreachEmail: outreachEmail.trim() || null, emailBody: emailBody === UGC_EMAIL_BODY ? null : emailBody, refExamples: refExamples.map((s) => s.trim()).filter(Boolean).length ? refExamples.map((s) => s.trim()).filter(Boolean) : null, dest };
      // A reel mid-flight (converting/processing) is owned by the server — its pub
      // advances faster than the board's local copy, so saving the whole board here
      // would clobber it back to "scheduled," kill the progress bar, and stall the
      // post. Skip auto-save entirely while in-flight.
      if (pub && (pub.status === "converting" || pub.status === "processing")) return;
      const serverOwned = pub && pub.status === "published";
      if (!serverOwned) { patch.pub = pub || null; patch.done = done; }
      onPatch(patch);
    }, 600);
    return () => clearTimeout(t);
  }, [name, hook, tags, ftc, draft, draftNotes, attachments, desc, exampleUrl, coverUrl, assetUrlState, carouselUrl, due, launchMonth, labels, members, cover, done, links, checklist, pub, outreachEmail, emailBody, refExamples, dest]);
  // While a post is converting/processing, poll the server so the OPEN card
  // reflects progress and flips to Posted (green check) on its own.
  useEffect(() => {
    if (isNew || !pub || (pub.status !== "converting" && pub.status !== "processing")) return;
    const t = setInterval(async () => {
      try {
        const fresh = await (await fetch("/api/data", { cache: "no-store" })).json();
        const cc = (((fresh.boards || {})[boardKey] || {}).cards || []).find((x) => x.id === card.id);
        if (cc && cc.pub) { setPub(cc.pub); if (cc.pub.status === "published") { setDone(true); onPatch && onPatch({ done: true, pub: cc.pub }); } }
      } catch {}
    }, 12000);
    return () => clearInterval(t);
  }, [pub && pub.status, isNew]);
  // Publish now (or resume a Reel that's still processing) — keeps the IG
  // container id so a slow video finishes on the next tap without re-uploading.
  const runPost = async (confirm) => {
    const account = brandAcct || (pub && pub.account) || (pubAccounts && pubAccounts[0] && pubAccounts[0].username);
    if (!account) return;
    if (confirm && !window.confirm('Post "' + name + '" to @' + account + " on Instagram right now?\n\n" + (isReelCard(card.name) ? "Uploads the linked Reel video (auto-converts to H.264 first) + caption — a large video can take a minute or two." : "Posts the last saved cover + caption (the on-screen hook and TikTok hashtags stay off Instagram)."))) return;
    setPostingNow(true);
    try {
      const r = await fetch("/api/data?op=publish_item", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ boardKey, cardId: card.id, account }) });
      const d = await r.json();
      const item = (d.items || [])[0];
      // Re-read the pub the server just saved — it holds the convert/container ids
      // that a partial local update would otherwise wipe via auto-save.
      let sp = null;
      try { const fresh = await (await fetch("/api/data", { cache: "no-store" })).json(); const cc = (((fresh.boards || {})[boardKey] || {}).cards || []).find((x) => x.id === card.id); sp = cc && cc.pub; } catch {}
      if (sp) { setPub(sp); if (sp.status === "published") { setDone(true); onPatch && onPatch({ done: true, pub: sp }); } }
      else if (item && item.ok) { const np = { ...(pub || {}), account, status: "published", mediaId: item.mediaId, publishedAt: item.publishedAt }; setPub(np); setDone(true); onPatch && onPatch({ done: true, pub: np }); }
      else if (item && item.converting) { setPub({ ...(pub || {}), account, status: "converting" }); }
      else if (item && item.processing) { setPub({ ...(pub || {}), account, status: "processing" }); }
      else setPub({ ...(pub || {}), account, status: "failed", error: (item && item.error) || d.error || "no response for this card" });
    } catch (e) { setPub({ ...(pub || {}), account, status: "failed", error: String(e).slice(0, 160) }); }
    setPostingNow(false);
  };
  // The auto-built Links card is a set of doors, nothing more (her rule):
  // just the month's folders as quiet hyperlinks — no cover, members, captions,
  // dates, comments or any other card machinery.
  // Hashtags card: the bank, sorted by niche (her ask Nov 21 2026). It used to
  // pour every tag out as one flat wall; now the niches she writes on the card
  // are the dropdown, and the editing still happens in her own text.
  if (/^hashtags\b/i.test(card.name || "")) return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(26,26,26,0.35)", zIndex: 300, display: "flex", justifyContent: "flex-end" }}>
      <div onClick={(e) => e.stopPropagation()} style={{ width: "min(420px, 86vw)", height: "100dvh", background: c.card, borderLeft: `1px solid ${c.line}`, boxShadow: "-14px 0 34px rgba(26,26,26,0.18)", padding: "26px 26px calc(56px + env(safe-area-inset-bottom, 0px))", overflowY: "auto", boxSizing: "border-box" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 14 }}>
          <div style={{ fontFamily: sans, fontSize: 11, letterSpacing: 2.5, textTransform: "uppercase", color: c.ink }}>Hashtags</div>
          <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 20, color: c.sub, cursor: "pointer" }}>×</button>
        </div>
        <HashtagBankView boardKey={boardKey} desc={desc} setDesc={(d) => { setDesc(d); onPatch && onPatch({ desc: d }); }} />
        {!/#[A-Za-z0-9_]/.test(desc || "") && (
          <div style={{ fontFamily: "Georgia, serif", fontSize: 13.5, lineHeight: 1.65, color: c.ink, whiteSpace: "pre-wrap" }}>{desc || "Nothing here yet."}</div>
        )}
        <button onClick={() => setBankRaw(!bankRaw)}
          style={{ background: "none", border: "none", padding: 0, marginTop: 14, fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: c.sub, cursor: "pointer" }}>
          {bankRaw ? "Hide the text" : "Edit as text"}
        </button>
        {bankRaw && (<>
          <textarea style={{ ...input, resize: "vertical", marginTop: 6 }} rows={10} value={desc} onChange={(e) => setDesc(e.target.value)}
            onBlur={() => { if ((card.desc || "") !== desc) onPatch && onPatch({ desc }); }} />
          <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: 6, lineHeight: 1.5 }}>
            A line that starts with a name and a colon is a niche. Edits save when you click away.
          </div>
        </>)}
        <button onClick={onClose}
          style={{ display: "block", width: "100%", marginTop: 24, background: "transparent", border: `1px solid ${c.line}`, borderRadius: 1, padding: "12px 0", fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
          Close
        </button>
      </div>
    </div>
  );
  // Theme card: bullets, charts, the actual posts behind every stat (captions
  // link to the exact Instagram post), named feedback that re-evaluates the
  // theme, the Sarah -> Kiabeth + Kiaredza review flow, and a swipeable
  // present view (one section at a time, never overwhelming).
  if (/^theme\b/i.test(card.name || "")) { const tCard = themeLive || card; const td = tCard.themeData || null; const lbl = { fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, margin: "18px 0 6px" };
    const meU = (() => { try { return JSON.parse(localStorage.getItem("lh_user") || "null") || {}; } catch { return {}; } })();
    const canApprove = /^owner/i.test(meU.role || "Owner / Admin") || /kiaredza/i.test(meU.name || "");
    const stage = (td && td.stage) || "sarah";
    const ex = (td && td.analytics && td.analytics.examples) || [];
    const exByN = {}; ex.forEach((p2) => { exByN[p2.n] = p2; });
    const bar = (frac) => (
      <div style={{ flex: 1, height: 3, background: c.line, borderRadius: 2, overflow: "hidden" }}>
        <div style={{ width: Math.round(Math.max(0.04, Math.min(1, frac)) * 100) + "%", height: "100%", background: c.ink }} />
      </div>
    );
    // one stat row: label + bar + a quiet "posts" fold with clickable captions
    const statRow = (key, label, frac, value, posts, f) => (
      <div key={key} style={{ marginBottom: 9 }}>
        <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
          <span style={{ fontFamily: sans, fontSize: f(11.5), color: c.ink, flex: 1, minWidth: 0 }}>{label}</span>
          {posts && posts.length > 0 && (
            <button onClick={() => setThemePosts(themePosts === key ? null : key)}
              style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: sans, fontSize: f(9), letterSpacing: 1.5, textTransform: "uppercase", color: c.taupe }}>
              {themePosts === key ? "hide" : "posts"} {themePosts === key ? "—" : "+"}
            </button>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 3 }}>
          {bar(frac)}
          <span style={{ fontFamily: sans, fontSize: f(10), color: c.sub, width: 30, textAlign: "right" }}>{value}</span>
        </div>
        {themePosts === key && posts && posts.length > 0 && (
          <div style={{ margin: "7px 0 4px", borderLeft: `1px solid ${c.line}`, paddingLeft: 10 }}>
            {posts.map((p2, i) => (
              <div key={i} style={{ marginBottom: 7 }}>
                {p2.url ? (
                  <a href={p2.url} target="_blank" rel="noopener noreferrer" style={{ fontFamily: "Georgia, serif", fontSize: f(12), lineHeight: 1.5, color: c.ink, textDecoration: "underline", textDecorationColor: c.line, textUnderlineOffset: 3 }}>
                    {p2.caption}
                  </a>
                ) : (
                  <span style={{ fontFamily: "Georgia, serif", fontSize: f(12), lineHeight: 1.5, color: c.ink }}>{p2.caption}</span>
                )}
                <div style={{ fontFamily: sans, fontSize: f(9.5), color: c.sub, marginTop: 1 }}>
                  {p2.kind}{p2.style ? " · " + (p2.style === "face" ? "face to camera" : p2.style === "broll" ? "b-roll" : "product still") : ""} · {p2.likes} likes · {p2.comments} comments{p2.saved != null ? " · " + p2.saved + " saves" : ""}{p2.reach != null ? " · " + p2.reach + " reach" : ""}{p2.url ? " · opens on Instagram" : ""}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    );
    const refreshCard = async () => {
      const fresh = await (await fetch("/api/data", { cache: "no-store" })).json();
      const nc = (((fresh.boards || {})[boardKey] || {}).cards || []).find((x) => x.id === card.id);
      if (nc) setThemeLive(nc);
    };
    const sendFb = async () => {
      const text = themeFb.trim(); if (!text || themeBusy) return;
      setThemeBusy(true);
      try { await fetch("/api/data?op=sisters_theme_card", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ feedback: text }) }); await refreshCard(); setThemeFb(""); } catch (e) {}
      setThemeBusy(false);
    };
    const approve = async () => {
      if (themeBusy) return; setThemeBusy(true);
      try { await fetch("/api/data?op=sisters_theme_card", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ approve: true }) }); await refreshCard(); } catch (e) {}
      setThemeBusy(false);
    };
    // ── sections (shared by the sheet and the swipeable present view) ──
    const secMade = (f) => (
      <>
        <div style={{ ...lbl, fontSize: f(9) }}>How this theme is made</div>
        {["Every recent post is scored on likes, comments, saves and reach.", "Vision also reads each post: face to camera, b-roll, or product still.", "The strongest topics and styles shape the proposed theme.", "Your feedback re-evaluates the theme immediately; adjustments show in bold with your name.", "It refreshes monthly, then goes to Sarah, then Kiabeth and Kiaredza to approve."].map((t, i) => (
          <div key={i} style={{ fontFamily: "Georgia, serif", fontSize: f(12.5), lineHeight: 1.6, color: c.sub }}>· {t}</div>
        ))}
      </>
    );
    const secNumbers = (f) => td && td.analytics ? (
      <>
        <div style={{ ...lbl, fontSize: f(9) }}>The numbers behind it</div>
        <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
          {[["Posts read", td.analytics.posts], ["Avg likes", td.analytics.avg.likes], ["Avg comments", td.analytics.avg.comments], td.analytics.avg.saved != null ? ["Avg saves", td.analytics.avg.saved] : null].filter(Boolean).map(([k, v]) => (
            <div key={k} style={{ flex: 1, background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: "9px 6px", textAlign: "center" }}>
              <div style={{ fontFamily: sans, fontSize: f(16), color: c.ink }}>{v}</div>
              <div style={{ fontFamily: sans, fontSize: f(8), letterSpacing: 1.2, textTransform: "uppercase", color: c.sub, marginTop: 2 }}>{k}</div>
            </div>
          ))}
        </div>
        {ex.length > 0 && (
          <>
            <button onClick={() => setThemePosts(themePosts === "top" ? null : "top")}
              style={{ background: "none", border: `1px solid ${c.line}`, borderRadius: 1, padding: "8px 12px", cursor: "pointer", fontFamily: sans, fontSize: f(9), letterSpacing: 1.5, textTransform: "uppercase", color: c.sub }}>
              {themePosts === "top" ? "Hide the posts —" : "See the posts behind these numbers +"}
            </button>
            {themePosts === "top" && (
              <div style={{ margin: "8px 0 0", borderLeft: `1px solid ${c.line}`, paddingLeft: 10 }}>
                {ex.map((p2, i) => (
                  <div key={i} style={{ marginBottom: 7 }}>
                    {p2.url ? (
                      <a href={p2.url} target="_blank" rel="noopener noreferrer" style={{ fontFamily: "Georgia, serif", fontSize: f(12), lineHeight: 1.5, color: c.ink, textDecoration: "underline", textDecorationColor: c.line, textUnderlineOffset: 3 }}>{p2.caption}</a>
                    ) : <span style={{ fontFamily: "Georgia, serif", fontSize: f(12), color: c.ink }}>{p2.caption}</span>}
                    <div style={{ fontFamily: sans, fontSize: f(9.5), color: c.sub, marginTop: 1 }}>{p2.kind} · {p2.likes} likes · {p2.comments} comments{p2.reach != null ? " · " + p2.reach + " reach" : ""}</div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </>
    ) : null;
    const secTopics = (f) => td && (td.topTopics || []).length ? (
      <>
        <div style={{ ...lbl, fontSize: f(9) }}>Top-performing topics</div>
        {td.topTopics.map((t, i) => statRow("topic" + i, t.topic, (t.strength || 5) / 10, t.strength, (t.examples || []).map((n) => exByN[n]).filter(Boolean), f))}
      </>
    ) : null;
    const secStyles = (f) => { const st2 = td && td.analytics && td.analytics.styles; if (!st2 || !st2.length) return null; const mx = Math.max(...st2.map((x) => x.avgEngagement || 1)); return (
      <>
        <div style={{ ...lbl, fontSize: f(9) }}>Face to camera vs b-roll · average engagement</div>
        {st2.map((x, i) => statRow("style" + i, x.style + " · " + x.count + " post" + (x.count === 1 ? "" : "s"), (x.avgEngagement || 0) / mx, x.avgEngagement, x.examples || [], f))}
      </>
    ); };
    const secFormats = (f) => { const fm = td && td.analytics && td.analytics.formats; if (!fm || !fm.length) return null; const mx = Math.max(...fm.map((x) => x.avgEngagement || 1)); return (
      <>
        <div style={{ ...lbl, fontSize: f(9) }}>Formats · average engagement</div>
        {fm.map((x, i) => statRow("fmt" + i, x.kind + " · " + x.count, (x.avgEngagement || 0) / mx, x.avgEngagement, x.examples || [], f))}
      </>
    ); };
    const secTheme = (f) => (
      <>
        <div style={{ ...lbl, fontSize: f(9) }}>The proposed theme</div>
        {td ? (
          <>
            <div style={{ fontFamily: sans, fontSize: f(15), letterSpacing: 2.5, textTransform: "uppercase", color: c.ink, margin: "2px 0 8px" }}>{td.theme}</div>
            {(td.why || []).map((w, i) => <div key={i} style={{ fontFamily: "Georgia, serif", fontSize: f(13), lineHeight: 1.65, color: c.ink }}>· {w}</div>)}
            {(td.pillars || []).length > 0 && (
              <>
                <div style={{ fontFamily: sans, fontSize: f(8.5), letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, margin: "12px 0 4px" }}>Pillars</div>
                {td.pillars.map((pl, i) => <div key={i} style={{ fontFamily: "Georgia, serif", fontSize: f(13), lineHeight: 1.7, color: c.ink }}>· {pl}</div>)}
              </>
            )}
            {(td.actions || []).length > 0 && (
              <>
                <div style={{ fontFamily: sans, fontSize: f(8.5), letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, margin: "12px 0 4px" }}>To discuss</div>
                {td.actions.map((a, i) => <div key={i} style={{ fontFamily: "Georgia, serif", fontSize: f(13), lineHeight: 1.7, color: c.ink }}>· {a}</div>)}
              </>
            )}
            {td.formatMix && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: f(12.5), lineHeight: 1.6, color: c.sub, marginTop: 10 }}>{td.formatMix}</div>}
          </>
        ) : (
          <div style={{ fontFamily: "Georgia, serif", fontSize: f(13.5), lineHeight: 1.65, color: c.ink, whiteSpace: "pre-wrap" }}>{tCard.desc || "Nothing here yet."}</div>
        )}
      </>
    );
    const secAdjust = (f) => td && (td.adjustments || []).length ? (
      <>
        <div style={{ ...lbl, fontSize: f(9) }}>Adjusted for the team</div>
        {td.adjustments.map((a, i) => (
          <div key={i} style={{ fontFamily: "Georgia, serif", fontSize: f(13.5), lineHeight: 1.65, color: "#000000", fontWeight: 700, marginBottom: 6 }}>
            {a.note} <span style={{ fontFamily: sans, fontSize: f(10), letterSpacing: 1.5, textTransform: "uppercase", color: c.taupe, fontWeight: 400 }}>— {a.by}</span>
          </div>
        ))}
      </>
    ) : null;
    const sections = [
      { id: "made", label: "How it works", render: secMade },
      td && td.analytics ? { id: "numbers", label: "The numbers", render: secNumbers } : null,
      td && (td.topTopics || []).length ? { id: "topics", label: "Topics", render: secTopics } : null,
      td && td.analytics && (td.analytics.styles || []).length ? { id: "styles", label: "Face vs b-roll", render: secStyles } : null,
      td && td.analytics && (td.analytics.formats || []).length ? { id: "formats", label: "Formats", render: secFormats } : null,
      { id: "theme", label: "The theme", render: secTheme },
      td && (td.adjustments || []).length ? { id: "adjust", label: "Adjustments", render: secAdjust } : null,
    ].filter(Boolean);
    const pageI = Math.min(themePage, sections.length - 1);
    return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(26,26,26,0.35)", zIndex: 300, display: "flex", justifyContent: "flex-end" }}>
      <div onClick={(e) => e.stopPropagation()} style={{ width: "min(460px, 86vw)", height: "100dvh", background: c.card, borderLeft: `1px solid ${c.line}`, boxShadow: "-14px 0 34px rgba(26,26,26,0.18)", padding: "26px 26px calc(56px + env(safe-area-inset-bottom, 0px))", overflowY: "auto", boxSizing: "border-box" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
          <div style={{ fontFamily: sans, fontSize: 11, letterSpacing: 2.5, textTransform: "uppercase", color: c.ink }}>{(tCard.name || "Theme").replace(/\s*\(proposed\)\s*$/i, "")}</div>
          <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 20, color: c.sub, cursor: "pointer" }}>×</button>
        </div>
        <div style={{ display: "flex", gap: 6, alignItems: "center", marginTop: 8, flexWrap: "wrap" }}>
          {stage !== "approved" && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: 5, background: "#FFFFFF", border: "1px solid #1A1A1A", borderRadius: 1, padding: "5px 10px", fontFamily: sans, fontSize: 8.5, letterSpacing: 1.5, textTransform: "uppercase", color: "#1A1A1A" }}>
              <span style={{ width: 7, height: 7, background: "#1A1A1A", display: "inline-block" }} />
              {stage === "sarah" ? "Sarah · ready for review" : "Kiabeth + Kiaredza · ready for review"}
            </span>
          )}
          {stage === "approved" && <span style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 1.5, textTransform: "uppercase", color: c.green }}>Approved</span>}
          <button onClick={() => { setThemePage(0); setThemeFull(true); }}
            style={{ marginLeft: "auto", display: "inline-flex", alignItems: "center", gap: 6, background: c.ink, border: "none", borderRadius: 1, padding: "6px 12px", fontFamily: sans, fontSize: 8.5, letterSpacing: 1.5, textTransform: "uppercase", color: c.bg, cursor: "pointer" }}>
            <span style={{ fontFamily: "Georgia, serif", fontSize: 13 }}>⤢</span> Present
          </button>
        </div>
        {sections.map((sec) => <div key={sec.id}>{sec.render((x) => x)}</div>)}
        <div style={lbl}>Feedback</div>
        {(tCard.comments || []).filter((cm) => cm.text).map((cm) => (
          <div key={cm.id} style={{ marginBottom: 10 }}>
            <div style={{ fontFamily: "Georgia, serif", fontSize: 13, lineHeight: 1.55, color: c.ink }}>
              <span style={{ fontFamily: sans, fontSize: 12, fontWeight: 600, color: c.ink }}>{cm.by}</span>{"  "}{cm.text}
            </div>
            {cm.at && <div style={{ fontFamily: sans, fontSize: 9, color: c.sub, marginTop: 1 }}>{new Date(cm.at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</div>}
          </div>
        ))}
        <textarea rows={3} value={themeFb} onChange={(e) => setThemeFb(e.target.value)} placeholder="Your take on the theme. The system reads it and re-evaluates immediately."
          style={{ width: "100%", boxSizing: "border-box", background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: "10px 12px", fontFamily: "Georgia, serif", fontSize: 13, lineHeight: 1.5, color: c.ink, outline: "none", resize: "vertical" }} />
        <button onClick={sendFb} disabled={themeBusy || !themeFb.trim()}
          style={{ display: "block", width: "100%", marginTop: 8, background: themeBusy || !themeFb.trim() ? "transparent" : c.ink, border: `1px solid ${themeBusy || !themeFb.trim() ? c.line : c.ink}`, borderRadius: 1, padding: "12px 0", fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase", color: themeBusy || !themeFb.trim() ? c.sub : c.bg, cursor: themeBusy ? "default" : "pointer" }}>
          {themeBusy ? "Re-evaluating the theme…" : "Send — the theme re-evaluates itself"}
        </button>
        {canApprove && stage !== "approved" && (
          <button onClick={approve} disabled={themeBusy}
            style={{ display: "block", width: "100%", marginTop: 8, background: "transparent", border: `1px solid ${c.green}`, borderRadius: 1, padding: "12px 0", fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase", color: c.green, cursor: "pointer" }}>
            Approve — this becomes the month's theme
          </button>
        )}
        <button onClick={onClose}
          style={{ display: "block", width: "100%", marginTop: 10, background: "transparent", border: `1px solid ${c.line}`, borderRadius: 1, padding: "12px 0", fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
          Close
        </button>
      </div>
      {themeFull && (() => { const goSec = (d) => { setThemePosts(null); setThemePage((p) => (p + d + sections.length) % sections.length); }; return (
        <div onClick={(e) => e.stopPropagation()} style={{ position: "fixed", inset: 0, zIndex: 400, background: "#FBFAF7", display: "flex", flexDirection: "column" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "22px 34px 0", maxWidth: 940, margin: "0 auto", width: "100%", boxSizing: "border-box" }}>
            <div style={{ fontFamily: sans, fontSize: 13, letterSpacing: 3, textTransform: "uppercase", color: c.ink }}>{(tCard.name || "Theme").replace(/\s*\(proposed\)\s*$/i, "")}</div>
            <button onClick={() => setThemeFull(false)} style={{ background: "none", border: `1px solid ${c.line}`, borderRadius: 2, width: 36, height: 36, fontSize: 17, color: c.sub, cursor: "pointer" }}>×</button>
          </div>
          <div style={{ textAlign: "center", fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase", color: c.taupe, marginTop: 10 }}>{sections[pageI].label} · {pageI + 1} of {sections.length}</div>
          <div style={{ flex: 1, overflowY: "auto", width: "100%" }}
            onTouchStart={(e) => { window.__thx = e.touches[0].clientX; }}
            onTouchEnd={(e) => { if (window.__thx == null) return; const dx = e.changedTouches[0].clientX - window.__thx; window.__thx = null; if (Math.abs(dx) > 55) goSec(dx < 0 ? 1 : -1); }}>
            <div style={{ maxWidth: 860, margin: "0 auto", padding: "8px 74px 60px" }}>
              {sections[pageI].render((x) => Math.round(x * 1.35))}
            </div>
          </div>
          <button onClick={() => goSec(-1)} style={{ position: "absolute", left: 16, top: "50%", transform: "translateY(-50%)", width: 44, height: 44, borderRadius: 22, border: "1px solid rgba(143,134,118,0.5)", background: "rgba(255,255,255,0.94)", color: "#1A1A1A", fontFamily: "Georgia, serif", fontSize: 24, cursor: "pointer", boxShadow: "0 2px 8px rgba(0,0,0,0.14)" }}>‹</button>
          <button onClick={() => goSec(1)} style={{ position: "absolute", right: 16, top: "50%", transform: "translateY(-50%)", width: 44, height: 44, borderRadius: 22, border: "1px solid rgba(143,134,118,0.5)", background: "rgba(255,255,255,0.94)", color: "#1A1A1A", fontFamily: "Georgia, serif", fontSize: 24, cursor: "pointer", boxShadow: "0 2px 8px rgba(0,0,0,0.14)" }}>›</button>
          <div style={{ display: "flex", justifyContent: "center", gap: 7, padding: "0 0 22px" }}>
            {sections.map((sec, i) => <span key={sec.id} onClick={() => { setThemePosts(null); setThemePage(i); }} style={{ width: 6, height: 6, borderRadius: 3, background: i === pageI ? c.ink : c.line, cursor: "pointer" }} />)}
          </div>
        </div>
      ); })()}
    </div>
  ); }
  if (/^links\b/i.test(card.name || "")) return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(26,26,26,0.35)", zIndex: 300, display: "flex", justifyContent: "flex-end" }}>
      <div onClick={(e) => e.stopPropagation()} style={{ width: "min(400px, 86vw)", height: "100dvh", background: c.card, borderLeft: `1px solid ${c.line}`, boxShadow: "-14px 0 34px rgba(26,26,26,0.18)", padding: "26px 26px calc(56px + env(safe-area-inset-bottom, 0px))", overflowY: "auto", boxSizing: "border-box" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", marginBottom: 4 }}>
          <div style={{ fontFamily: sans, fontSize: 11, letterSpacing: 2.5, textTransform: "uppercase", color: c.ink }}>Links</div>
          <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 20, color: c.sub, cursor: "pointer" }}>×</button>
        </div>
        {card.desc && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 12, color: c.sub, marginBottom: 16 }}>{card.desc}</div>}
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {(() => {
            // "<Month> folder" opens a group; "<Month> → X" and "Courtney <Month>"
            // nest under it as sub folders — the flat list read as a mess.
            const groups = [], rest = [];
            for (const L of (card.links || [])) {
              const lb = L.n || L.label || "";
              const mHead = /^(.+?) folder$/i.exec(lb);
              if (mHead) { groups.push({ name: mHead[1], head: L, subs: [] }); continue; }
              const mSub = /^(.+?)\s*→\s*(.+)$/.exec(lb);
              const mC = /^courtney\s+(.+)$/i.exec(lb);
              // any "Courtney …" link belongs to the month group even when the
              // suffix isn't the month name ("Courtney drafted")
              const g = mSub ? groups.find((g0) => g0.name.toLowerCase() === mSub[1].toLowerCase()) : mC ? (groups.find((g0) => g0.name.toLowerCase() === mC[1].toLowerCase()) || groups[0]) : null;
              if (g) { g.subs.push({ ...L, short: mSub ? mSub[2] : (groups.some((g0) => g0.name.toLowerCase() === (mC[1] || "").toLowerCase()) ? "Courtney" : lb) }); continue; }
              rest.push(L);
            }
            const row = (L, label, small) => (
              <a key={L.id || label} href={L.u || L.url} target="_blank" rel="noopener noreferrer"
                style={{ display: "flex", alignItems: "center", gap: 10, background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: small ? "9px 12px" : "12px 14px", textDecoration: "none" }}>
                <span style={{ flex: 1, fontFamily: sans, fontSize: small ? 12 : 12.5, color: c.ink }}>{label}</span>
                <span style={{ fontFamily: "Georgia, serif", fontSize: 13, color: c.taupe }}>›</span>
              </a>
            );
            return (
              <>
                {groups.map((g) => (
                  <div key={g.name}>
                    <a href={g.head.u || g.head.url} target="_blank" rel="noopener noreferrer"
                      style={{ display: "flex", alignItems: "center", gap: 10, background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: "12px 14px", textDecoration: "none" }}>
                      <span style={{ flex: 1, fontFamily: sans, fontSize: 10.5, letterSpacing: 2, textTransform: "uppercase", color: c.ink }}>{g.name}</span>
                      <span style={{ fontFamily: "Georgia, serif", fontSize: 13, color: c.taupe }}>›</span>
                    </a>
                    {g.subs.length > 0 && (
                      <div style={{ marginLeft: 13, borderLeft: `1px solid ${c.line}`, paddingLeft: 10, display: "flex", flexDirection: "column", gap: 5, marginTop: 5, marginBottom: 2 }}>
                        {g.subs.map((sub) => row(sub, sub.short, true))}
                      </div>
                    )}
                  </div>
                ))}
                {rest.map((L) => row(L, L.n || L.label))}
              </>
            );
          })()}
          {!(card.links || []).length && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 12, color: c.sub }}>The month's folders appear here on the next automatic refresh.</div>}
        </div>
        <button onClick={onClose}
          style={{ display: "block", width: "100%", marginTop: 24, background: "transparent", border: `1px solid ${c.line}`, borderRadius: 1, padding: "12px 0", fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
          Close
        </button>
      </div>
    </div>
  );
  return (
    <div onClick={onClose} style={{ position: "fixed", inset: 0, background: "rgba(26,26,26,0.35)", zIndex: 300, display: "flex", justifyContent: "flex-end" }}>
      {/* 100dvh, not 100% — Safari's 100% includes the strip under its bottom
          toolbar, which is exactly where the Add card button sat: painted but
          untappable, with no way to scroll it into reach. dvh tracks the
          VISIBLE viewport. The extra bottom padding keeps the last button clear
          of the home-indicator area once you do scroll down. */}
      <div onClick={(e) => e.stopPropagation()} style={{ width: "min(460px, 86vw)", height: "100dvh", background: c.card, borderLeft: `1px solid ${c.line}`, boxShadow: "-14px 0 34px rgba(26,26,26,0.18)", padding: "24px 26px calc(56px + env(safe-area-inset-bottom, 0px))", overflowY: "auto", boxSizing: "border-box", WebkitOverflowScrolling: "touch" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
          <div style={{ fontFamily: sans, fontSize: 18, fontWeight: 300, color: c.ink }}>{isNew ? "New card" : "Card"}</div>
          <button onClick={onClose} style={{ background: "none", border: "none", fontSize: 20, color: c.sub, cursor: "pointer" }}>×</button>
        </div>
        {/* Present mode from inside the card: any card carrying page/image
            attachments (the Strategy Outline, the Grid card) opens full-screen,
            swipeable, ESC to leave — the same viewer as the ⤢ on the board tile. */}
        {(() => { const att = (attachments || []).filter((a) => a && a.url && /^image\//.test(a.type || "")); const pres = att.length ? att : (cover ? [{ url: cover, name: card.name }] : []); if (!pres.length) return null; return (
          <>
            <button onClick={() => { setPresentIdx(0); setPresenting(true); }}
              style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 12, width: "100%", background: c.ink, border: "none", borderRadius: 1, padding: "12px 14px", cursor: "pointer", color: c.bg, fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase" }}>
              <span style={{ fontFamily: "Georgia, serif", fontSize: 16, lineHeight: "16px" }}>⤢</span> {att.length > 1 ? "Present · " + att.length + " pages" : "Enlarge"} <span style={{ marginLeft: "auto", opacity: 0.7, letterSpacing: 1 }}>full screen</span>
            </button>
            {presenting && <PresentOverlay images={pres} index={Math.min(presentIdx, pres.length - 1)} setIndex={setPresentIdx} onClose={() => setPresenting(false)} alt={name} />}
          </>
        ); })()}

        <button onClick={() => setDone(!done)}
          style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 12, background: "transparent", border: `1px solid ${done ? c.green : c.line}`, borderRadius: 1, padding: "8px 12px", cursor: "pointer" }}>
          <span style={{ width: 15, height: 15, borderRadius: "50%", border: `1.5px solid ${done ? c.green : c.line}`, background: done ? c.green : "transparent", color: c.bg, fontSize: 9, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>{done ? "✓" : ""}</span>
          <span style={{ fontFamily: sans, fontSize: 10, letterSpacing: 1.5, textTransform: "uppercase", color: done ? c.green : c.sub }}>{done ? "Done — posted" : "Mark as done"}</span>
        </button>

        {/* members — surfaced up top so tagging someone is the first thing you see */}
        <div style={label}>Tag a team member</div>
        <div style={{ display: "flex", gap: 5, flexWrap: "wrap", marginBottom: 6 }}>
          {members.map((m) => (
            <span key={m} style={{ display: "inline-flex", alignItems: "center", gap: 6, border: `1px solid ${c.line}`, borderRadius: 1, background: c.bg, padding: "4px 8px", fontFamily: sans, fontSize: 11, color: c.ink }}>
              <span style={{ width: 16, height: 16, borderRadius: "50%", border: `1px solid ${c.taupe}`, color: c.taupe, fontSize: 7.5, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>{initials(m)}</span>
              {m}
              <button onClick={() => setMembers(members.filter((x) => x !== m))} style={{ background: "none", border: "none", color: c.sub, cursor: "pointer", padding: 0, fontSize: 12 }}>×</button>
            </span>
          ))}
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <select style={{ ...input, color: c.sub, flex: 1 }} value=""
            onChange={(e) => { if (e.target.value === "__custom") { const v = prompt("Name to tag"); if (v && v.trim()) addMember(v); } else if (e.target.value) addMember(e.target.value); }}>
            <option value="">+ Assign a team member…</option>
            {memberPool.filter((m) => !members.includes(m)).map((m) => <option key={m} value={m}>{m}</option>)}
            <option value="__custom">Someone not on the roster…</option>
          </select>
          {me && !members.includes(me) && (
            <button onClick={() => addMember(me)} title="Add yourself to this card"
              style={{ border: `1px solid ${c.line}`, background: "transparent", borderRadius: 1, padding: "0 12px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.ink, cursor: "pointer" }}>⊕ Join</button>
          )}
        </div>

        {/* 3 videos we loved — shows on BOTH PR and UGC cards. On UGC they append
            to the outreach email; on PR they're just reference picks (the PR lead
            has their own messaging, so no email/DM automation on PR). */}
        {isPrUgc && (
          <div style={{ border: `1px solid ${c.line}`, borderRadius: 2, background: c.bg, padding: "12px 14px", marginTop: 14 }}>
            <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 6 }}>3 videos we loved</div>
            {[0, 1, 2].map((i) => (
              <input key={i} value={refExamples[i]} onChange={(e) => setRefExamples(refExamples.map((v, j) => (j === i ? e.target.value : v)))} placeholder={"Example video " + (i + 1) + " — link from their account"} style={{ ...input, marginBottom: 5, fontSize: 11 }} />
            ))}
            <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10, color: c.sub, marginTop: 2 }}>
              {isOutreach ? "Appended to the outreach email as inspiration — with a note to keep their natural style." : "Reference picks — examples of the feel we love from their content."}
            </div>
          </div>
        )}

        {isOutreach && (
          <div style={{ border: `1px solid ${c.line}`, borderRadius: 2, background: c.bg, padding: "12px 14px", marginTop: 14 }}>
            <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 8 }}>Creator outreach</div>
            <div style={{ fontFamily: sans, fontSize: 11, color: c.sub, marginBottom: 6, whiteSpace: "pre-wrap", lineHeight: 1.5, background: c.card, border: `1px solid ${c.line}`, borderRadius: 2, padding: "8px 10px", maxHeight: 104, overflowY: "auto" }}>{UGC_DM_SCRIPT}</div>
            <button onClick={async () => { try { await navigator.clipboard.writeText(UGC_DM_SCRIPT); setDmCopied(true); setTimeout(() => setDmCopied(false), 1800); } catch {} const u = (exampleUrl || "").trim() || (links[0] && links[0].url); if (u) window.open(u, "_blank", "noopener"); }}
              style={{ width: "100%", background: c.ink, color: c.bg, border: "none", borderRadius: 1, padding: "9px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", cursor: "pointer", marginBottom: 14 }}>
              {dmCopied ? "✓ DM copied — opening profile…" : "Copy DM & open profile"}</button>
            <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, marginBottom: 4 }}>Follow-up email · from {UGC_EMAIL_FROM}</div>
            <input value={outreachEmail} onChange={(e) => setOutreachEmail(e.target.value)} placeholder="creator's email (once they reply)" style={{ ...input, marginBottom: 6 }} />
            <div style={{ fontFamily: sans, fontSize: 10, color: c.sub, marginBottom: 4 }}>Subject: {UGC_EMAIL_SUBJECT}</div>
            <textarea value={emailBody} onChange={(e) => setEmailBody(e.target.value)} rows={7} style={{ ...input, fontFamily: sans, fontSize: 11, lineHeight: 1.5, resize: "vertical" }} />
            <a href={UGC_BRIEF_PDF} target="_blank" rel="noopener noreferrer" style={{ display: "inline-block", margin: "6px 0", fontFamily: sans, fontSize: 10, color: c.taupe, textDecoration: "none", border: `1px solid ${c.line}`, borderRadius: 4, padding: "4px 9px" }}>Lavalle Haus — Creator Brief.pdf</a>
            <div style={{ fontFamily: sans, fontSize: 10, color: c.sub, marginTop: 4 }}>The 3 videos above are appended automatically.</div>
            <button disabled={!outreachEmail.trim() || emailState === "sending"} onClick={async () => {
              setEmailState("sending");
              try {
                const r = await fetch("/api/data?op=send_outreach_email", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ to: outreachEmail.trim(), subject: UGC_EMAIL_SUBJECT, body: composeOutreachEmail(emailBody, refExamples), cardId: card.id }) });
                const d = await r.json();
                setEmailState(d.ok ? "sent" : ("err:" + (d.error || "failed")));
              } catch (e) { setEmailState("err:" + String(e).slice(0, 80)); }
            }} style={{ display: "block", width: "100%", background: outreachEmail.trim() ? c.green : c.line, color: "#fff", border: "none", borderRadius: 1, padding: "9px 0", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", cursor: outreachEmail.trim() ? "pointer" : "default", marginTop: 8 }}>
              {emailState === "sending" ? "Sending…" : emailState === "sent" ? "✓ Sent with brief attached" : "Send from " + UGC_EMAIL_FROM}</button>
            {emailState.startsWith("err:") && <div style={{ fontFamily: sans, fontSize: 10, color: c.red, marginTop: 6 }}>{emailState.slice(4)}</div>}
            <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10, color: c.sub, marginTop: 6 }}>Sending goes live once {UGC_EMAIL_FROM} is verified in Resend.</div>
          </div>
        )}

        <div style={label}>Cover photo</div>
        {cover && (
          <div style={{ position: "relative", marginBottom: 6 }}>
            <img ref={coverImgRef} src={cover} alt="" style={{ display: "block", width: "100%", height: "auto", maxHeight: 320, objectFit: "contain", background: c.bg, borderRadius: 1, border: `1px solid ${c.line}` }} />
            {/* an opened grid card is still a grid: tap a photo for that post */}
            {onOpenCard && <GridTaps hostRef={coverImgRef} map={(attachments.find((a) => a && typeof a === "object" && a.url === cover) || {}).grid || null} fit="contain" onOpen={onOpenCard} />}
            {/* the same ⤢ she knows from the board tiles, inside the opened card too */}
            <button aria-label="enlarge" title="Enlarge"
              onClick={() => { const att = (attachments || []).filter((a) => a && a.url && /^image\//.test(a.type || "")); const idx = att.findIndex((a) => a.url === cover); setPresentIdx(idx >= 0 ? idx : 0); setPresenting(true); }}
              style={{ position: "absolute", bottom: 8, right: 8, width: 30, height: 30, border: "1px solid rgba(143,134,118,0.55)", background: "rgba(255,255,255,0.94)", color: "#1A1A1A", fontFamily: "Georgia, serif", fontSize: 16, lineHeight: "28px", cursor: "pointer", borderRadius: 2, padding: 0, boxShadow: "0 1px 5px rgba(0,0,0,0.16)" }}>⤢</button>
          </div>
        )}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <label style={{ border: `1px solid ${c.line}`, borderRadius: 1, padding: "7px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
            Upload
            <input type="file" accept="image/*" style={{ display: "none" }} onChange={(e) => { const f = e.target.files && e.target.files[0]; if (f) fileToCover(f, applyCover); }} />
          </label>
          {cover && (
            <SaveImageButton url={cover} filename={(card.name || "cover").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() + ".jpg"} label="⤓ Download"
              style={{ border: `1px solid ${c.line}`, borderRadius: 1, padding: "7px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.sub }} />
          )}
          {cover && boardKey && (
            <SaveImageButton url={"/api/data?op=cover_download&board=" + encodeURIComponent(boardKey) + "&card=" + encodeURIComponent(card.id)}
              filename={(card.name || "cover").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() + "-original.jpg"} label="⤓ Original (Drive)"
              style={{ border: `1px solid ${c.line}`, borderRadius: 1, padding: "7px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.sub }} />
          )}
          {cover && <button onClick={() => applyCover(null)} style={{ border: `1px solid ${c.line}`, background: "transparent", borderRadius: 1, padding: "7px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.red, cursor: "pointer" }}>Remove</button>}
        </div>

        {/* Card photos — up to 5 (an Instagram carousel's worth). First one
            doubles as the cover unless she taps a different one. */}
        {(() => { const files = attachments.filter((a) => a && typeof a === "object" && a.url && !/^image\//.test(a.type || "")); return files.length > 0 && (
          <div style={{ marginBottom: 12 }}>
            <div style={label}>Files</div>
            {files.map((a, i) => (
              <a key={i} href={a.url} target="_blank" rel="noopener noreferrer"
                style={{ display: "flex", alignItems: "center", gap: 10, border: `1px solid ${c.line}`, borderRadius: 1, padding: "10px 12px", marginBottom: 6, textDecoration: "none", background: c.bg }}>
                <span style={{ fontFamily: "Georgia, serif", fontSize: 13, color: c.taupe }}>{/pdf/i.test(a.type || "") ? "⎙" : "↗︎"}</span>
                <span style={{ fontFamily: sans, fontSize: 12, color: c.ink, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{a.name || a.url}</span>
                <span style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub }}>Open</span>
              </a>
            ))}
          </div>
        ); })()}
        <div style={label}>Photos ({attachments.filter((a) => !(a && typeof a === "object" && a.url && !/^image\//.test(a.type || ""))).length}/5) — tap one to set as cover</div>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 5, marginBottom: 10 }}>
          {attachments.map((a, i) => { const u = a && typeof a === "object" ? a.url : a; if (a && typeof a === "object" && a.url && !/^image\//.test(a.type || "")) return null; return (
            <div key={i} style={{ position: "relative" }}>
              <img src={u} alt="" onClick={() => applyCover(u)}
                style={{ width: "100%", height: 64, objectFit: "cover", borderRadius: 1, cursor: "pointer", border: cover === u ? `2px solid ${c.ink}` : `1px solid ${c.line}` }} />
              <button onClick={() => setAttachments(attachments.filter((_, j) => j !== i))} title="Remove photo"
                style={{ position: "absolute", top: -6, right: -6, width: 18, height: 18, borderRadius: 9, border: `1px solid ${c.line}`, background: "#fff", color: c.sub, fontSize: 11, lineHeight: 1, cursor: "pointer", padding: 0 }}>×</button>
            </div>
          ); })}
          {attachments.filter((a) => !(a && typeof a === "object" && a.url && !/^image\//.test(a.type || ""))).length < 5 && (
            <label style={{ height: 64, border: `1px dashed ${c.line}`, borderRadius: 1, display: "flex", alignItems: "center", justifyContent: "center", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
              ⇪ Add
              <input type="file" accept="image/*" multiple style={{ display: "none" }} onChange={(e) => {
                const files = [...(e.target.files || [])].slice(0, 5 - attachments.length);
                files.forEach((f) => fileToCover(f, (u) => setAttachments((cur) => {
                  if (cur.length >= 5) return cur;
                  const next = [...cur, u];
                  if (!cover && next.length === 1) applyCover(u); // first photo becomes the cover
                  return next;
                })));
                e.target.value = "";
              }} />
            </label>
          )}
        </div>

        <div style={label}>Title</div>
        <input style={input} value={name} onChange={(e) => setName(e.target.value)} autoFocus={isNew} />
        {/* SARAH'S NOTES — a proposed rewrite, sitting above Pre-production so
            it can't be missed. Nothing here is live until Accept is pressed. */}
        {ftcProp && (
          <div style={{ border: `1px solid #E8DFD0`, background: "#FBF7F0", borderRadius: 2, padding: 12, marginBottom: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
              <span style={{ fontFamily: sans, fontSize: 9.5, letterSpacing: 2, textTransform: "uppercase", color: c.ink }}>Sarah's notes — proposed rewrite</span>
              {ftcProp.sheetUrl && (
                <a href={ftcProp.sheetUrl} target="_blank" rel="noopener noreferrer" style={{ marginLeft: "auto", fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: c.sub }}>her row in the sheet ↗</a>
              )}
            </div>
            {(ftcProp.notes || []).map((n, i) => (
              <div key={i} style={{ fontFamily: sans, fontSize: 11.5, color: c.sub, marginBottom: 4 }}>
                <span style={{ fontSize: 9.5, letterSpacing: 1, textTransform: "uppercase" }}>{n.by} · {n.field}</span>
                <div style={{ color: c.ink, whiteSpace: "pre-wrap" }}>{n.text}</div>
              </div>
            ))}
            {Object.entries(ftcProp.changes || {}).map(([k, v]) => (
              <div key={k} style={{ borderTop: `1px solid #E8DFD0`, paddingTop: 8, marginTop: 8 }}>
                <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, marginBottom: 3 }}>{FTC_LABELS[k] || k}</div>
                {v.from ? <div style={{ fontFamily: "Georgia, serif", fontSize: 12, color: c.sub, textDecoration: "line-through", marginBottom: 2 }}>{v.from}</div> : null}
                <div style={{ fontFamily: "Georgia, serif", fontSize: 12.5, color: c.ink }}>{v.to}</div>
                {v.why ? <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: c.sub, marginTop: 2 }}>{v.why}</div> : null}
              </div>
            ))}
            {(ftcProp.directions || []).length > 0 && (
              <div style={{ borderTop: `1px solid #E8DFD0`, paddingTop: 8, marginTop: 8 }}>
                <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, marginBottom: 3 }}>Filming directions — not a copy change</div>
                {ftcProp.directions.map((d, i) => (
                  <div key={i} style={{ fontFamily: "Georgia, serif", fontSize: 12, color: c.ink }}>· {d.note}</div>
                ))}
              </div>
            )}
            <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
              <button disabled={ftcBusy || !Object.keys(ftcProp.changes || {}).length} onClick={() => ftcResolve(true)}
                style={{ border: `1px solid ${c.ink}`, background: c.ink, color: "#fff", borderRadius: 1, padding: "6px 14px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer" }}>Accept rewrite</button>
              <button disabled={ftcBusy} onClick={() => ftcResolve(false)}
                style={{ border: `1px solid ${c.line}`, background: "transparent", color: c.ink, borderRadius: 1, padding: "6px 14px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer" }}>Keep mine</button>
            </div>
          </div>
        )}
        {/* PRE-PRODUCTION — example video + rough draft, collapsed at the top
            (her ask, Sep 7: it's the first step of creating a card, tucked
            behind a clearly named dropdown) */}
        {!opsMode && (<>
        <button onClick={() => setPrePro(!prePro)}
          style={{ display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left", border: `1px solid ${c.line}`, background: prePro ? c.bg : "transparent", borderRadius: 2, padding: "10px 12px", fontFamily: sans, fontSize: 9.5, letterSpacing: 2, textTransform: "uppercase", color: c.ink, cursor: "pointer", marginBottom: 10 }}>
          <span style={{ fontSize: 10 }}>{prePro ? "▾" : "▸"}</span> Pre-production — example video{ftc ? " + rough draft" : ""}
          {(exampleUrl.trim() || Object.keys(draft).length > 0) && (
            <span style={{ marginLeft: "auto", color: c.sub, textTransform: "none", letterSpacing: 0, fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5 }}>
              {exampleUrl.trim() && ftc && Object.keys(draft).length ? "video + draft" : exampleUrl.trim() ? "video linked" : ftc ? "draft started" : ""}
            </span>
          )}
        </button>
        {prePro && (<>
        <div style={label}>What this one is</div>
        <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
          {[["Example video only", false], ["FTC — one of us to camera", true]].map(([t, v]) => (
            <button key={t} onClick={() => setFtc(v)}
              style={{ flex: 1, border: `1px solid ${ftc === v ? c.ink : c.line}`, background: ftc === v ? c.ink : "transparent", color: ftc === v ? c.bg : c.sub, borderRadius: 1, padding: "9px 0", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer" }}>{t}</button>
          ))}
        </div>
        {!ftc && Object.keys(draft).length > 0 && (
          <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: -4, marginBottom: 10 }}>
            A rough draft is saved on this card. It stays put — switch to FTC to see it again.
          </div>
        )}
        <div style={label}>Example video</div>
        {!exampleUrl.trim() && !exEdit ? (
          <button onClick={() => setExEdit(true)}
            style={{ width: "100%", border: `1px dashed ${c.line}`, background: "transparent", borderRadius: 1, padding: "10px 0", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.sub, cursor: "pointer", marginBottom: 10 }}>
            + Attach example video
          </button>
        ) : (
          <div style={{ display: "flex", gap: 6 }}>
            <input autoFocus={exEdit} style={{ ...input, flex: 1 }} placeholder="https://www.tiktok.com/…" value={exampleUrl} onChange={(e) => setExampleUrl(e.target.value)} />
            {exampleUrl.trim() && (
              <a href={exampleUrl.trim()} target="_blank" rel="noopener noreferrer"
                style={{ display: "inline-flex", alignItems: "center", border: `1px solid ${c.line}`, borderRadius: 1, padding: "0 14px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.ink, textDecoration: "none", background: c.bg }}>▷ Open</a>
            )}
          </div>
        )}
        {/* The script this draft came from — Sarah's sheet row, one click away
            from the beats it feeds, which is where she asked for it. */}
        {card.ftcRow && (
          <div style={{ marginBottom: 10 }}>
            <a href={card.ftcRow} target="_blank" rel="noopener noreferrer"
              style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: c.sub }}>Script row in Sarah's sheet ↗</a>
          </div>
        )}
        {/* Rough draft — the beat sheet Kiabeth writes off the example video so
            the copy editor can see the intent before writing the real caption.
            Each beat carries its own comment thread, Google-Docs style. */}
        {ftc && (<>
        <div style={label}>Rough draft</div>
        <div style={{ border: `1px solid ${c.line}`, borderRadius: 2, padding: 10, marginBottom: 10, background: c.bg }}>
          {draftBeats.map((beat) => {
            const notes = (draftNotes[beat.key] || []).filter((n) => showResolved || !n.resolved);
            const openCount = (draftNotes[beat.key] || []).filter((n) => !n.resolved).length;
            return (
              <div key={beat.key} style={{ marginBottom: 10 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 3 }}>
                  <span style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub }}>{beat.label}</span>
                  <button onClick={() => setNoteOn(noteOn === beat.key ? null : beat.key)}
                    style={{ border: "none", background: "transparent", padding: 0, cursor: "pointer", fontFamily: sans, fontSize: 10, color: openCount ? c.taupe : c.line }}
                    title="Comment on this section">✎{openCount ? " " + openCount : ""}</button>
                  {beat.key === "point3" && !draft.point3 && (
                    <span style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10, color: c.line }}>optional</span>
                  )}
                </div>
                <textarea rows={beat.key === "intro" || beat.key === "close" ? 2 : 2}
                  style={{ ...input, resize: "vertical", marginBottom: 4 }}
                  placeholder={beat.hint}
                  value={draft[beat.key] || ""}
                  onChange={(e) => setDraft({ ...draft, [beat.key]: e.target.value })} />
                {notes.map((n) => (
                  <div key={n.id} style={{ display: "flex", gap: 6, alignItems: "flex-start", background: n.resolved ? "transparent" : "#FBF7F0", border: `1px solid ${n.resolved ? c.line : "#E8DFD0"}`, borderRadius: 2, padding: "6px 8px", marginBottom: 4, opacity: n.resolved ? 0.55 : 1 }}>
                    <div style={{ flex: 1 }}>
                      <div style={{ fontFamily: sans, fontSize: 9.5, letterSpacing: 1, textTransform: "uppercase", color: c.sub }}>
                        {n.by}{n.resolved ? " · resolved" : ""} · {new Date(n.at).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                      </div>
                      <div style={{ fontFamily: sans, fontSize: 12, color: c.ink, whiteSpace: "pre-wrap" }}>{n.text}</div>
                    </div>
                    <button onClick={() => setDraftNotes({ ...draftNotes, [beat.key]: (draftNotes[beat.key] || []).map((x) => (x.id === n.id ? { ...x, resolved: !x.resolved } : x)) })}
                      title={n.resolved ? "Reopen" : "Mark resolved"}
                      style={{ border: "none", background: "transparent", cursor: "pointer", color: c.sub, fontSize: 12, padding: 0 }}>{n.resolved ? "↺" : "✓"}</button>
                    <button onClick={() => { if (window.confirm("Delete this comment?")) setDraftNotes({ ...draftNotes, [beat.key]: (draftNotes[beat.key] || []).filter((x) => x.id !== n.id) }); }}
                      title="Delete" style={{ border: "none", background: "transparent", cursor: "pointer", color: c.line, fontSize: 13, padding: 0 }}>×</button>
                  </div>
                ))}
                {noteOn === beat.key && (
                  <div style={{ display: "flex", gap: 6, marginBottom: 4 }}>
                    <input autoFocus style={{ ...input, flex: 1, marginBottom: 0 }} placeholder="Leave a note on this section…"
                      value={noteText} onChange={(e) => setNoteText(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter" && noteText.trim()) { addDraftNote(beat.key); } }} />
                    <button onClick={() => addDraftNote(beat.key)} disabled={!noteText.trim()}
                      style={{ border: `1px solid ${c.ink}`, background: noteText.trim() ? c.ink : c.line, color: "#fff", borderRadius: 1, padding: "0 12px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer" }}>Add</button>
                  </div>
                )}
              </div>
            );
          })}
          <div style={{ display: "flex", gap: 10, alignItems: "center" }}>
            {!draft.point3 && !showPoint3 && (
              <button onClick={() => setShowPoint3(true)}
                style={{ border: `1px dashed ${c.line}`, background: "transparent", borderRadius: 1, padding: "5px 10px", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>+ Main point 3</button>
            )}
            <button onClick={() => setShowResolved(!showResolved)}
              style={{ border: "none", background: "transparent", padding: 0, fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: c.sub, cursor: "pointer" }}>
              {showResolved ? "Hide resolved comments" : "Show resolved comments"}
            </button>
          </div>
        </div>
        </>)}
        </>)}
        </>)}
        {!opsMode && (<>
        <div style={label}>On-screen hook</div>
        <input style={input} placeholder="Text that appears ON the video — never posted as caption" value={hook} onChange={(e) => setHook(e.target.value)} />
        </>)}
        {!opsMode && <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: -6, marginBottom: 10 }}>Stays on the card as a filming note. Only the caption below goes live.</div>}
        <div style={label}>{opsMode ? "Notes" : "Caption"}</div>
        <textarea style={{ ...input, resize: "vertical" }} rows={4} value={desc} onChange={(e) => setDesc(e.target.value)} />
        {descRecovered && (card.desc || "") !== desc && (
          <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: 4 }}>
            Recovered what you had typed here before the last refresh — save to keep it.
          </div>
        )}
        {/* Her rule Sep 26 (all brand boards): NO separate hashtags box — the
            caption + the post's 2 hashtags are written together here and post
            as one. Legacy card.tags still get appended at publish if present. */}
        {!opsMode && (
          <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: -6, marginBottom: 10 }}>
            Caption + 2 hashtags all go in this box together — everything here posts as one.
          </div>
        )}
        {/* Her ask Nov 21 2026: pick the niche, tap the tags, they land in the
            caption above. Never on Courtney's cards — those words are hers.
            Not on The Fold either: hashtags are retired on that account. */}
        {!opsMode && boardKey !== "the-fold"
          && (/^post\s*\d+/i.test(name || "") || !!card.ftcRow)
          && !(labels || []).some((L) => (((typeof L === "string" ? L : L && L.n) || "")).toLowerCase() === "courtney")
          && <HashtagPicker boardKey={boardKey} desc={desc} setDesc={setDesc} />}
        <NotesLinks text={desc} />
        {!opsMode && (<>

        <label style={{ display: "flex", alignItems: "center", gap: 8, margin: "6px 0 12px", fontFamily: "'Helvetica Neue', Helvetica, Arial, sans-serif", fontSize: 10, letterSpacing: 1, textTransform: "uppercase", color: approved ? "#5a7a5a" : c.sub, cursor: "pointer" }}>
          <input type="checkbox" checked={approved} onChange={(e) => setApproved(e.target.checked)} />
          Approve caption + hashtags {approved ? "— approved" : ""}
        </label>
        </>)}
        {/* Checklist section removed (her ask, Sep 7) — existing checklist data
            stays stored on cards, just no longer shown. */}
        {!opsMode && (<>
        {/* Courtney's format pick sits right above Post Asset (her ask, Sep 7) */}
        {!opsMode && (labels || []).some((L) => ((typeof L === "string" ? L : L && L.n) || "").toLowerCase() === "courtney") && (
          <>
            <div style={label}>Format — Courtney's pick · same on IG and TikTok</div>
            <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
              {["Reel", "Carousel"].map((F) => {
                // One chip, same on both channels — the IG · / TT · split was
                // retired Oct 2026. Her pick is stored on the card (card.fmt) so
                // the nightly format sweep leaves it alone (her ask Nov 24 2026:
                // Courtney's Carousel kept reverting to a Reel).
                const nameOf = (L) => ((typeof L === "string" ? L : (L && L.n)) || "").trim();
                const curF = fmt === "Carousel" ? "Carousel" : fmt === "Reel" ? "Reel" : (labels || []).some((L) => /carousel/i.test(nameOf(L))) ? "Carousel" : "Reel";
                const on = curF === F; return (
                <button key={F} onClick={() => {
                  setFmt(F);
                  setLabels((cur) => {
                    // drop every format chip — legacy (IG · / TT · / Static) and current
                    const keep = cur.filter((L) => { const n0 = nameOf(L); return !/^(IG|TT)\s*·/i.test(n0) && !/^carousel$/i.test(n0) && !/^static$/i.test(n0) && !/^reel$/i.test(n0) && !/^Reel \((FTC|BRoll)\)$/i.test(n0); });
                    if (F !== "Carousel") return keep; // a reel takes its Reel (FTC/BRoll) tag back from the sweep
                    const court = keep.filter((L) => nameOf(L).toLowerCase() === "courtney");
                    const rest = keep.filter((L) => nameOf(L).toLowerCase() !== "courtney");
                    return [...court, { n: "Carousel", c: "#CFC6D9" }, ...rest];
                  });
                }}
                  style={{ flex: 1, border: `1px solid ${on ? c.ink : c.line}`, background: on ? c.ink : "transparent", color: on ? c.bg : c.sub, borderRadius: 1, padding: "9px 0", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer" }}>{F}</button>
              ); })}
            </div>
          </>
        )}
        <div style={label}>Post asset</div>
        {(() => {
          // One editable Drive button. url/setUrl live in state; the pencil (top
          // right) reveals an input to paste/replace the link the button opens.
          const btnRow = (title, url, setUrl, editing, setEditing, field) => (
            <div style={{ position: "relative", marginBottom: 8 }}>
              {url ? (
                <a href={url} target="_blank" rel="noopener noreferrer"
                  style={{ display: "inline-flex", alignItems: "center", gap: 8, border: `1px solid ${c.line}`, borderRadius: 1, padding: "9px 34px 9px 14px", fontFamily: sans, fontSize: 10, letterSpacing: 1.5, textTransform: "uppercase", color: c.ink, textDecoration: "none", background: c.bg }}>
                  ▸ Open {title} in Drive
                </a>
              ) : (
                <div style={{ display: "inline-flex", alignItems: "center", border: `1px dashed ${c.line}`, borderRadius: 1, padding: "9px 34px 9px 14px", fontFamily: sans, fontSize: 10, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, background: "transparent" }}>
                  No {title} link yet
                </div>
              )}
              <button onClick={() => setEditing(!editing)} title={"Edit " + title + " link"}
                style={{ position: "absolute", top: 8, right: 8, background: "transparent", border: "none", color: editing ? c.ink : c.sub, cursor: "pointer", fontSize: 13, lineHeight: 1 }}>✎</button>
              {editing && (
                <input autoFocus value={url} placeholder="Paste the Drive link…" onChange={(e) => setUrl(e.target.value)}
                  onKeyDown={(e) => { if (e.key === "Enter") { const v = url.trim() || null; if (!isNew && onPatch) onPatch({ [field]: v }); setEditing(false); } }}
                  onBlur={() => { const v = url.trim() || null; if (!isNew && onPatch) onPatch({ [field]: v }); }}
                  style={{ ...input, marginTop: 6 }} />
              )}
            </div>
          );
          // The link slots follow the card's format chips (IG ·/TT · labels),
          // falling back to [carousel]/[reel] in the name. A DUAL-format post
          // (IG carousel + TT reel) shows BOTH a carousel and a reel link (her
          // ask, Sep 7 — the carousel slot was missing on those cards).
          const lblNames = (labels || []).map((L) => ((typeof L === "string" ? L : L && L.n) || "").toLowerCase());
          const hasCar = lblNames.some((n0) => n0.includes("carousel")) || (isCarouselCard(card.name) && !isReelCard(card.name));
          const hasReel = lblNames.some((n0) => /reel|ftc|b-roll/.test(n0)) || isReelCard(card.name);
          // carousel-only cards keep their link in assetUrl (as always);
          // dual-format cards get a second, separate carouselUrl slot
          return (
            <div>
              {btnRow("cover photo", coverUrl, setCoverUrl, editCover, setEditCover, "coverUrl")}
              {btnRow(hasCar && !hasReel ? "carousel" : "reel", assetUrlState, setAssetUrlState, editAsset, setEditAsset, "assetUrl")}
              {hasCar && hasReel && btnRow("carousel", carouselUrl, setCarouselUrl, editCarousel, setEditCarousel, "carouselUrl")}
            </div>
          );
        })()}
        </>)}

        {/* publish straight from the card — same engine as the Grid */}
        {!opsMode && pubAccounts && pubAccounts.length > 0 && !isNew && (
          <>
            <div style={label}>Where does this post go?</div>
            <div style={{ display: "flex", gap: 8, marginBottom: 12 }}>
              {[["ig", "Instagram", brandAcct ? "@" + brandAcct + " · auto-posts" : "auto-posts"], ["tiktok", "TikTok", "schedule in TikTok Studio"]].map(([k, lab, sub]) => (
                <button key={k} onClick={() => setDest({ ...dest, [k]: !dest[k] })}
                  style={{ flex: 1, textAlign: "left", background: dest[k] ? c.card : "transparent", border: `1px solid ${dest[k] ? c.ink : c.line}`, borderRadius: 2, padding: "8px 10px", cursor: "pointer" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ width: 14, height: 14, borderRadius: 3, border: `1.5px solid ${dest[k] ? c.ink : c.line}`, background: dest[k] ? c.ink : "transparent", color: c.bg, fontSize: 10, display: "inline-flex", alignItems: "center", justifyContent: "center" }}>{dest[k] ? "✓" : ""}</span>
                    <span style={{ fontFamily: sans, fontSize: 12, color: c.ink }}>{lab}</span>
                  </div>
                  <div style={{ fontFamily: sans, fontSize: 9, color: c.sub, marginTop: 2, marginLeft: 20 }}>{sub}</div>
                </button>
              ))}
            </div>
            {dest.ig && (pub && pub.status === "published" ? (
              <div>
                <div style={{ fontFamily: sans, fontSize: 12, color: c.green, marginBottom: 7 }}>✓ Posted to @{pub.account}{pub.publishedAt ? " · " + new Date(pub.publishedAt).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : ""}</div>
                <button disabled={postingNow}
                  onClick={async () => {
                    if (!window.confirm('Re-post "' + name + '" to @' + pub.account + "?\n\nOnly do this AFTER deleting the old post on Instagram — otherwise you'll have two.")) return;
                    setPostingNow(true);
                    try { await fetch("/api/data?op=repost", { method: "POST", headers: { "Content-Type": "application/json", "x-app-token": localStorage.getItem("lh_token") || "" }, body: JSON.stringify({ boardKey, cardId: card.id }) }); } catch {}
                    setPub({ ...(pub || {}), status: "scheduled", mediaId: undefined, publishedAt: undefined }); setDone(false);
                    setPostingNow(false);
                    runPost(false);
                  }}
                  style={{ background: "transparent", border: `1px solid ${c.line}`, borderRadius: 1, padding: "7px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, cursor: "pointer", opacity: postingNow ? 0.5 : 1 }}>
                  {postingNow ? "Re-posting…" : "↻ Re-post"}</button>
              </div>
            ) : pub && (pub.status === "converting" || pub.status === "processing") ? (
              <div>
                <div style={{ display: "flex", justifyContent: "space-between", fontFamily: sans, fontSize: 10, letterSpacing: 1, textTransform: "uppercase", color: c.taupe, marginBottom: 4 }}>
                  <span><span style={{ display: "inline-block", width: 7, height: 7, borderRadius: "50%", background: c.taupe, marginRight: 6, animation: "lhpulse 1.1s ease-in-out infinite" }} />{pub.status === "converting" ? "Converting video…" : "Posting to Instagram…"} · {mmss(elapsed)}</span>
                  <span>{pub.status === "converting" ? "Step 1 of 2" : "Step 2 of 2"}</span>
                </div>
                <style>{"@keyframes lhpulse{0%,100%{opacity:.35}50%{opacity:1}}@keyframes lhslide{0%{transform:translateX(-100%)}100%{transform:translateX(300%)}}"}</style>
                <div style={{ height: 6, background: "#EEECE6", borderRadius: 4, overflow: "hidden", marginBottom: 8, position: "relative" }}>
                  <div style={{ height: "100%", width: pub.status === "converting" ? "45%" : "85%", background: c.taupe, borderRadius: 4, transition: "width .5s ease" }} />
                  <div style={{ position: "absolute", top: 0, left: 0, height: "100%", width: "30%", background: "linear-gradient(90deg,transparent,rgba(255,255,255,0.6),transparent)", animation: "lhslide 1.4s linear infinite" }} />
                </div>
                <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11.5, color: c.sub, marginBottom: 8 }}>Still working — a reel can take 1–2 minutes (longer for a big video). It keeps going even if you switch screens; keep the app open and the card's green check ticks the moment it's live on @{pub.account}.</div>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <button disabled={postingNow} onClick={() => runPost(false)}
                    style={{ background: "transparent", border: `1px solid ${c.line}`, borderRadius: 1, padding: "7px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, cursor: "pointer", opacity: postingNow ? 0.5 : 1 }}>
                    {postingNow ? "Checking…" : "↻ Check now"}</button>
                  <button onClick={() => setPub({ ...pub, status: "scheduled", containerId: undefined, convId: undefined, mp4Url: undefined })}
                    style={{ background: "transparent", border: `1px solid ${c.line}`, borderRadius: 1, padding: "7px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>Cancel</button>
                </div>
              </div>
            ) : (
              <>
                {pub && pub.status === "failed" && (
                  <div style={{ background: "#F7F0EE", border: "1px solid #E2D4CD", borderRadius: 1, padding: "8px 11px", fontFamily: sans, fontSize: 11.5, lineHeight: 1.5, color: c.red, marginBottom: 6 }}>
                    ✗ {pub.error}
                    <button onClick={() => setPub({ ...pub, status: "scheduled", error: null })} style={{ marginLeft: 8, border: `1px solid ${c.line}`, background: "transparent", borderRadius: 1, padding: "2px 8px", fontFamily: sans, fontSize: 9, letterSpacing: 1, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>Retry</button>
                  </div>
                )}
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {brandAcct ? (
                    <div style={{ ...input, width: "auto", flex: "0 0 auto", display: "inline-flex", alignItems: "center", gap: 6 }} title="Locked to this board's brand account">
                      <span style={{ fontFamily: sans, fontSize: 12, color: c.ink }}>@{brandAcct}</span>
                      <span style={{ fontFamily: sans, fontSize: 8, letterSpacing: 1, textTransform: "uppercase", color: c.sub }}>locked</span>
                    </div>
                  ) : (
                    <select style={{ ...input, width: "auto", flex: "0 0 auto" }} value={(pub && pub.account) || pubAccounts[0].username}
                      onChange={(e) => setPub({ ...(pub || { status: "scheduled", auto: false }), account: e.target.value })}>
                      {pubAccounts.map((a) => <option key={a.user_id} value={a.username}>@{a.username}</option>)}
                      <option value="" disabled>TikTok — pending approval</option>
                    </select>
                  )}
                  <input type="datetime-local" style={{ ...input, width: "auto", flex: 1, minWidth: 170 }} value={dtLocal(pub && pub.at)}
                    onChange={(e) => setPub({ ...(pub || { auto: false }), status: "scheduled", account: brandAcct || (pub && pub.account) || pubAccounts[0].username, at: e.target.value ? new Date(e.target.value).toISOString() : null })} />
                </div>
                <label style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, cursor: pub && pub.at ? "pointer" : "default", opacity: pub && pub.at ? 1 : 0.45 }}>
                  <input type="checkbox" checked={!!(pub && pub.auto)} disabled={!(pub && pub.at)}
                    onChange={(e) => setPub({ ...pub, auto: e.target.checked, status: "scheduled", account: brandAcct || pub.account || pubAccounts[0].username })} />
                  <span style={{ fontFamily: sans, fontSize: 12, color: c.ink }}>
                    Auto-publish{pub && pub.auto && pub.at ? " — " + new Date(pub.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : " at the scheduled time"}
                  </span>
                </label>
                <div style={{ display: "flex", gap: 6, marginTop: 8, alignItems: "center" }}>
                  <button disabled={postingNow || !cover} onClick={() => runPost(true)}
                    style={{ background: c.ink, color: c.bg, border: `1px solid ${c.ink}`, borderRadius: 1, padding: "8px 14px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer", opacity: postingNow || !cover ? 0.5 : 1 }}>
                    {postingNow ? "Posting…" : "◉ Post now"}
                  </button>
                  {!cover && <span style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: c.sub }}>Add a cover photo to post.</span>}
                </div>
                <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 10.5, color: c.sub, marginTop: 6 }}>
                  Schedules save with the card. Photos post instantly; Reels upload the linked .mov and post once Instagram finishes processing the video (can take a minute). For TikTok, use the TikTok Studio hand-off below.
                </div>
              </>
            ))}
            {dest.tiktok && (
              <div style={{ marginTop: 14, border: `1px solid ${c.line}`, borderRadius: 2, background: c.bg, padding: "12px 14px" }}>
                <div style={{ fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.taupe, marginBottom: 6 }}>TikTok · via TikTok Studio</div>
                <div style={{ fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: c.sub, marginBottom: 8 }}>TikTok can't post from here (their API declined internal tools), so it's scheduled natively in TikTok Studio — free, up to 10 days ahead. This copies your caption and opens the Studio upload page — switch to the right brand account, add the video, paste the caption, and pick the time.</div>
                <button onClick={async () => { const cap = (desc || "") + (tags.trim() ? "\n\n" + tags.trim() : ""); try { await navigator.clipboard.writeText(cap); setPlannCopied(true); setTimeout(() => setPlannCopied(false), 1800); } catch {} window.open("https://www.tiktok.com/tiktokstudio/upload", "_blank", "noopener"); }}
                  style={{ width: "100%", background: c.ink, color: c.bg, border: "none", borderRadius: 1, padding: "9px 12px", fontFamily: sans, fontSize: 9, letterSpacing: 1.5, textTransform: "uppercase", cursor: "pointer", marginBottom: 8 }}>
                  {plannCopied ? "✓ Caption copied — opening TikTok Studio…" : "Copy caption & open TikTok Studio"}</button>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {assetUrlState && <a href={assetUrlState} target="_blank" rel="noopener noreferrer" style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1, textTransform: "uppercase", color: c.taupe, border: `1px solid ${c.line}`, borderRadius: 4, padding: "5px 9px", textDecoration: "none" }}>▶ Video in Drive</a>}
                  {cover && <SaveImageButton url={cover} filename={(name || "cover").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-").toLowerCase() + ".jpg"} label="⤓ Cover"
                    style={{ fontFamily: sans, fontSize: 9, letterSpacing: 1, textTransform: "uppercase", color: c.taupe, border: `1px solid ${c.line}`, borderRadius: 4, padding: "5px 9px" }} />}
                </div>
              </div>
            )}
          </>
        )}

        {/* links — HIDDEN on Post 1-42 schedule cards (her ask, Sep 7): those
            cards link everything through the labeled "cover photo" +
            "reel/carousel link" buttons in the Post Asset area instead; the
            free-form Links section only serves non-post cards (Links card,
            Hashtags, Theme…). Link data already on post cards stays stored. */}
        {!(/^post\s*\d+\b/i.test(name || "") && !opsMode) && (<>
        <div style={label}>Links</div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 6 }}>
          {links.map((L, i) => {
            const m = linkMeta(L.u);
            return (
              <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, background: c.bg, border: `1px solid ${c.line}`, borderRadius: 1, padding: "6px 10px" }}>
                <a href={L.u} target="_blank" rel="noopener noreferrer" title={L.u} style={{ flex: 1, fontFamily: sans, fontSize: 12, color: c.ink, textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  <span style={{ color: c.taupe }}>{m.icon}</span> {L.n && L.n !== L.u ? L.n : m.label} <span style={{ color: c.taupe }}>↗︎</span>
                </a>
                <button onClick={() => setLinks(links.filter((_, j) => j !== i))} style={{ background: "none", border: "none", color: c.sub, cursor: "pointer", padding: 0, fontSize: 12 }}>×</button>
              </div>
            );
          })}
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <input style={{ ...input, flex: 1 }} placeholder="Link name" value={linkName} onChange={(e) => setLinkName(e.target.value)} />
          <input style={{ ...input, flex: 2 }} placeholder="https://…" value={linkUrl} onChange={(e) => setLinkUrl(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && linkUrl.trim()) { setLinks([...links, { n: linkName.trim() || linkUrl.trim(), u: linkUrl.trim() }]); setLinkName(""); setLinkUrl(""); } }} />
          <button onClick={() => { if (!linkUrl.trim()) return; setLinks([...links, { n: linkName.trim() || linkUrl.trim(), u: linkUrl.trim() }]); setLinkName(""); setLinkUrl(""); }}
            style={{ border: `1px solid ${c.line}`, background: "transparent", borderRadius: 1, padding: "0 12px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>Add</button>
        </div>
        </>)}

        {/* tags — neutral palette */}
        <div style={label}>Tags</div>
        <div style={{ display: "flex", gap: 5, flexWrap: "wrap", marginBottom: 6 }}>
          {labels.map((L, i) => (
            <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 6, background: L.c, color: labelText(L.c), borderRadius: 1, padding: "4px 9px", fontFamily: sans, fontSize: 9.5, letterSpacing: 1, textTransform: "uppercase", border: /^#fff/i.test(L.c) ? "1px solid #1A1A1A" : "none" }}>
              {/^#fff/i.test(L.c) && <span style={{ width: 7, height: 7, background: "#1A1A1A", display: "inline-block" }} />}{L.n}
              <button onClick={() => setLabels(labels.filter((_, j) => j !== i))} style={{ background: "none", border: "none", color: labelText(L.c), cursor: "pointer", padding: 0, fontSize: 11 }}>×</button>
            </span>
          ))}
        </div>
        {/* one clean dropdown instead of chip sprawl (her ask, Sep 7), grouped
            her way: Post status · Person assigned · Instagram · TikTok (each
            platform its own folder) · other saved tags. Picking one adds it
            and the select snaps back to the placeholder. */}
        {(() => {
          const statusPr = opsMode
            ? [{ n: "Live", c: "#DCE3DC" }, { n: "Approved", c: "#DCE3DC" }, { n: "Ready for review", c: "#E3DCCC" }, { n: "Pre-Order", c: "#D9CFC1" }, { n: "Ordered", c: "#D9CFC1" }, { n: "In Production", c: "#E9E6DF" }, { n: "Shipped", c: "#C6CCCF" }, { n: "Arrived", c: "#DCE3DC" }, { n: "Shopify", c: "#C6CCCF" }, { n: "Amazon", c: "#E9E6DF" }, { n: "On Hold", c: "#F3E6E3" }, { n: "Priority", c: "#1A1A1A" }]
            // "Ready for caption" is her TT Shop handoff (Dec 21 2026): she drops the
            // edited b-roll on the card and tags it, that is the signal to write the
            // caption from the video + its hook, then switch the tag to Approved.
            : [{ n: "Ready for caption", c: "#F3E6E3" }, { n: "Approved", c: "#DCE3DC" }, { n: "Ready for review", c: "#E3DCCC" }, { n: "Live", c: "#DCE3DC" }];
          const igPr = opsMode ? [] : [{ n: "IG · Carousel", c: "#E9E6DF" }, { n: "IG · Reel · face to camera", c: "#E9E6DF" }, { n: "IG · Reel · b-roll", c: "#E9E6DF" }, { n: "IG · Static", c: "#E9E6DF" }]; // bare "IG · Reel" dropped (her ask Sep 7) — the two specific reel types + carousel/static cover it
          const ttPr = opsMode ? [] : [{ n: "TT · FTC", c: "#C6CCCF" }, { n: "TT · Reel", c: "#C6CCCF" }, { n: "TT · Carousel", c: "#C6CCCF" }]; // TT · B-roll retired (her rule Sep 7: a TT b-roll IS a reel)
          // "person assigned" = Courtney + any saved tag matching a roster name;
          // status-flavored saved tags (Need to film, … ready for review, …)
          // file under Post status (her ask, Sep 7)
          const firstNames = (memberPool || []).map((m) => String(m).split(" ")[0].toLowerCase());
          const isPerson = (n0) => { const s = String(n0 || "").trim().toLowerCase(); return s === "courtney" || firstNames.includes(s) || (memberPool || []).some((m) => String(m).toLowerCase() === s); };
          const isStatusy = (n0) => /need to film|ready for review|approved|live|posted|filmed/i.test(String(n0 || ""));
          const personFixed = opsMode ? [] : [{ n: "Courtney", c: "#FFFFFF" }, { n: "Kiabeth", c: "#FFFFFF" }, { n: "Kiaredza", c: "#FFFFFF" }]; // her ask Oct 5: both owners pickable
          const personPr = [...personFixed, ...(tagBank || []).filter((pr) => isPerson(pr.n) && !personFixed.some((f) => f.n.toLowerCase() === String(pr.n).toLowerCase()))];
          const statusAll = [...statusPr, ...(tagBank || []).filter((pr) => !isPerson(pr.n) && isStatusy(pr.n))];
          const otherPr = (tagBank || []).filter((pr) => !isPerson(pr.n) && !isStatusy(pr.n) && !/^reference$/i.test(String(pr.n || "").trim())); // Reference retired (her ask Oct 5)
          const onCard = (n0) => labels.some((L) => ((typeof L === "string" ? L : L && L.n) || "").toLowerCase() === String(n0).toLowerCase());
          const GROUPS = [["Post status", statusAll], ["Person assigned", personPr], ["Instagram", igPr], ["TikTok", ttPr], ["Other saved tags", otherPr]]
            .map(([g, list]) => [g, list.filter((pr) => !onCard(pr.n))]).filter(([, list]) => list.length);
          const flat = {}; GROUPS.forEach(([g, list], gi) => list.forEach((pr, i9) => { flat[gi + ":" + i9] = pr; }));
          return (
            <div style={{ display: "flex", gap: 8, alignItems: "center", marginBottom: 8 }}>
              <select value="" style={{ ...input, flex: 1, marginBottom: 0 }}
                onChange={(e) => {
                  const pr = flat[e.target.value]; if (!pr) return;
                  // Platform formats are exclusive (her rule, Sep 8): picking an
                  // IG · … chip replaces the card's current IG · … chip, same for
                  // TT · … — a post has ONE format per platform, never a stack.
                  const excl = /^IG · /.test(pr.n) ? /^IG · / : /^TT · /.test(pr.n) ? /^TT · / : null;
                  setLabels([...(excl ? labels.filter((l) => !excl.test(l.n || "")) : labels), { n: pr.n, c: pr.c }]);
                }}>
                <option value="">＋ Add a tag…</option>
                {GROUPS.map(([g, list], gi) => (
                  <optgroup key={g} label={g}>{list.map((pr, i9) => <option key={pr.n} value={gi + ":" + i9}>{pr.n}</option>)}</optgroup>
                ))}
              </select>
              {(tagBank || []).length > 0 && (
                <button onClick={() => setManageTags(!manageTags)}
                  style={{ border: "none", background: "transparent", padding: 0, fontFamily: "Georgia, serif", fontStyle: "italic", fontSize: 11, color: manageTags ? c.ink : c.sub, cursor: "pointer", whiteSpace: "nowrap" }}>
                  {manageTags ? "done managing" : "manage saved tags"}
                </button>
              )}
            </div>
          );
        })()}
        {/* saved-tag management (rename everywhere / remove from saved) —
            collapsed behind the "manage saved tags" toggle. No native dialogs:
            rename is inline, remove is tap-×-twice. */}
        {manageTags && (tagBank || []).length > 0 && (
          <>
            <div style={{ fontFamily: sans, fontSize: 8.5, letterSpacing: 1.5, textTransform: "uppercase", color: c.sub, margin: "2px 0 5px" }}>Saved tags — ✎ rename everywhere · × remove from saved</div>
            <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 8 }}>
              {(tagBank || []).map((pr) => (
                bankRename && bankRename.from === pr.n ? (
                  <span key={pr.n} style={{ display: "inline-flex", alignItems: "center", gap: 4, border: `1px solid ${c.ink}`, borderRadius: 1, padding: "2px 4px" }}>
                    <input autoFocus value={bankRename.to} onChange={(e) => setBankRename({ ...bankRename, to: e.target.value })}
                      onKeyDown={(e) => { if (e.key === "Enter") commitBankRename(); if (e.key === "Escape") setBankRename(null); }}
                      style={{ border: "none", outline: "none", background: "transparent", fontFamily: sans, fontSize: 10, width: Math.max(70, bankRename.to.length * 8), color: c.ink }} />
                    <button onClick={commitBankRename} style={{ background: c.ink, color: c.bg, border: "none", borderRadius: 1, padding: "2px 7px", fontFamily: sans, fontSize: 8.5, letterSpacing: 1, textTransform: "uppercase", cursor: "pointer" }}>Save</button>
                    <button onClick={() => setBankRename(null)} style={{ background: "none", border: "none", color: c.sub, cursor: "pointer", padding: "2px 4px", fontSize: 11 }}>×</button>
                  </span>
                ) : (
                <span key={pr.n} style={{ display: "inline-flex", alignItems: "center", border: `1px dashed ${bankRemove === pr.n ? "#B0524A" : c.line}`, borderRadius: 1, background: bankRemove === pr.n ? "#F3E6E3" : "transparent" }}>
                  <button onClick={() => { setBankRemove(null); setLabels([...labels, { n: pr.n, c: pr.c }]); }}
                    style={{ display: "inline-flex", alignItems: "center", gap: 5, background: "transparent", border: "none", padding: "4px 4px 4px 9px", fontFamily: sans, fontSize: 9, letterSpacing: 0.8, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
                    <span style={{ width: 6, height: 6, background: pr.c, border: `1px solid ${c.line}`, display: "inline-block" }} />+ {pr.n}
                  </button>
                  <button title={`Rename "${pr.n}" everywhere on this board`} onClick={() => { setBankRemove(null); setBankRename({ from: pr.n, to: pr.n, c: pr.c }); }}
                    style={{ background: "none", border: "none", color: c.sub, cursor: "pointer", padding: "4px 3px", fontSize: 10 }}>✎</button>
                  <button title={bankRemove === pr.n ? "Tap again to remove from saved tags" : `Remove "${pr.n}" from saved tags (cards already tagged keep it)`}
                    onClick={() => { if (bankRemove === pr.n) { setBankRemove(null); onTagBank && onTagBank({ remove: pr.n }); } else setBankRemove(pr.n); }}
                    style={{ background: "none", border: "none", color: bankRemove === pr.n ? "#B0524A" : c.sub, cursor: "pointer", padding: "4px 8px 4px 3px", fontSize: bankRemove === pr.n ? 9 : 11, fontFamily: sans, letterSpacing: bankRemove === pr.n ? 0.5 : 0 }}>{bankRemove === pr.n ? "× sure?" : "×"}</button>
                </span>
                )
              ))}
            </div>
          </>
        )}
        <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 6 }}>
          {LABEL_PALETTE.map((p) => (
            <button key={p.c} onClick={() => setLabelColor(p.c)} title={p.name}
              style={{ width: 24, height: 18, background: p.c, borderRadius: 1, cursor: "pointer", border: labelColor === p.c ? `2px solid ${c.ink}` : `1px solid ${c.line}`, padding: 0 }} />
          ))}
        </div>
        <div style={{ display: "flex", gap: 6 }}>
          <input style={{ ...input, flex: 1 }} placeholder="New tag name…" value={labelName}
            onChange={(e) => setLabelName(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter") addLabel(); }} />
          <button onClick={addLabel} style={{ border: `1px solid ${c.line}`, background: "transparent", borderRadius: 1, padding: "0 12px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>Add</button>
        </div>

        {/* Board dropdown removed (her ask, Sep 7): a card is always edited
            inside its own board — only the List move remains. destBoard stays
            pinned to boardKey so saveCard's same-board path always runs. */}
        <div style={label}>List</div>
        <select style={input} value={listId || ""} onChange={(e) => setListId(e.target.value)}>
          {destLists.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        {/* Launch month + Due date removed from the sheet (her ask, Sep 8):
            Lookbook collections are assembled by hand and launch-month
            attribution moves to the Fold flow. Stored due/launchMonth values
            stay on cards (Ops Calendar keeps reading them); the state and
            autosave wiring remain so nothing existing is cleared. */}

        <button onClick={() => {
          if (!name.trim() || !listId) return;
          // Fold in anything still sitting in the add-rows — a typed tag or link
          // shouldn't vanish just because Add wasn't pressed before Save.
          const finalLabels = labelName.trim() ? [...labels, { n: labelName.trim(), c: labelColor }] : labels;
          const finalLinks = linkUrl.trim() ? [...links, { n: linkName.trim() || linkUrl.trim(), u: linkUrl.trim() }] : links;
          onSave({ fmt: fmt || null, ftc, name: name.trim(), hook: hook.trim() || null, tags: tags.trim() || null, draft: Object.keys(draft).length ? draft : null, draftNotes: Object.keys(draftNotes).length ? draftNotes : null, exampleUrl: exampleUrl.trim() || null, coverUrl: coverUrl.trim() || null, assetUrl: assetUrlState.trim() || null, carouselUrl: carouselUrl.trim() || null, pub: pub || null, checklist: checkInput.trim() ? [...checklist, { id: uid(), t: checkInput.trim(), done: false }] : checklist, desc, due: due ? due + "T12:00:00.000Z" : null, launchMonth: launchMonth || null, labels: finalLabels, listId, members, cover, done, links: finalLinks, attachments, comments: card.comments || [], outreachEmail: outreachEmail.trim() || null, emailBody: emailBody === UGC_EMAIL_BODY ? null : emailBody, refExamples: refExamples.map((s) => s.trim()).filter(Boolean).length ? refExamples.map((s) => s.trim()).filter(Boolean) : null, dest }, destBoard);
        }}
          style={{ display: "block", width: "100%", marginTop: 20, padding: "12px 0", background: c.ink, color: c.bg, border: "none", borderRadius: 1, fontFamily: sans, fontSize: 10, letterSpacing: 3, textTransform: "uppercase", cursor: "pointer" }}>
          {isNew ? "Add card" : destBoard !== boardKey ? "Save & move board" : "Done — changes save automatically"}
        </button>
        {!isNew && onDuplicate && (
          <button onClick={onDuplicate}
            style={{ display: "block", width: "100%", marginTop: 8, padding: "10px 0", background: "transparent", color: c.ink, border: `1px solid ${c.line}`, borderRadius: 1, fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer" }}>
            ⧉ Duplicate card
          </button>
        )}
        {onDelete && (
          <button onClick={() => { if (confirm("Delete this card?")) onDelete(); }}
            style={{ display: "block", width: "100%", marginTop: 8, padding: "10px 0", background: "transparent", color: c.red, border: `1px solid ${c.line}`, borderRadius: 1, fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer" }}>
            Delete card
          </button>
        )}

        {/* comments & activity */}
        {!isNew && (
          <div>
            <div style={{ ...label, marginTop: 22 }}>Comments & activity</div>
            <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
              <input style={{ ...input, flex: 1 }} placeholder={"Write a comment… tag with @name" + (me ? "" : " (set your name top right first)")} value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && commentText.trim()) { onComment(commentText.trim()); setCommentText(""); } }} />
              <button onClick={() => { if (commentText.trim()) { onComment(commentText.trim()); setCommentText(""); } }}
                style={{ border: "none", background: c.ink, color: c.bg, borderRadius: 1, padding: "0 14px", fontFamily: sans, fontSize: 9, letterSpacing: 2, textTransform: "uppercase", cursor: "pointer" }}>Post</button>
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 260, overflowY: "auto" }}>
              {[...comments].reverse().map((cm) => (
                <div key={cm.id} style={{ display: "flex", gap: 8, alignItems: "flex-start", opacity: cm.sys ? 0.7 : 1 }}>
                  <span style={{ flexShrink: 0, width: 22, height: 22, borderRadius: "50%", border: `1px solid ${c.taupe}`, color: c.taupe, fontSize: 8.5, display: "inline-flex", alignItems: "center", justifyContent: "center", marginTop: 1 }}>{initials(cm.by)}</span>
                  <div>
                    <div style={{ fontFamily: sans, fontSize: 12.5, lineHeight: 1.5, color: c.ink }}>
                      <span style={{ fontWeight: 500 }}>{cm.by}</span>{" "}
                      <span style={{ color: cm.sys ? c.sub : c.ink, fontStyle: cm.sys ? "italic" : "normal" }}>{cm.text}</span>
                    </div>
                    <div style={{ fontFamily: sans, fontSize: 9.5, color: c.sub, marginTop: 1 }}>{new Date(cm.at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</div>
                  </div>
                </div>
              ))}
              {comments.length === 0 && <div style={{ fontFamily: sans, fontSize: 12, fontStyle: "italic", color: c.sub }}>No activity yet.</div>}
            </div>
          </div>
        )}

        <button onClick={onClose}
          style={{ display: "block", width: "100%", marginTop: 24, background: "transparent", border: `1px solid ${c.line}`, borderRadius: 1, padding: "12px 0", fontFamily: sans, fontSize: 10, letterSpacing: 2.5, textTransform: "uppercase", color: c.sub, cursor: "pointer" }}>
          Close
        </button>
      </div>
    </div>
  );
}
