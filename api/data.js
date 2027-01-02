import { createHmac, createHash, scryptSync, randomBytes, timingSafeEqual } from "node:crypto";
import { Readable } from "node:stream";

// ── APP LOCK ──────────────────────────────────────────────────────────────────
// Two ways in: the house password (owner master key, legacy token) or a
// per-user session token issued after an email invite + personal password.
// When APP_PASSWORD is unset the lock stays off — deploying this code before
// adding the env var can never lock anyone out.
const SESSION_SALT = "lavalle-haus-session-v1";
function appToken() {
  return createHmac("sha256", process.env.APP_PASSWORD || "").update(SESSION_SALT).digest("hex");
}
function makeUserToken(user) {
  const body = Buffer.from(JSON.stringify({ u: user.id, n: user.name, r: user.role, e: Date.now() + 365 * 86400000 })).toString("base64url");
  const sig = createHmac("sha256", process.env.APP_PASSWORD || "x").update(body).digest("hex");
  return "u." + body + "." + sig;
}
function verifyUserToken(tok) {
  if (!process.env.APP_PASSWORD || !tok || !tok.startsWith("u.")) return null;
  const parts = tok.split(".");
  if (parts.length !== 3) return null;
  const expect = createHmac("sha256", process.env.APP_PASSWORD).update(parts[1]).digest("hex");
  if (parts[2] !== expect) return null;
  try {
    const p = JSON.parse(Buffer.from(parts[1], "base64url").toString());
    if (!p.e || Date.now() > p.e) return null;
    return p;
  } catch (e) { return null; }
}
// Resolve who is calling. House token → owner. User token → must still exist
// in the user store and not be revoked (so Revoke works instantly, even for
// tokens already issued). Returns { role, name, email, userId } or null.
async function getAuthEarly(req) { return getAuth(req); }
async function getAuth(req) {
  if (!process.env.APP_PASSWORD) return { role: "Owner / Admin", name: "", email: "", userId: null, house: true };
  const tok = req.headers["x-app-token"] || "";
  if (tok === appToken()) return { role: "Owner / Admin", name: "", email: "", userId: null, house: true };
  const p = verifyUserToken(tok);
  if (!p) return null;
  const users = (await kvGet("lavalle_users")) || [];
  const u = users.find((x) => x.id === p.u);
  if (!u || u.revoked || !u.hash) return null;
  return { role: u.role, name: u.name, email: u.email, userId: u.id, house: false, pages: u.pages || null, denySegs: u.denySegs || null };
}
// Per-person page overrides: null = the role's default set; an array = exactly
// these tabs. Unknown ids are dropped; an empty result falls back to null.
const PAGE_IDS = ["brain", "profit", "ads", "inventory", "growth", "content", "roadmap", "materials", "ai"];
function cleanPages(v) {
  if (!Array.isArray(v)) return null;
  const out = v.filter((x) => PAGE_IDS.includes(x));
  return out.length ? out : null;
}
const ownerRole = (auth) => !!(auth && /^owner/i.test(auth.role || ""));
// HER RULE (Oct 29 2026, hardened Nov 6, repeated Nov 11 2026: "none of
// courtneys posts should have text on them on days assigned to her because she
// makes up her own. We had talked about this."). Courtney writes and posts her
// own captions, so nothing we generate may land on a card assigned to her -
// not a caption, not hashtags, and not a post asset (a parked N.jpg turns the
// card's OPEN REEL button into an offer to post a still). The sweeps kept
// re-filling these every 15 minutes, which is why it came back; every writer
// below checks this first.
const isCourtneyCard = (c) => !!(c && (c.labels || []).some((lb) => /^courtney$/i.test((typeof lb === "string" ? lb : (lb && lb.n)) || "")));

// TikTok tokens: KV holds {open_id: token} per environment. Early builds stored
// a single token object at the top level — migrate that shape on read.
const tiktokAccounts = (v) => (!v ? {} : v.access_token ? { [v.open_id]: v } : v);
// Instagram tokens: same shape, keyed by user_id.
const igAccounts = (v) => (!v ? {} : v.access_token ? { [v.user_id]: v } : v);

// ── Instagram content publishing ─────────────────────────────────────────────
// Two-step Graph flow: create a media container, wait for it to process, then
// publish it. Returns {ok, mediaId} or {ok:false, error}.
const APP_ORIGIN = "https://lavalle-haus-os.vercel.app";

// Each destination wants a different shape, and handing over the wrong one gets
// the photo letterboxed with black bars:
//   igfeed   → Instagram feed. 4:5 is the tallest it allows and 1.91:1 the
//              widest; anything outside gets centre-cropped back into range.
//   vertical → full-screen 9:16 for a Reel cover or a TikTok post.
// Anything else passes the original bytes straight through.
async function fitImage(buf, ctype, mode) {
  const m = String(mode || "");
  if (m !== "igfeed" && m !== "vertical" && m !== "thumb") return { buf, ctype };
  try {
    const Jimp = (await import("jimp")).default;
    const img = await Jimp.read(buf);
    const ar = img.getWidth() / img.getHeight();
    if (m === "thumb") { if (img.getWidth() > 480) img.resize(480, Jimp.AUTO); img.quality(80); return { buf: await img.getBufferAsync(Jimp.MIME_JPEG), ctype: "image/jpeg" }; }
    if (m === "vertical") img.cover(1080, 1920);
    else if (ar < 0.8) img.cover(1080, 1350);
    else if (ar > 1.91) img.cover(1080, Math.round(1080 / 1.91));
    else if (img.getWidth() > 1080) img.resize(1080, Jimp.AUTO);
    // ALWAYS re-encode to a bounded 1080px JPEG. An in-range photo used to be
    // passed through untouched, which meant a full-size Drive original — one of
    // The Fold's covers came out at 8.4MB — and Instagram rejects anything over
    // 8MB, so the post silently never went out. 1080 is all Instagram serves.
    img.quality(88);
    return { buf: await img.getBufferAsync(Jimp.MIME_JPEG), ctype: "image/jpeg" };
  } catch {
    return { buf, ctype }; // never fail a post over a resize
  }
}

// A card's cover can be a Drive reference, a Drive share link, or an inline
// data: copy saved into the board blob. Those inline copies are downscaled,
// re-compressed JPEGs — posting them is what made feed photos look soft. So the
// ORIGINAL file in Drive always wins: full-resolution bytes streamed through
// our own Google token, with igfeed cropping done server-side. card.coverUrl
// (the "Open cover photo in Drive" target) is a valid source too, which is how
// a card with a blurry inline cover still posts sharp.
function driveIdFrom(s) {
  if (typeof s !== "string" || s.startsWith("data:")) return null;
  if (s.includes("/folders/")) return null; // a folder of slides is not a photo
  // Media-store refs carry an id= too — but it's OUR id, not Drive's. Treating
  // it as a Drive file built a URL to a nonexistent file, so Instagram fetched
  // a 404 page as the "cover" and errored every Lavalle Sisters reel.
  if (s.includes("op=media") || s.includes("/cover/")) return null;
  const m = s.match(/[?&]id=([-\w]{20,})/) || s.match(/\/d\/([-\w]{20,})/)
    || (s.includes("drive.google.com") ? s.match(/([-\w]{25,})/) : null);
  return m ? m[1] : null;
}
// /boards-media/*.jpg are 300px board previews — fine for a card tile, far below
// Instagram's 1080px. Never let one of these be what actually gets posted.
const isLowResPreview = (u) => typeof u === "string" && u.includes("/boards-media/");
// fit: "igfeed" for a feed photo or carousel slide, "vertical" for a Reel cover
// (9:16). A card can be a carousel on Instagram and a video on TikTok, so the
// shape is decided by what's being posted, not by the card.
// IG caption = caption + hashtags (her rule Sep 7: hashtags go to Instagram
// too, no longer TikTok-only)
function igCaption(card) { const d = (card.desc || "").trim(), t = (card.tags || "").trim(); return t ? (d ? d + "\n\n" + t : t) : d; }
// ── The hashtag bank, read as niches (her ask Nov 21 2026) ──────────────────
// The "Hashtags" card on each brand board IS the bank — she curates it by
// hand and always has. This reads its text as GROUPS so the card sheet can
// offer "pick your niche, then pick your tags" instead of a wall of words.
// Convention, which is just how she already writes it: a line ending in a
// colon names a niche, the #tags under it (or after it on the same line)
// belong to that niche, and any prose in between is kept as the group's note.
// A niche ending in "(auto)" is written by the app, not by her. Markdown
// escapes (\#) survive a round trip through the card editor, so they're
// unescaped first.
// Every column that carries a "Hashtags" card carries the same bank: the live
// cycle's column ("Schedule 1-21") and any proposal column copied from it. The
// live one answers first, and the auto lines are written to all of them, so a
// cycle rotation can't hand her a stale copy.
function hashBankCards(bd) {
  const cards = ((bd && bd.cards) || []).filter((c) => c && !c._deleted && /^hashtags\b/i.test((c.name || "").trim()));
  const liveId = (((bd && bd.lists) || []).find((l) => /^schedule 1-21$/i.test(String(l.name || "").trim())) || {}).id;
  return cards.sort((x, y) => (y.listId === liveId ? 1 : 0) - (x.listId === liveId ? 1 : 0));
}

function hashBankParse(desc) {
  const groups = [];
  let cur = null;
  const flush = () => { if (cur && cur.tags.length) groups.push(cur); cur = null; };
  const open = (niche) => {
    const auto = /\(auto\)\s*$/i.test(niche);
    cur = { niche: niche.replace(/\s*\(auto\)\s*$/i, "").trim() || "General", auto, note: "", tags: [] };
  };
  const eat = (text) => {
    if (!cur) open("General");
    for (const t of (String(text).match(/#[A-Za-z0-9_]+/g) || [])) {
      const lo = t.toLowerCase();
      if (!cur.tags.some((x) => x.toLowerCase() === lo)) cur.tags.push(t);
    }
    const prose = String(text).replace(/#[A-Za-z0-9_]+/g, "").replace(/^\^+/, "").replace(/\s+/g, " ").trim();
    if (prose.length > 12) cur.note = (cur.note ? cur.note + " " : "") + prose;
  };
  for (const raw of String(desc || "").split(/\n/)) {
    const line = raw.replace(/\\#/g, "#").trim();
    if (!line) continue;
    const head = /^([A-Za-z][^:#\n]{0,44}):\s*(.*)$/.exec(line);
    // "https:" and friends are not niche headings
    if (head && !/^https?$/i.test(head[1]) && !/^\/\//.test(head[2])) {
      flush(); open(head[1]);
      if (head[2]) eat(head[2]);
      continue;
    }
    eat(line);
  }
  flush();
  return groups;
}
function cardCoverUrl(card, bKey, fit = "igfeed") {
  // assetUrl is deliberately NOT consulted: on a [reel] card it points at the
  // .mov, and handing Instagram a video as a photo fails the post.
  const id = driveIdFrom(card.cover) || driveIdFrom(card.coverUrl);
  if (id) return APP_ORIGIN + "/api/data?op=drive_img&id=" + id + "&fit=" + fit;
  if (typeof card.cover === "string") {
    if (card.cover.startsWith("data:")) return APP_ORIGIN + "/api/data?op=card_media&board=" + encodeURIComponent(bKey) + "&card=" + encodeURIComponent(card.id);
    // Media-store and drive_img refs both understand ?fit=; anything else is
    // left alone so a plain static file isn't handed a parameter it ignores.
    if (card.cover.startsWith("/")) {
      const shapeable = card.cover.includes("op=drive_img") || card.cover.includes("op=media");
      return APP_ORIGIN + card.cover + (shapeable ? "&fit=" + fit : "");
    }
    if (card.cover.startsWith("http")) return card.cover;
  }
  return null;
}

async function igPublishPhoto(tok, imageUrl, caption) {
  const base = "https://graph.instagram.com/v23.0";
  const create = await fetch(`${base}/${tok.user_id}/media`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ image_url: imageUrl, caption: caption || "", access_token: tok.access_token }),
  });
  const cd = await create.json();
  if (!cd.id) return { ok: false, error: "container: " + JSON.stringify(cd.error || cd).slice(0, 220) };
  for (let i = 0; i < 10; i++) {
    const s = await (await fetch(`${base}/${cd.id}?fields=status_code&access_token=${encodeURIComponent(tok.access_token)}`)).json();
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR") return { ok: false, error: "processing failed — check the image URL is public JPEG" };
    await new Promise((z) => setTimeout(z, 2000));
  }
  const pub = await fetch(`${base}/${tok.user_id}/media_publish`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ creation_id: cd.id, access_token: tok.access_token }),
  });
  const pd = await pub.json();
  if (!pd.id) return { ok: false, error: "publish: " + JSON.stringify(pd.error || pd).slice(0, 220) };
  return { ok: true, mediaId: pd.id };
}

// Publish a Reel. Video processing is async, so this creates the container (or
// reuses one from a prior run via `existingContainer`), polls up to ~40s within
// the 60s function budget, then publishes. If it's still processing when the
// budget runs out, it returns { pending, containerId } so a later sweep finishes
// it — no re-upload, no double post. The video is served publicly by drive_video.

// Instagram fetches cover_url itself and errors the whole Reel container if that
// fetch is slow or unhappy. Our cover endpoint re-reads Drive and re-crops on
// every hit (~2-3s), so bake it ONCE into the media store and hand Instagram a
// static URL it can pull instantly. Keyed by source, so it's baked one time.
async function bakeCover(sourceUrl) {
  if (!sourceUrl) return null;
  try {
    const key = "bakedcover_" + createHash("sha1").update(sourceUrl).digest("hex").slice(0, 24);
    const existing = await kvGet(key);
    if (existing && existing.url) {
      // Covers baked before the clean-path fix are cached with the old
      // query-string URL — the very thing Meta rejects. Upgrade in place.
      const old = existing.url.match(/op=media&id=([A-Za-z0-9_-]+)/);
      if (old) {
        const upgraded = APP_ORIGIN + "/cover/" + old[1] + ".jpg";
        await kvSet(key, { url: upgraded, at: new Date().toISOString() });
        return upgraded;
      }
      return existing.url;
    }
    const r = await fetch(sourceUrl);
    if (!r.ok) return sourceUrl;
    const buf = Buffer.from(await r.arrayBuffer());
    const id = "m" + randomBytes(10).toString("hex");
    await mediaStore(id, "image/jpeg", buf);
    // Hand Instagram a clean ".jpg" path, not a query string. A cover_url of
    // /api/data?op=media&id=... made Meta reject EVERY Reel container with a
    // bare "ERROR"; the identical image at /cover/<id>.jpg is accepted.
    const url = APP_ORIGIN + "/cover/" + id + ".jpg";
    await kvSet(key, { url, at: new Date().toISOString() });
    // Warm the CDN so Meta's impatient fetcher gets an edge-cached answer in
    // milliseconds, not a 2s cold serverless render. The media op serves
    // immutable cache headers, so two fetches pin it at the edge.
    try { await fetch(url); await fetch(url); } catch {}
    return url;
  } catch { return sourceUrl; }
}

async function igPublishReel(tok, videoUrl, caption, existingContainer, coverUrl) {
  const base = "https://graph.instagram.com/v23.0";
  let cid = existingContainer;
  if (!cid) {
    const params = { media_type: "REELS", video_url: videoUrl, caption: caption || "", share_to_feed: "true", access_token: tok.access_token };
    if (coverUrl) params.cover_url = coverUrl; // use the card's assigned cover photo as the Reel cover
    const create = await fetch(`${base}/${tok.user_id}/media`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
    const cd = await create.json();
    if (!cd.id) return { ok: false, error: "container: " + JSON.stringify(cd.error || cd).slice(0, 220) };
    cid = cd.id;
  }
  // Poll BRIEFLY, then hand back `pending` with the container id so a later
  // sweep can resume it. This used to wait ~40s inside one request; for a big
  // Reel that outran the function's own time limit, so it died before saving the
  // container id — and because it never returned, the publish lock was never
  // released either. Every retry then hit the lock and the post never went out.
  let status = "";
  for (let i = 0; i < 4; i++) {
    // ask for `status` as well: status_code is just ERROR, while `status`
    // carries Instagram's actual reason (bad cover_url, download failed, …)
    const s = await (await fetch(`${base}/${cid}?fields=status_code,status&access_token=${encodeURIComponent(tok.access_token)}`)).json();
    status = s.status_code;
    if (status === "FINISHED") break;
    if (status === "ERROR" || status === "EXPIRED") return { ok: false, error: "Instagram rejected the video (" + status + "): " + String(s.status || "no detail given").slice(0, 300) };
    if (i < 3) await new Promise((z) => setTimeout(z, 2500));
  }
  if (status !== "FINISHED") return { ok: false, pending: true, containerId: cid };
  const pub = await fetch(`${base}/${tok.user_id}/media_publish`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ creation_id: cid, access_token: tok.access_token }),
  });
  const pd = await pub.json();
  if (!pd.id) return { ok: false, error: "publish: " + JSON.stringify(pd.error || pd).slice(0, 220) };
  return { ok: true, mediaId: pd.id };
}

// Publish a Carousel: one child container per slide image, then a parent CAROUSEL
// container, then publish. Instagram uses the first slide as the grid cover.
// Images are small so this completes in one pass (no async sweeps needed).
async function igPublishCarousel(tok, imageUrls, caption) {
  const base = "https://graph.instagram.com/v23.0";
  const children = [];
  for (const url of imageUrls) {
    const cr = await fetch(`${base}/${tok.user_id}/media`, {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ image_url: url, is_carousel_item: "true", access_token: tok.access_token }),
    });
    const cd = await cr.json();
    if (!cd.id) return { ok: false, error: "carousel slide: " + JSON.stringify(cd.error || cd).slice(0, 180) };
    children.push(cd.id);
  }
  const pr = await fetch(`${base}/${tok.user_id}/media`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ media_type: "CAROUSEL", children: children.join(","), caption: caption || "", access_token: tok.access_token }),
  });
  const pd = await pr.json();
  if (!pd.id) return { ok: false, error: "carousel container: " + JSON.stringify(pd.error || pd).slice(0, 180) };
  for (let i = 0; i < 12; i++) {
    const s = await (await fetch(`${base}/${pd.id}?fields=status_code&access_token=${encodeURIComponent(tok.access_token)}`)).json();
    if (s.status_code === "FINISHED") break;
    if (s.status_code === "ERROR") return { ok: false, error: "carousel processing ERROR" };
    await new Promise((z) => setTimeout(z, 2000));
  }
  const pub = await fetch(`${base}/${tok.user_id}/media_publish`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ creation_id: pd.id, access_token: tok.access_token }),
  });
  const pubd = await pub.json();
  if (!pubd.id) return { ok: false, error: "carousel publish: " + JSON.stringify(pubd.error || pubd).slice(0, 180) };
  return { ok: true, mediaId: pubd.id };
}

// Transcode a video to H.264 MP4 via Cloudinary so Instagram's Reel API accepts
// it (phone .mov files are usually HEVC, which IG rejects). First call uploads
// the source (from drive_video) and kicks off the transform; later calls poll
// the derived MP4 URL. Returns { mp4Url } when ready, { converting, publicId }
// while transcoding, or { error }. publicId threads the job across sweeps.
// Mux (pay-as-you-go, no size cap). First call creates an asset from the source
// (drive_video) with an H.264 MP4 rendition; later calls poll until ready.
const MUX_ID = () => process.env.MUX_TOKEN_ID || process.env.MUXTOKENID;
const MUX_SECRET = () => process.env.MUX_TOKEN_SECRET || process.env.MUXTOKENSECRET;
async function muxConvert(sourceUrl, jobId) {
  const id = MUX_ID(), secret = MUX_SECRET();
  if (!id || !secret) return { error: "Mux isn't set up yet — add MUX_TOKEN_ID / MUX_TOKEN_SECRET in Vercel" };
  const auth = "Basic " + Buffer.from(id + ":" + secret).toString("base64");
  if (!jobId) {
    const r = await fetch("https://api.mux.com/video/v1/assets", {
      method: "POST", headers: { Authorization: auth, "Content-Type": "application/json" },
      body: JSON.stringify({ input: sourceUrl, playback_policy: ["public"], mp4_support: "capped-1080p" }),
    });
    const d = await r.json();
    if (!d.data || !d.data.id) return { error: "mux create: " + JSON.stringify(d.error || d).slice(0, 200) };
    return { converting: true, jobId: d.data.id };
  }
  const r = await fetch("https://api.mux.com/video/v1/assets/" + jobId, { headers: { Authorization: auth } });
  const d = await r.json();
  const a = d.data;
  if (!a) return { error: "mux: asset not found" };
  if (a.status === "errored") return { error: "mux processing errored — " + JSON.stringify(a.errors || {}).slice(0, 140) };
  if (a.status !== "ready") return { converting: true, jobId };
  const pb = (a.playback_ids || []).find((x) => x.policy === "public") || (a.playback_ids || [])[0];
  if (!pb) return { converting: true, jobId };
  const mp4Url = "https://stream.mux.com/" + pb.id + "/capped-1080p.mp4"; // static rendition; 404s until ready
  const h = await fetch(mp4Url, { headers: { Range: "bytes=0-1" } });
  if (h.ok || h.status === 206) return { mp4Url, jobId };
  return { converting: true, jobId };
}
async function muxDelete(jobId) {
  const id = MUX_ID(), secret = MUX_SECRET();
  if (!id || !secret || !jobId) return;
  try { await fetch("https://api.mux.com/video/v1/assets/" + jobId, { method: "DELETE", headers: { Authorization: "Basic " + Buffer.from(id + ":" + secret).toString("base64") } }); } catch {}
}
// Cloudinary alternate (free tier, ~100MB video cap).
async function cloudinaryConvert(sourceUrl, jobId) {
  const cloud = process.env.CLOUDINARY_CLOUD_NAME, key = process.env.CLOUDINARY_API_KEY, secret = process.env.CLOUDINARY_API_SECRET;
  if (!cloud || !key || !secret) return { error: "Cloudinary isn't set up" };
  const xform = "vc_h264,ac_aac,f_mp4";
  const derivedUrl = (pid) => `https://res.cloudinary.com/${cloud}/video/upload/${xform}/${pid}.mp4`;
  const ready = async (pid) => { const h = await fetch(derivedUrl(pid), { headers: { Range: "bytes=0-1" } }); return h.ok || h.status === 206; };
  if (jobId) {
    if (await ready(jobId)) return { mp4Url: derivedUrl(jobId), jobId };
    return { converting: true, jobId };
  }
  const ts = Math.floor(Date.now() / 1000);
  const signature = createHash("sha1").update(`timestamp=${ts}${secret}`).digest("hex");
  const r = await fetch(`https://api.cloudinary.com/v1_1/${cloud}/video/upload`, {
    method: "POST",
    body: new URLSearchParams({ file: sourceUrl, api_key: key, timestamp: String(ts), signature }),
  });
  const d = await r.json();
  if (!d.public_id) return { error: "cloudinary: " + JSON.stringify(d.error || d).slice(0, 200) };
  if (await ready(d.public_id)) return { mp4Url: derivedUrl(d.public_id), jobId: d.public_id };
  return { converting: true, jobId: d.public_id };
}
// Pick whichever transcoder is configured (Mux preferred), else signal "none".
async function videoTranscode(sourceUrl, jobId) {
  if (MUX_ID() && MUX_SECRET()) return muxConvert(sourceUrl, jobId);
  if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET) return cloudinaryConvert(sourceUrl, jobId);
  return { none: true };
}

// Publish every armed, due grid item (or one specific item when `only` is set).
// Mutates the lavalle_data blob in KV and returns a summary.
async function publishDueItems(only) {
  const data = (await kvGet("lavalle_data")) || null;
  const blob = Array.isArray(data) ? data[0] : data;
  if (!blob || !blob.gridPlanner) return { published: 0, failed: [], note: "no grid data" };
  const tokens = Object.values(igAccounts(await kvGet("instagram_oauth")));
  // Dedupe ledger: survives the app clobbering grid state from a stale tab, so
  // a post can never fire twice even if pub.status gets reverted client-side.
  const ledger = (await kvGet("lavalle_published")) || {};
  const now = Date.now();
  const results = { published: 0, failed: [], skipped: 0, items: [] };
  let changed = false, ledgerChanged = false;
  for (const feed of blob.gridPlanner.feeds || []) {
    const tok = tokens.find((t) => (t.username || "").toLowerCase() === (feed.account || "").toLowerCase());
    const board = blob.boards && blob.boards[feed.boardKey];
    const cards = {}; ((board && board.cards) || []).forEach((x) => { cards[x.id] = x; });
    for (const it of feed.items || []) {
      const isOnly = only && only.feedId === feed.id && only.cardId === it.cardId;
      if (only && !isOnly) continue;
      // "Post now" (only) works regardless of pub state — the client may not
      // have synced yet; the ledger below still guarantees no double-post.
      const p = it.pub || (isOnly ? { at: new Date().toISOString(), auto: false, status: "scheduled" } : null);
      if (!p || p.status !== "scheduled") continue;
      const ledgerKey = feed.id + ":" + it.cardId;
      if (ledger[ledgerKey]) {
        // Already went out in a previous run — re-mark the item, never re-post.
        it.pub = { ...p, status: "published", mediaId: ledger[ledgerKey].mediaId, publishedAt: ledger[ledgerKey].at };
        it.live = true; // once posted, drop out of the Planning grid → Live view
        results.items.push({ feedId: feed.id, cardId: it.cardId, ok: true, mediaId: ledger[ledgerKey].mediaId, publishedAt: ledger[ledgerKey].at, already: true });
        changed = true;
        continue;
      }
      if (p.status === "scheduled" && !only && (!p.auto || !p.at || new Date(p.at).getTime() > now)) { results.skipped++; continue; }
      const card = cards[it.cardId] || {};
      const fail = (error) => { it.pub = { ...p, status: "failed", error, failedAt: new Date().toISOString() }; results.failed.push({ card: card.name || it.cardId, error }); results.items.push({ feedId: feed.id, cardId: it.cardId, ok: false, error }); changed = true; };
      if (!tok) { fail("no Instagram token for @" + feed.account); continue; }
      if (/reel|video/i.test((card.name || "").match(/\[(.+?)\]/)?.[1] || "")) { fail("video/Reel posting isn't wired up yet — post this one manually"); continue; }
      const imageUrl = it.src ? "https://lavalle-haus-os.vercel.app" + it.src : "https://drive.google.com/thumbnail?id=" + it.driveId + "&sz=w2000";
      if (!(await kvClaim("claim:" + ledgerKey))) { results.skipped++; results.items.push({ boardKey: bKey, cardId: card.id, ok: false, skipped: "another publish attempt is still holding this post — try again in a minute" }); continue; } // another runner owns this post
      const r = await igPublishPhoto(tok, imageUrl, igCaption(card));
      if (r.ok) {
        const publishedAt = new Date().toISOString();
        ledger[ledgerKey] = { mediaId: r.mediaId, at: publishedAt };
        ledgerChanged = true;
        await kvSet("lavalle_published", ledger); // persist immediately — dedupe beats blob consistency
        it.pub = { ...p, status: "published", mediaId: r.mediaId, publishedAt };
        it.live = true; // once posted, drop out of the Planning grid → Live view
        card.done = true;
        results.published++;
        results.items.push({ feedId: feed.id, cardId: it.cardId, ok: true, mediaId: r.mediaId, publishedAt });
        changed = true;
      } else { await kvDel("claim:" + ledgerKey); fail(r.error); }
    }
  }
  // Board cards can publish too (card.pub, set from the card sheet) — same
  // rules as grid items, media = the card's cover photo.
  for (const [bKey, board] of Object.entries(blob.boards || {})) {
    if (bKey.startsWith("_") || !board || !board.cards) continue;
    for (const card of board.cards) {
      const isOnly = only && only.boardKey === bKey && only.cardId === card.id;
      if (only && !isOnly) continue;
      let p = card.pub || (isOnly ? { at: new Date().toISOString(), auto: false, status: "scheduled", account: only.account } : null);
      // "Post now" (isOnly) forces a fresh attempt even from a failed/old state —
      // otherwise a failed card could never be retried. Already-published stays
      // safe via the ledger check below (no double post).
      // Retrying a FAILED post starts clean — otherwise we re-poll the upload
      // Instagram already rejected and fail identically. But a post that's still
      // uploading keeps its container, or every retry restarts from zero and it
      // can never finish.
      if (isOnly && p && p.status !== "processing" && p.status !== "converting") {
        p = { ...p, status: "scheduled", error: null, ...(p.status === "failed" ? { containerId: undefined } : {}) };
      }
      if (!p || (p.status !== "scheduled" && p.status !== "processing" && p.status !== "converting")) continue;
      // Instagram is opt-in per card. A TikTok-only post (dest.ig === false) is
      // handed to Plann for TikTok and must never auto-post to Instagram.
      if (card.dest && card.dest.ig === false) { results.skipped++; continue; }
      if (isOnly && only.account) p.account = only.account;
      // Lock the posting account to the board's brand, so a Lavalle Sisters board
      // always posts to @lavallesisters, a The Fold board to @thefoldlabel, and a
      // Lavalle Haus board to @refilleryhaus — regardless of what was stored.
      {
        const bn = board.name || "";
        const brandAcct = /lavalle\s*sisters/i.test(bn) ? "lavallesisters"
          : /the\s*fold|^tf\b/i.test(bn) ? "thefoldlabel"
          : /lavalle\s*haus|refillery|^lh\b/i.test(bn) ? "refilleryhaus" : null;
        if (brandAcct) p = { ...p, account: brandAcct };
      }
      const ledgerKey = "card:" + bKey + ":" + card.id;
      if (ledger[ledgerKey]) {
        card.pub = { ...p, status: "published", mediaId: ledger[ledgerKey].mediaId, publishedAt: ledger[ledgerKey].at };
        results.items.push({ boardKey: bKey, cardId: card.id, ok: true, mediaId: ledger[ledgerKey].mediaId, publishedAt: ledger[ledgerKey].at, already: true });
        changed = true;
        continue;
      }
      if (p.status === "scheduled" && !only && (!p.auto || !p.at || new Date(p.at).getTime() > now)) { results.skipped++; continue; }
      const fail = (error) => { card.pub = { ...p, status: "failed", error, failedAt: new Date().toISOString() }; results.failed.push({ card: card.name || card.id, error }); results.items.push({ boardKey: bKey, cardId: card.id, ok: false, error }); changed = true; };
      const tok = tokens.find((t) => (t.username || "").toLowerCase() === (p.account || "").toLowerCase());
      if (!tok) { fail("no Instagram token for @" + (p.account || "?")); continue; }
      // Carousel → post the slides from the linked folder in order (IG uses slide
      // 1 as the grid cover). "IG static / TT carousel" cards stay single-image.
      const fmt = (card.name || "").match(/\[(.+?)\]/)?.[1] || "";
      if (/carousel/i.test(fmt) && !/static/i.test(fmt) && !/reel/i.test(fmt)) {
        const folderId = ((card.assetUrl || "").match(/folders\/([-\w]{20,})/) || [])[1];
        if (!folderId) { fail("no carousel folder linked — link the folder of slides to the card"); continue; }
        const token = await googleToken();
        if (!token) { fail("google_not_connected"); continue; }
        const slides = (await driveListFolder(folderId, token)).filter((f) => !f.folder)
          .sort((a, b) => ((parseInt(a.name) || 999) - (parseInt(b.name) || 999)) || a.name.localeCompare(b.name)).slice(0, 10);
        if (slides.length < 2) { fail("carousel needs at least 2 slides in the linked folder (found " + slides.length + ")"); continue; }
        const imageUrls = slides.map((f) => "https://lavalle-haus-os.vercel.app/api/data?op=drive_img&id=" + f.id + "&fit=igfeed");
        const ccap = igCaption(card);
        if (!(await kvClaim("claim:" + ledgerKey))) { results.skipped++; results.items.push({ boardKey: bKey, cardId: card.id, ok: false, skipped: "another publish attempt is still holding this post — try again in a minute" }); continue; }
        const cr = await igPublishCarousel(tok, imageUrls, ccap);
        if (cr.ok) {
          const publishedAt = new Date().toISOString();
          ledger[ledgerKey] = { mediaId: cr.mediaId, at: publishedAt };
          await kvSet("lavalle_published", ledger);
          card.pub = { ...p, status: "published", mediaId: cr.mediaId, publishedAt };
          card.done = true;
          results.published++;
          results.items.push({ boardKey: bKey, cardId: card.id, ok: true, mediaId: cr.mediaId, publishedAt });
        } else { await kvDel("claim:" + ledgerKey); fail(cr.error); }
        changed = true;
        continue;
      }
      // Reel/video → the async Reel flow (create container → wait for IG to
      // process the video → publish). The video is the card's linked .mov,
      // streamed publicly by drive_video. May span sweeps via p.containerId.
      if (/reel|video/i.test((card.name || "").match(/\[(.+?)\]/)?.[1] || "")) {
        const reelId = ((card.assetUrl || "").match(/\/d\/([-\w]{20,})/) || [])[1];
        if (!reelId) { fail("no Reel video file is linked — the card points at a folder, not a .mov; link the file first"); continue; }
        const rcap = igCaption(card);
        // Auto-convert the .mov to H.264 MP4 (Cloudinary) before Instagram — IG's
        // Reel API rejects HEVC. Skip if already converted (p.mp4Url).
        let videoUrl = p.mp4Url;
        if (!videoUrl) {
          const src = "https://lavalle-haus-os.vercel.app/api/data?op=drive_video&id=" + reelId;
          const conv = await videoTranscode(src, p.convId);
          if (conv.none) { videoUrl = src; } // no transcoder configured — post the file as-is (works when it's already H.264 MP4)
          else if (conv.error) { fail(conv.error); continue; }
          else if (conv.converting) { card.pub = { ...p, status: "converting", convId: conv.jobId }; results.items.push({ boardKey: bKey, cardId: card.id, ok: false, processing: true, converting: true }); changed = true; continue; }
          else { videoUrl = conv.mp4Url; p = { ...p, mp4Url: conv.mp4Url, convId: conv.jobId }; }
        }
        // The Reel cover = the card's assigned cover photo (else IG picks a video frame).
        // A Reel plays full-screen, so its cover is 9:16 — cropping it to the
        // feed's 4:5 left the thumbnail cut off at top and bottom.
        const coverImageUrl = (only && only.noCover) ? null : await bakeCover(cardCoverUrl(card, bKey, "vertical"));
        if (!(await kvClaim("claim:" + ledgerKey))) { results.skipped++; results.items.push({ boardKey: bKey, cardId: card.id, ok: false, skipped: "another publish attempt is still holding this post — try again in a minute" }); continue; }
        const rr = await igPublishReel(tok, videoUrl, rcap, p.containerId, coverImageUrl);
        if (rr.ok) {
          const publishedAt = new Date().toISOString();
          ledger[ledgerKey] = { mediaId: rr.mediaId, at: publishedAt };
          await kvSet("lavalle_published", ledger);
          await muxDelete(p.convId); // reel is live — drop the temp Mux asset so it doesn't accrue storage
          card.pub = { ...p, status: "published", mediaId: rr.mediaId, publishedAt, containerId: undefined, convId: undefined, mp4Url: undefined };
          card.done = true;
          results.published++;
          results.items.push({ boardKey: bKey, cardId: card.id, ok: true, mediaId: rr.mediaId, publishedAt });
        } else if (rr.pending) {
          await kvDel("claim:" + ledgerKey); // not posted yet — let the next sweep finish it
          card.pub = { ...p, status: "processing", containerId: rr.containerId };
          results.items.push({ boardKey: bKey, cardId: card.id, ok: false, processing: true, containerId: rr.containerId });
        } else { await kvDel("claim:" + ledgerKey); fail(rr.error); }
        changed = true;
        continue;
      }
      const imageUrl = cardCoverUrl(card, bKey);
      if (!imageUrl) { fail("card needs a cover photo to post"); continue; }
      // Better a visible failure she can fix than a soft 300px photo on the
      // brand's feed, which can only be undone by deleting the post.
      if (isLowResPreview(imageUrl)) { fail("cover is only a 300px board preview — link the full-size photo from Drive on this card, then re-schedule"); continue; }
      const caption = igCaption(card);
      if (!(await kvClaim("claim:" + ledgerKey))) { results.skipped++; results.items.push({ boardKey: bKey, cardId: card.id, ok: false, skipped: "another publish attempt is still holding this post — try again in a minute" }); continue; }
      const r = await igPublishPhoto(tok, imageUrl, caption);
      if (r.ok) {
        const publishedAt = new Date().toISOString();
        ledger[ledgerKey] = { mediaId: r.mediaId, at: publishedAt };
        await kvSet("lavalle_published", ledger);
        card.pub = { ...p, status: "published", mediaId: r.mediaId, publishedAt };
        card.done = true;
        results.published++;
        results.items.push({ boardKey: bKey, cardId: card.id, ok: true, mediaId: r.mediaId, publishedAt });
        changed = true;
      } else { await kvDel("claim:" + ledgerKey); fail(r.error); }
    }
  }
  if (changed) await kvSet("lavalle_data", Array.isArray(data) ? [blob] : blob);
  return results;
}
const hashPassword = (pw, salt) => scryptSync(pw, salt, 64).toString("hex");
function passwordMatches(pw, salt, hash) {
  try {
    const a = Buffer.from(hashPassword(pw, salt), "hex");
    const b = Buffer.from(hash, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
  } catch (e) { return false; }
}

// ── PLAID (folded in here to stay under Vercel's 12-function Hobby cap) ─────────
const PLAID_ENV = process.env.PLAID_ENV || "production";
const PLAID_BASE =
  PLAID_ENV === "sandbox" ? "https://sandbox.plaid.com"
  : PLAID_ENV === "development" ? "https://development.plaid.com"
  : "https://production.plaid.com";
const PLAID_CLIENT_ID = process.env.PLAID_CLIENT_ID || "";
const PLAID_SECRET = process.env.PLAID_SECRET || "";
const PLAID_REDIRECT_URI = process.env.PLAID_REDIRECT_URI || "";
const PLAID_OPS = ["link_token", "exchange", "balances", "transactions", "items", "remove"];

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;
async function kvGet(key) {
  const r = await fetch(`${KV_URL}/get/${key}`, { headers: { Authorization: `Bearer ${KV_TOKEN}` } });
  const d = await r.json();
  if (!d || d.result == null) return null;
  try { return JSON.parse(d.result); } catch { return null; }
}
async function kvRawDiag(key) {
  // Oct 17 2026 outage forensics: show exactly what Upstash answers, instead of
  // kvGet's error-masking-as-null. Returns status + raw body head + host only.
  try {
    const r = await fetch(`${KV_URL}/get/${key}`, { headers: { Authorization: `Bearer ${KV_TOKEN}` } });
    const t = await r.text();
    return { key, status: r.status, bodyHead: t.slice(0, 300), bodyBytes: t.length, host: (KV_URL || "").replace(/^https?:\/\//, "").split("/")[0] };
  } catch (e) {
    return { key, fetchError: String(e).slice(0, 200), host: (KV_URL || "").replace(/^https?:\/\//, "").split("/")[0] };
  }
}
async function kvSet(key, value) {
  const r = await fetch(`${KV_URL}/set/${key}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${KV_TOKEN}` },
    body: JSON.stringify(value),
  });
  // Upstash answers 200 with {"error":"..."} when the store is full / the
  // request is too large. Surface it instead of pretending the write landed.
  let d = null; try { d = await r.json(); } catch {}
  if (!r.ok || (d && d.error)) { const msg = "kvSet " + key + " failed: " + (d && d.error ? d.error : r.status); console.error(msg); throw new Error(msg); }
}
// ── MEDIA STORE (Drive-backed since Oct 17 2026) ──────────────────────────────
// Images used to live as base64 INSIDE Redis (media_* keys) — the bulk of the
// store and the bandwidth that got the database suspended. New records keep a
// tiny pointer {type, driveId} in Redis; the bytes live in her Drive folder
// "Lavalle Haus OS — media store", so a dead database can never take the
// images with it. Old inline-b64 records keep working (read path takes both).
async function mediaDriveFolder(gt) {
  let fid = await kvGet("media_drive_folder_id");
  if (fid) return fid;
  const q = encodeURIComponent("name='Lavalle Haus OS — media store' and mimeType='application/vnd.google-apps.folder' and trashed=false");
  const f = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + q + "&fields=files(id)", { headers: { Authorization: "Bearer " + gt } })).json();
  fid = f.files && f.files[0] && f.files[0].id;
  if (!fid) fid = (await (await fetch("https://www.googleapis.com/drive/v3/files?fields=id", { method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Lavalle Haus OS — media store", mimeType: "application/vnd.google-apps.folder" }) })).json()).id;
  if (fid) await kvSet("media_drive_folder_id", fid);
  return fid;
}
async function mediaStore(id, ctype, buf) {
  try {
    const gt = await googleToken();
    if (!gt) throw new Error("no_google");
    const folder = await mediaDriveFolder(gt);
    if (!folder) throw new Error("no_folder");
    const ext = /png/.test(ctype) ? ".png" : /webp/.test(ctype) ? ".webp" : ".jpg";
    const bdy = "lhm" + buf.length.toString(36);
    const meta = JSON.stringify({ name: id + ext, parents: [folder] });
    const pre = `--${bdy}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bdy}\r\nContent-Type: ${ctype}\r\n\r\n`;
    const r = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": `multipart/related; boundary=${bdy}` }, body: Buffer.concat([Buffer.from(pre, "utf8"), buf, Buffer.from(`\r\n--${bdy}--`, "utf8")]) });
    const d = await r.json();
    if (!r.ok || !d.id) throw new Error("drive_upload " + (d.error && d.error.message));
    await kvSet("media_" + id, { type: ctype, driveId: d.id, bytes: buf.length, at: new Date().toISOString() });
    return { driveId: d.id };
  } catch (e) {
    // Drive down or disconnected: fall back to inline b64 so a cover is never
    // lost; op=media_migrate moves stragglers to Drive on its next pass.
    await kvSet("media_" + id, { type: ctype, b64: buf.toString("base64"), at: new Date().toISOString() });
    return { b64: true, err: String(e).slice(0, 120) };
  }
}
// Atomic publish claim (SET NX): only ONE runner in the whole fleet — cron,
// app-level advancers on any number of open devices, manual "post now" — can
// win the claim for a card, killing the duplicate-post race for good. TTL
// covers a crashed run; on a non-publishing outcome the claim is released.
// 3 minutes, not 30. This lock only needs to outlive ONE publish attempt — the
// ledger is what actually prevents a double post. At 30 minutes a run that died
// mid-publish (a timeout uploading a big Reel) left the card locked, and every
// retry for the next half hour was silently skipped: from the app it just looked
// like the post never went out.
async function kvClaim(key, ex = 180) {
  // The value belongs in the PATH. Sending it as the request body alongside
  // ?NX&EX made Upstash answer 400 "ERR syntax error" every time, so this
  // returned false on every call — and since a failed claim means "someone else
  // is publishing this", EVERY post was silently skipped. That is why nothing
  // published at all, on any board, once this lock was introduced.
  // Send the Redis command as a JSON array to the root endpoint. Both URL forms
  // (?NX&EX as query params, and value-in-path) came back "ERR syntax error"
  // from Upstash, which made every claim fail and every post get skipped.
  const r = await fetch(KV_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(["SET", key, "1", "NX", "EX", String(ex)]),
  });
  const d = await r.json().catch(() => ({}));
  return d.result === "OK";
}
async function kvDel(key) {
  await fetch(`${KV_URL}/del/${key}`, { method: "POST", headers: { Authorization: `Bearer ${KV_TOKEN}` } });
}
// Re-fetch the LIVE blob and transplant only the cards an op touched (matched
// by id; unknown ids are appended to their list). The long ops (cover renders,
// vision passes) used to kvSet their whole minutes-old snapshot at the end,
// wiping any human save made during the render window — that ate Courtney's
// reel link and captions (Aug 31). `extra(blob, board)` applies small
// non-card tweaks (board bg, hashtags card) on the fresh copy.
async function patchBoardCards(boardKey, patches, extra) {
  const raw = await kvGet("lavalle_data");
  const blob = Array.isArray(raw) ? raw[0] : raw;
  const bd = blob && blob.boards && blob.boards[boardKey];
  if (!bd) return false;
  for (const p of (patches || [])) {
    if (!p || !p.id) continue;
    const card = (bd.cards || []).find((c) => c && c.id === p.id);
    if (card && p.apply) { try { p.apply(card); card._touched = Date.now(); } catch (eA) {} } // _touched: per-card newest-edit-wins in the save merge
    else if (!card && p.append) bd.cards.push({ ...p.append, _touched: Date.now() });
  }
  try { if (extra) extra(blob, bd); } catch (eP) {}
  await kvSet("lavalle_data", Array.isArray(raw) ? [blob] : blob);
  return true;
}
// Cached Google access token — board covers stream through /api/data?op=drive_img
// which hits Drive per image, so refreshing the token every call would be brutal.
let _gCache = { token: null, exp: 0 };
async function googleToken() {
  const now = Date.now();
  if (_gCache.token && _gCache.exp > now + 30000) return _gCache.token;
  const gstate = (await kvGet("google_oauth")) || {};
  if (!gstate.refresh_token) return null;
  const tr = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID || "", client_secret: process.env.GOOGLE_CLIENT_SECRET || "", refresh_token: gstate.refresh_token, grant_type: "refresh_token" }),
  });
  const td = await tr.json();
  if (!td.access_token) return null;
  _gCache = { token: td.access_token, exp: now + (td.expires_in || 3500) * 1000 };
  return td.access_token;
}
async function driveListFolder(folderId, token) {
  const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
  const r = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: "Bearer " + token } });
  const d = await r.json();
  return (d.files || []).map((f) => ({ id: f.id, name: f.name, folder: (f.mimeType || "") === "application/vnd.google-apps.folder" }));
}
// HER RULE (Nov 29 2026): a snapshot never lands beside its older self.
// Every writer here used to POST blindly, or trash-then-POST, so a rotation that
// ran twice (Sep 7, Oct 12) left two files with the SAME name in the Grid Archive
// and the folder slowly filled with pairs she had to clean out by hand. Write
// through this instead: a file of that name in that folder is UPDATED IN PLACE,
// so its id stays put and Drive keeps the old bytes as a REVISION rather than as
// a second file. Pass prefix to match by name prefix ("1 —") instead of the
// whole name, for the live grids she is free to rename; her name is then kept.
// Any same-named strays already in the folder are trashed on the way past, so
// the folder self-heals on the next write.
async function drivePutByName(token, buf, name, folderId, mime, prefix) {
  const mt = mime || "image/jpeg";
  let hits = [];
  try {
    const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
    const d = await (await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&orderBy=createdTime&fields=files(id,name)&pageSize=400&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: "Bearer " + token } })).json();
    hits = (d.files || []).filter((f) => (prefix ? String(f.name || "").startsWith(prefix) : String(f.name || "") === name));
  } catch (eL) { hits = []; }
  if (hits.length) {
    for (const extra of hits.slice(1)) {
      try { await fetch("https://www.googleapis.com/drive/v3/files/" + extra.id + "?supportsAllDrives=true", { method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) }); } catch (eX) {}
    }
    const r = await fetch("https://www.googleapis.com/upload/drive/v3/files/" + hits[0].id + "?uploadType=media&supportsAllDrives=true&fields=id,name", { method: "PATCH", headers: { Authorization: "Bearer " + token, "Content-Type": mt }, body: buf });
    if (r.ok) return await r.json();
  }
  const bd = "lhp" + buf.length.toString(36);
  const meta = JSON.stringify({ name, parents: [folderId] });
  const pre = `--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bd}\r\nContent-Type: ${mt}\r\n\r\n`;
  return await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name", { method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": `multipart/related; boundary=${bd}` }, body: Buffer.concat([Buffer.from(pre, "utf8"), buf, Buffer.from(`\r\n--${bd}--`, "utf8")]) })).json();
}
// ── Completed-grid archive (Dec 26 2026) ─────────────────────────────────────
// When every card in a "Schedule N-M" column is ticked, the grid is finished.
// Her ask: back it up to Drive, then clear the board — but NOT by deleting the
// cards, which hold the only record of what was actually published (caption,
// hashtags, which cover went with which clip). So the cards MOVE to a "Posted"
// column and the Drive copy is the backstop.
//
// DELETION IS OFF. Her plan is to let two grids go through this, confirm the
// Drive archives are readable, and only then turn deletion on. When it is
// turned on it must keep the two-grids-retained rule and must refuse to delete
// unless that grid's archive folder is present with a full-length CSV.
const GRID_ARCHIVE_DELETE = false;
const GRID_ARCHIVE_ROOT = "1srMtXqkInJZdaSlJ_qnqRNg7TgqNURxP"; // TikTok Shop › December
const GRID_ARCHIVE_KEEP_GRIDS = 2;

async function driveEnsureFolder(token, name, parentId) {
  const q = encodeURIComponent(`'${parentId}' in parents and trashed = false and mimeType = 'application/vnd.google-apps.folder' and name = '${String(name).replace(/'/g, "\\'")}'`);
  try {
    const d = await (await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: "Bearer " + token } })).json();
    if (d.files && d.files[0]) return d.files[0];
  } catch (eF) {}
  const r = await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify({ name: String(name), mimeType: "application/vnd.google-apps.folder", parents: [parentId] }),
  });
  return await r.json();
}

function gridCsv(cards) {
  const esc = (v) => '"' + String(v == null ? "" : v).replace(/"/g, '""') + '"';
  const linkOf = (c, want) => ((c.links || []).find((l) => String(l.n || "").toLowerCase().startsWith(want)) || {}).u || "";
  const rows = [["Post", "Caption", "Hashtags", "Video link", "Cover link", "Labels", "Due", "Posted (ticked)"].map(esc).join(",")];
  for (const c of cards) {
    const desc = String(c.desc || "");
    const cut = desc.lastIndexOf("\n\n");
    const body = cut > -1 ? desc.slice(0, cut) : desc;
    const tags = cut > -1 ? desc.slice(cut + 2) : String(c.tags || "");
    rows.push([c.name, body, tags, linkOf(c, "video"), linkOf(c, "cover"),
      (c.labels || []).map((l) => l.n).join(" / "), c.due || "",
      c._touched ? new Date(c._touched).toISOString().slice(0, 10) : ""].map(esc).join(","));
  }
  return Buffer.from("\ufeff" + rows.join("\r\n"), "utf8"); // BOM so Sheets/Excel read the emoji ticks
}

// Returns a summary, or null when the column is not finished / cannot be archived.
// Never throws: a Drive outage must not block someone ticking a card.
async function archiveCompletedGrid(bd, list) {
  try {
    const cards = (bd.cards || []).filter((c) => c && c.listId === list.id && !c._deleted);
    if (cards.length < 2 || !cards.every((c) => c.done)) return null;
    const token = await googleToken();
    if (!token) return { error: "google_not_connected" };

    const root = await driveEnsureFolder(token, "Completed grids", GRID_ARCHIVE_ROOT);
    if (!root || !root.id) return { error: "archive_root_failed" };
    const sub = await driveEnsureFolder(token, String(list.name), root.id);
    if (!sub || !sub.id) return { error: "archive_folder_failed" };

    const csv = await drivePutByName(token, gridCsv(cards), String(list.name) + ".csv", sub.id, "text/csv");
    if (!csv || !csv.id) return { error: "csv_write_failed" };

    // the grid mockup itself — the Grid card whose name carries the same range
    let img = null;
    // Which Grid card carries this column's mockup. Columns are now named
    // "Grid 2 · Posts 1-21", and EVERY grid card's name contains "1-21", so a
    // plain range match would hand grid 2 the grid 3 image. Match the grid
    // number first; the range match is only the fallback for the older
    // "Schedule N-M" columns, which have no grid number to match on.
    const gn = String(list.name).match(/^grid\s*(\d+)/i);
    const m = String(list.name).match(/(\d+)\s*[-\u2013]\s*(\d+)/);
    if (gn || m) {
      const others = (bd.cards || []).filter((c) => c && !c._deleted && c.listId !== list.id);
      const gc = (gn && others.find((c) => new RegExp("^grid\\s*" + gn[1] + "\\b", "i").test(String(c.name || ""))))
        || (m && others.find((c) => new RegExp(m[1] + "\\s*[-\u2013]\\s*" + m[2]).test(String(c.name || ""))));
      const gid = gc && driveIdFrom(gc.cover || gc.coverUrl || "");
      if (gid) {
        try {
          const cp = await (await fetch("https://www.googleapis.com/drive/v3/files/" + gid + "/copy?supportsAllDrives=true&fields=id,name", {
            method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
            body: JSON.stringify({ name: String(list.name) + " grid.jpg", parents: [sub.id] }),
          })).json();
          if (cp && cp.id) img = cp.id;
        } catch (eC) {}
      }
    }

    // only now that Drive holds a copy: move the cards off the schedule column
    let posted = (bd.lists || []).find((l) => String(l.name).toLowerCase() === "posted");
    if (!posted) {
      posted = { id: "l" + Math.random().toString(36).slice(2, 10), name: "Posted", collapsed: true };
      bd.lists = [...(bd.lists || []), posted];
    }
    const now = Date.now();
    for (const c of cards) { c._fromList = String(list.name); c._archivedAt = now; c.listId = posted.id; }
    bd.lists = (bd.lists || []).filter((l) => l.id !== list.id); // the column is empty now
    bd._archived = [...(bd._archived || []), { list: String(list.name), at: now, folder: sub.id, csv: csv.id, img, cards: cards.length }];

    return { archived: String(list.name), cards: cards.length, folder: sub.id, csv: csv.id, img, deleted: false };
  } catch (eA) { return { error: String((eA && eA.message) || eA) }; }
}
// Which Drive "Cover Photos" root each brand board pulls monthly covers from.
// A board can override with board.coverPhotosFolder; this is the built-in default.
const COVER_ROOTS = { "refillery-haus": "1oce4jwPbTB7x-_OSMzJhpvoXFVAaXVGL" };
const MONTH_RX = /^(january|february|march|april|may|june|july|august|september|october|november|december)$/i;

async function plaid(path, body) {
  const r = await fetch(`${PLAID_BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: PLAID_CLIENT_ID, secret: PLAID_SECRET, ...body }),
  });
  const d = await r.json();
  if (!r.ok) throw new Error(d.error_message || d.error_code || `Plaid ${r.status}`);
  return d;
}

// ── Email reminders (cron) ───────────────────────────────────────────────────
async function sendResendEmail({ apiKey, from, to, subject, html, text: bodyText, attachments }) {
  const payload = { from, to: [to], subject };
  if (html) payload.html = html;
  if (bodyText) payload.text = bodyText;
  if (attachments && attachments.length) payload.attachments = attachments; // [{ filename, path }]
  const r = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" }, body: JSON.stringify(payload) });
  const text = await r.text();
  if (!r.ok) throw new Error("Resend " + r.status + ": " + text.slice(0, 200));
  try { return JSON.parse(text).id; } catch (e) { return null; }
}

const REMINDER_DAYS = [7, 3, 1, 0]; // days before due (0 = due today)

// Daily job: email assignees a reminder at each milestone before a task's due
// date. Deduped per (dueDate, milestone) so each fires once.
async function runReminders(res) {
  const url = process.env.KV_REST_API_URL, token = process.env.KV_REST_API_TOKEN;
  const apiKey = process.env.RESEND_API_KEY;
  const from = process.env.RESEND_FROM || "Lavalle Haus OS <onboarding@resend.dev>";
  // Keep Instagram long-lived tokens fresh (60-day expiry; refreshable after 24h).
  try {
    const igR = await fetch(`${url}/get/instagram_oauth`, { headers: { Authorization: `Bearer ${token}` } });
    const igD = await igR.json();
    const map = igD.result ? JSON.parse(igD.result) : null;
    if (map && typeof map === "object" && !map.access_token) {
      let refreshed = false;
      for (const t of Object.values(map)) {
        if (!t || !t.access_token || !t.long_lived) continue;
        if (Date.now() - new Date(t.savedAt || 0).getTime() < 7 * 86400000) continue; // weekly is plenty
        const rr = await fetch("https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=" + encodeURIComponent(t.access_token));
        const rd = await rr.json();
        if (rd.access_token) { t.access_token = rd.access_token; t.expires_in = rd.expires_in; t.savedAt = new Date().toISOString(); refreshed = true; }
      }
      if (refreshed) await fetch(`${url}/set/instagram_oauth`, { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: JSON.stringify(map) });
    }
  } catch {}
  // Backup sweep for scheduled posts (primary trigger is the 15-min GitHub
  // Actions pinger; this daily pass catches anything missed).
  try { await publishDueItems(); } catch {}
  if (!apiKey) { res.status(200).json({ ok: false, error: "RESEND_API_KEY not set" }); return; }
  try {
    const r = await fetch(`${url}/get/lavalle_data`, { headers: { Authorization: `Bearer ${token}` } });
    const d = await r.json();
    let data = d.result ? JSON.parse(d.result) : null;
    if (Array.isArray(data)) data = data[0];
    if (!data) { res.status(200).json({ ok: true, sent: 0, note: "no data" }); return; }
    const board = data.actionsBoard || {};
    const items = board.items || [];
    const team = board.team || [];
    const memById = {}; team.forEach((t) => { memById[t.id] = t; });
    const esc = (x) => String(x == null ? "" : x).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));
    const now = new Date();
    const todayUTC = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    let sent = 0, changed = false; const log = [];
    for (const it of items) {
      if (!it.dueDate || it.status === "done" || it.status === "resolved") continue;
      const parts = String(it.dueDate).split("-");
      if (parts.length !== 3) continue;
      const dueUTC = Date.UTC(Number(parts[0]), Number(parts[1]) - 1, Number(parts[2]));
      const days = Math.round((dueUTC - todayUTC) / 86400000);
      if (!REMINDER_DAYS.includes(days)) continue;
      const reminded = it.reminded || {};
      const rkey = it.dueDate + ":" + days;
      if (reminded[rkey]) continue;
      const assignees = (it.assignees && it.assignees.length) ? it.assignees : (it.assigneeId ? [it.assigneeId] : []);
      const recips = assignees.map((a) => memById[a]).filter((m) => m && m.email);
      if (!recips.length) continue;
      const whenTxt = days === 0 ? "due today" : ("due in " + days + " day" + (days === 1 ? "" : "s"));
      const subject = "Reminder: " + it.title + " — " + whenTxt;
      const html = '<div style="font-family:Georgia,serif;color:#1a1714;max-width:560px">' +
        '<p style="font-size:11px;letter-spacing:2px;color:#a07848;text-transform:uppercase">Lavalle Haus OS &middot; Reminder</p>' +
        '<h2 style="font-weight:400;margin:6px 0">' + esc(it.title) + '</h2>' +
        '<p style="color:#9b5e5e;font-weight:bold;margin:4px 0">' + esc(whenTxt.charAt(0).toUpperCase() + whenTxt.slice(1)) + ' (' + esc(it.dueDate) + ')</p>' +
        (it.detail ? '<p style="line-height:1.5">' + esc(it.detail) + '</p>' : '') +
        (it.name ? '<p style="color:#8c7d6b;margin:4px 0"><b>Product:</b> ' + esc(it.name) + '</p>' : '') +
        '<hr style="border:none;border-top:1px solid #c8c2b8;margin:14px 0"/>' +
        '<p style="font-size:12px;color:#8c7d6b">Sent from Lavalle Haus OS</p></div>';
      for (const m of recips) {
        try { await sendResendEmail({ apiKey, from, to: m.email, subject, html }); sent += 1; log.push(m.email + " @" + days + "d"); }
        catch (e) { log.push("ERR " + m.email + ": " + String(e).slice(0, 80)); }
      }
      it.reminded = { ...reminded, [rkey]: true };
      changed = true;
    }
    if (changed) {
      data.actionsBoard = { ...board, items };
      await fetch(`${url}/set/lavalle_data`, { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(data) });
    }
    res.status(200).json({ ok: true, sent, log });
  } catch (e) {
    res.status(500).json({ ok: false, error: String(e).slice(0, 300) });
  }
}

export default async function handler(req, res) {
  // Cron: Vercel sends Authorization: Bearer CRON_SECRET when CRON_SECRET is set.
  if (req.method === "GET" && process.env.CRON_SECRET && req.headers && req.headers.authorization === "Bearer " + process.env.CRON_SECRET) {
    return runReminders(res);
  }
  const op = (req.query && req.query.op) || "";

  // Scheduled publishing: hit every 15 min by the GitHub Actions pinger.
  // Guarded by its own key so it can run headless without a user session.
  if (op === "publish_due" && req.method === "POST") {
    if (!process.env.PUBLISH_KEY || req.headers["x-publish-key"] !== process.env.PUBLISH_KEY) {
      res.status(403).json({ error: "Bad publish key" });
      return;
    }
    // Record every sweep. The pinger only reports HTTP 200, which hides a run
    // that published nothing — this keeps the actual verdict for inspection.
    try {
      const out = await publishDueItems();
      await kvSet("publish_last", { at: new Date().toISOString(), ...out });
      // ride the sweep: two-way captions-doc sync (sig-guarded, cheap when idle)
      try { const acCS = new AbortController(); setTimeout(() => acCS.abort(), 15000); await fetch(APP_ORIGIN + "/api/data?op=sisters_captions_doc", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY }, signal: acCS.signal }).catch(() => {}); } catch (eCS) {}
      // ride the sweep: Courtney's deck twelve → her column (adds new topics,
      // refreshes notes/covers, rolls the batch once the previous 12 are done)
      try { const acCQ = new AbortController(); setTimeout(() => acCQ.abort(), 20000); await fetch(APP_ORIGIN + "/api/data?op=courtney_deck_sync", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: "{}", signal: acCQ.signal }).catch(() => {}); } catch (eCQ) {}
      // ride the sweep: card-side cover edits flow back to the grid + Drive (both brands)
      try { const acCV = new AbortController(); setTimeout(() => acCV.abort(), 25000); await fetch(APP_ORIGIN + "/api/data?op=sisters_card_cover_sync", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: "{}", signal: acCV.signal }).catch(() => {}); } catch (eCV) {}
      try { const acCF = new AbortController(); setTimeout(() => acCF.abort(), 25000); await fetch(APP_ORIGIN + "/api/data?op=sisters_card_cover_sync&board=the-fold", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: "{}", signal: acCF.signal }).catch(() => {}); } catch (eCF) {}
      try { const acCL = new AbortController(); setTimeout(() => acCL.abort(), 25000); await fetch(APP_ORIGIN + "/api/data?op=sisters_card_cover_sync&board=refillery-haus", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: "{}", signal: acCL.signal }).catch(() => {}); } catch (eCL) {}
      try { const acGL = new AbortController(); setTimeout(() => acGL.abort(), 25000); await fetch(APP_ORIGIN + "/api/data?op=sisters_grid_card&board=refillery-haus", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: "{}", signal: acGL.signal }).catch(() => {}); } catch (eGL) {}
      // ride the sweep: the Fold's cadence card re-reads the dated cards (sig-guarded)
      try { const acCD = new AbortController(); setTimeout(() => acCD.abort(), 20000); await fetch(APP_ORIGIN + "/api/data?op=fold_cadence_card", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: "{}", signal: acCD.signal }).catch(() => {}); } catch (eCD2) {}
      res.json(out);
    } catch (e) {
      await kvSet("publish_last", { at: new Date().toISOString(), threw: String(e).slice(0, 400) });
      res.status(500).json({ error: String(e).slice(0, 300) });
    }
    return;
  }

  // ── Auth (public ops) ────────────────────────────────────────────────────────
  // Login: house password (owner master key) or personal email + password.
  if (req.method === "POST" && op === "login") {
    const b = req.body || {};
    const pw = b.password || "";
    const email = (b.email || "").trim().toLowerCase();
    if (!email && process.env.APP_PASSWORD && pw === process.env.APP_PASSWORD) {
      res.json({ token: appToken(), user: { name: "", role: "Owner / Admin", email: "", pages: null } });
      return;
    }
    if (email && pw) {
      const users = (await kvGet("lavalle_users")) || [];
      const u = users.find((x) => (x.email || "").toLowerCase() === email);
      if (u && !u.revoked && u.hash && passwordMatches(pw, u.salt, u.hash)) {
        res.json({ token: makeUserToken(u), user: { name: u.name, role: u.role, email: u.email, pages: u.pages || null, denySegs: u.denySegs || null } });
        return;
      }
    }
    res.status(401).json({ error: "Wrong password" });
    return;
  }

  // ── Slack integration ────────────────────────────────────────────────────────
  // One Slack app, installed per workspace (Refillery Haus, Refillery Haus 2,
  // Assist-Her Agency, later Memmer Media — NEVER TTI Alumni: exclusion is
  // simply "don't install there"). Bot tokens land in KV slack_oauth keyed by
  // team id; message events stream into a capped slack_feed for the app bell.
  if (req.method === "GET" && op === "slack_auth") {
    const cid = process.env.SLACK_CLIENT_ID;
    if (!cid) { res.status(500).send("SLACK_CLIENT_ID is not set in Vercel env vars yet."); return; }
    // chat:write lets the bot post replies FOR Kiabeth — but only ever after she
    // taps approve in the app (see slack_draft / slack_send). Nothing auto-sends.
    const scopes = ["channels:read", "channels:join", "channels:history", "groups:read", "groups:history", "team:read", "users:read", "chat:write", "pins:write"].join(","); // pins:write: the bot pins its app-link post (her ask Oct 5 2026)
    const params = new URLSearchParams({ client_id: cid, scope: scopes, redirect_uri: "https://lavalle-haus-os.vercel.app/api/slack-callback" });
    res.writeHead(302, { Location: "https://slack.com/oauth/v2/authorize?" + params.toString() });
    res.end(); return;
  }
  if (req.method === "GET" && op === "slack_callback") {
    const code = req.query.code;
    if (!code) { res.status(400).send("Slack didn't send a code — try connecting again."); return; }
    const r = await fetch("https://slack.com/api/oauth.v2.access", {
      method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: process.env.SLACK_CLIENT_ID || "", client_secret: process.env.SLACK_CLIENT_SECRET || "", code, redirect_uri: "https://lavalle-haus-os.vercel.app/api/slack-callback" }),
    });
    const d = await r.json();
    if (!d.ok) { res.status(400).send("Slack token exchange failed: " + (d.error || "unknown")); return; }
    const map = (await kvGet("slack_oauth")) || {};
    map[d.team.id] = { team: d.team.name, teamId: d.team.id, token: d.access_token, botUserId: d.bot_user_id, installedAt: new Date().toISOString() };
    await kvSet("slack_oauth", map);
    // auto-join every public channel so "any notifications" really means any
    let joined = 0;
    try {
      const lr = await (await fetch("https://slack.com/api/conversations.list?types=public_channel&limit=200", { headers: { Authorization: "Bearer " + d.access_token } })).json();
      for (const ch of lr.channels || []) {
        if (ch.is_member) continue;
        const jr = await (await fetch("https://slack.com/api/conversations.join", { method: "POST", headers: { Authorization: "Bearer " + d.access_token, "Content-Type": "application/json" }, body: JSON.stringify({ channel: ch.id }) })).json();
        if (jr.ok) joined++;
      }
    } catch {}
    res.setHeader("Content-Type", "text/html");
    res.send('<div style="font-family:Georgia,serif;max-width:480px;margin:80px auto;text-align:center"><h2 style="font-weight:400">Slack connected.</h2><p><b>' + d.team.name + '</b> is now wired to Lavalle Haus OS' + (joined ? " — the bot joined " + joined + " channels" : "") + '. You can close this tab, or connect another workspace from the same link.</p></div>');
    return;
  }
  if (op === "slack_events") {
    const b = req.body || {};
    if (b.type === "url_verification") { res.json({ challenge: b.challenge }); return; }
    if (b.type === "event_callback" && b.event) {
      const ev = b.event;
      // Real conversation only: joins/leaves, topic changes and edits carry a
      // subtype and would otherwise flood the bell with "has joined" notices.
      const carried = !ev.subtype || ev.subtype === "file_share" || ev.subtype === "thread_broadcast";
      if ((ev.type === "message") && !ev.bot_id && carried && ev.text) {
        const map = (await kvGet("slack_oauth")) || {};
        const team = map[b.team_id];
        if (team) {
          let userName = ev.user || "";
          let chName = ev.channel || "";
          let loftCh = false;
          try {
            const ur = await (await fetch("https://slack.com/api/users.info?user=" + ev.user, { headers: { Authorization: "Bearer " + team.token } })).json();
            if (ur.ok) userName = ur.user.profile.display_name || ur.user.real_name || ur.user.name;
            const cr = await (await fetch("https://slack.com/api/conversations.info?channel=" + ev.channel, { headers: { Authorization: "Bearer " + team.token } })).json();
            if (cr.ok) { chName = "#" + cr.channel.name; loftCh = /loft/.test((cr.channel.name || "").toLowerCase()) || (cr.channel.name || "").toLowerCase() === "lavalle-haus" || !!cr.channel.is_ext_shared || !!cr.channel.is_shared; }
          } catch {}
          if (loftCh) { res.json({ ok: true }); return; } // her rule Oct 5 2026: the Loft's shared channel stays out of the app
          // Slack markup → readable: <@U123|kia> and <http://x|label> keep the label.
          const text = String(ev.text)
            .replace(/<[@#]([UWC][A-Z0-9]+)\|([^>]+)>/g, "@$2")
            .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2")
            .replace(/<(https?:[^>]+)>/g, "$1")
            .slice(0, 400);
          const feed = (await kvGet("slack_feed")) || [];
          // channelId + ts are what a reply needs to land in the right place.
          feed.unshift({ team: team.team, teamId: b.team_id, channel: chName, channelId: ev.channel, user: userName, userId: ev.user || "", text, ts: ev.ts, at: new Date().toISOString() });
          await kvSet("slack_feed", feed.slice(0, 200)); // capped
        }
      }
      // Her ask (Oct 5 2026): opening the app from Slack's Agents & apps rail
      // shows a Home tab with a button straight into the OS. (Needs the Home
      // Tab toggled on + app_home_opened subscribed in the Slack app config.)
      if (ev.type === "app_home_opened" && ev.user) {
        const mapAH = (await kvGet("slack_oauth")) || {};
        const teamAH = mapAH[b.team_id];
        if (teamAH) {
          try {
            await fetch("https://slack.com/api/views.publish", { method: "POST", headers: { Authorization: "Bearer " + teamAH.token, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ user_id: ev.user, view: { type: "home", blocks: [
              { type: "header", text: { type: "plain_text", text: "Lavalle Haus OS" } },
              { type: "section", text: { type: "mrkdwn", text: "Boards, grids, schedule, analytics and comms for Lavalle Sisters, The Fold and Lavalle Haus." }, accessory: { type: "button", text: { type: "plain_text", text: "Open Lavalle Haus OS" }, url: "https://lavalle-haus-os.vercel.app", action_id: "open_app" } },
              { type: "context", elements: [{ type: "mrkdwn", text: "<https://lavalle-haus-os.vercel.app|lavalle-haus-os.vercel.app> \u2014 works on phone and desktop; sign in with the house password." }] },
            ] } }) });
          } catch (eAH) {}
        }
      }
      // Channels made after install still reach the bell: join them on sight,
      // otherwise the bot only ever sees what existed on the day it was added.
      if (ev.type === "channel_created" && ev.channel && ev.channel.id && !/loft/.test((ev.channel.name || "").toLowerCase()) && (ev.channel.name || "").toLowerCase() !== "lavalle-haus") {
        const map = (await kvGet("slack_oauth")) || {};
        const team = map[b.team_id];
        if (team) {
          try {
            await fetch("https://slack.com/api/conversations.join", {
              method: "POST",
              headers: { Authorization: "Bearer " + team.token, "Content-Type": "application/json; charset=utf-8" },
              body: JSON.stringify({ channel: ev.channel.id }),
            });
          } catch {}
        }
      }
    }
    res.json({ ok: true });
    return;
  }

  // ── Slack announce (owner) — post a message with the app link into a
  // workspace channel, e.g. pinning the OS link in #general (her ask Oct 5).
  if (op === "slack_announce" && req.method === "POST") {
    const authSA = await getAuthEarly(req);
    if (!ownerRole(authSA)) { res.status(403).json({ error: "Owner only." }); return; }
    const bSA = req.body || {};
    const mapSA = (await kvGet("slack_oauth")) || {};
    if (!bSA.teamId) { res.json({ teams: Object.entries(mapSA).map(([id, t]) => ({ teamId: id, team: t.team })) }); return; }
    const teamSA = mapSA[bSA.teamId];
    if (!teamSA) { res.status(404).json({ error: "No token for that workspace." }); return; }
    const wantCh = String(bSA.channel || "general").replace(/^#/, "").toLowerCase();
    if (/loft|^lavalle-haus$/.test(wantCh)) { res.status(400).json({ error: "That channel is shared with the Loft — the bot stays out of it." }); return; }
    if (bSA.deleteTs) { // remove one of the bot's own posts (a mis-sent message)
      const lrD = await (await fetch("https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=200", { headers: { Authorization: "Bearer " + teamSA.token } })).json();
      const chD = ((lrD.channels || []).find((c0) => (c0.name || "").toLowerCase() === wantCh)) || null;
      if (!chD) { res.status(404).json({ error: "channel not found" }); return; }
      const dl = await (await fetch("https://slack.com/api/chat.delete", { method: "POST", headers: { Authorization: "Bearer " + teamSA.token, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ channel: chD.id, ts: String(bSA.deleteTs) }) })).json();
      res.json({ ok: !!dl.ok, deleted: dl.ok || dl.error }); return;
    }
    if (bSA.pinTs) { // pin an already-posted message
      const lr0 = await (await fetch("https://slack.com/api/conversations.list?types=public_channel&limit=200", { headers: { Authorization: "Bearer " + teamSA.token } })).json();
      const ch0 = ((lr0.channels || []).find((c0) => (c0.name || "").toLowerCase() === wantCh)) || null;
      if (!ch0) { res.status(404).json({ error: "channel not found" }); return; }
      const pn0 = await (await fetch("https://slack.com/api/pins.add", { method: "POST", headers: { Authorization: "Bearer " + teamSA.token, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ channel: ch0.id, timestamp: String(bSA.pinTs) }) })).json();
      res.json({ ok: !!pn0.ok, pinned: pn0.ok || pn0.error }); return;
    }
    if (bSA.findUser) { // look a member up by name so a scheduled post can @-mention them
      const ur = await (await fetch("https://slack.com/api/users.list?limit=200", { headers: { Authorization: "Bearer " + teamSA.token } })).json();
      const q = String(bSA.findUser).toLowerCase();
      res.json({ users: (ur.members || []).filter((u) => !u.deleted && !u.is_bot && ((u.real_name || "") + " " + (u.name || "") + " " + ((u.profile || {}).display_name || "")).toLowerCase().includes(q)).map((u) => ({ id: u.id, name: u.real_name || u.name })) });
      return;
    }
    const lr = await (await fetch("https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=200", { headers: { Authorization: "Bearer " + teamSA.token } })).json();
    const chSA = ((lr.channels || []).find((c0) => (c0.name || "").toLowerCase() === wantCh)) || null;
    if (!chSA) { res.status(404).json({ error: "channel not found", channels: (lr.channels || []).map((c0) => c0.name) }); return; }
    if (bSA.scheduleAt) { // epoch seconds — Slack delivers it at that moment (her 8am ask, Oct 5 2026)
      const sr = await (await fetch("https://slack.com/api/chat.scheduleMessage", { method: "POST", headers: { Authorization: "Bearer " + teamSA.token, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ channel: chSA.id, post_at: Number(bSA.scheduleAt), text: String(bSA.text || ""), unfurl_links: false }) })).json();
      if (!sr.ok) { res.status(400).json({ error: sr.error || "schedule failed" }); return; }
      res.json({ ok: true, scheduled: true, channel: "#" + chSA.name, post_at: Number(bSA.scheduleAt), scheduled_message_id: sr.scheduled_message_id });
      return;
    }
    const pr = await (await fetch("https://slack.com/api/chat.postMessage", { method: "POST", headers: { Authorization: "Bearer " + teamSA.token, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ channel: chSA.id, text: String(bSA.text || "Open Lavalle Haus OS: https://lavalle-haus-os.vercel.app"), unfurl_links: false }) })).json();
    if (!pr.ok) { res.status(400).json({ error: pr.error || "post failed" }); return; }
    let pinned = null;
    if (bSA.pin) {
      try { const pnr = await (await fetch("https://slack.com/api/pins.add", { method: "POST", headers: { Authorization: "Bearer " + teamSA.token, "Content-Type": "application/json; charset=utf-8" }, body: JSON.stringify({ channel: chSA.id, timestamp: pr.ts }) })).json(); pinned = pnr.ok ? true : (pnr.error || "pin failed"); } catch (ePn) { pinned = "pin failed"; }
    }
    res.json({ ok: true, channel: "#" + chSA.name, ts: pr.ts, pinned });
    return;
  }
  // ── TikTok OAuth (Content Posting API) ───────────────────────────────────────
  // Public endpoints reached via vercel.json rewrites (/api/tiktok-auth and
  // /api/tiktok-callback) — folded in here to stay under the function cap.
  // Token lands in KV as tiktok_oauth for Publishing to use.
  if (req.method === "GET" && op === "tiktok_auth") {
    // ?sandbox=1 runs the flow against the Sandbox app (pre-review testing)
    const sandbox = req.query.sandbox === "1";
    const key = sandbox ? process.env.TIKTOK_SANDBOX_KEY : process.env.TIKTOK_CLIENT_KEY;
    if (!key) { res.status(500).json({ error: (sandbox ? "TIKTOK_SANDBOX_KEY" : "TIKTOK_CLIENT_KEY") + " is not set in Vercel env vars yet." }); return; }
    const csrf = randomBytes(16).toString("hex");
    await kvSet("tiktok_csrf", { v: csrf, sandbox, t: Date.now() });
    const params = new URLSearchParams({
      client_key: key,
      response_type: "code",
      scope: "user.info.basic,video.publish,video.upload",
      redirect_uri: "https://lavalle-haus-os.vercel.app/api/tiktok-callback",
      state: csrf,
    });
    res.writeHead(302, { Location: "https://www.tiktok.com/v2/auth/authorize/?" + params.toString() });
    res.end();
    return;
  }
  if (req.method === "GET" && op === "tiktok_callback") {
    const page = (msg, ok) => '<!doctype html><html><body style="font-family:Georgia,serif;background:#FFFFFF;color:#1A1A1A;display:flex;align-items:center;justify-content:center;height:96vh"><div style="text-align:center;max-width:440px"><div style="font-family:Jost,Helvetica,Arial,sans-serif;letter-spacing:4px;font-size:11px;color:#8F8676">LAVALLE HAUS OS</div><h2 style="font-weight:400">' + (ok ? "TikTok connected." : "TikTok connection failed") + '</h2><p style="color:#71716C;line-height:1.7">' + msg + "</p></div></body></html>";
    try {
      if (req.query.error) { res.status(400).send(page(String(req.query.error_description || req.query.error), false)); return; }
      const saved = (await kvGet("tiktok_csrf")) || {};
      if (!req.query.state || req.query.state !== saved.v) { res.status(400).send(page("Security check failed — start again from /api/tiktok-auth.", false)); return; }
      const sandbox = !!saved.sandbox;
      const r = await fetch("https://open.tiktokapis.com/v2/oauth/token/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_key: (sandbox ? process.env.TIKTOK_SANDBOX_KEY : process.env.TIKTOK_CLIENT_KEY) || "",
          client_secret: (sandbox ? process.env.TIKTOK_SANDBOX_SECRET : process.env.TIKTOK_CLIENT_SECRET) || "",
          code: req.query.code || "",
          grant_type: "authorization_code",
          redirect_uri: "https://lavalle-haus-os.vercel.app/api/tiktok-callback",
        }),
      });
      const d = await r.json();
      if (!d.access_token) { res.status(400).send(page("Token exchange failed: " + JSON.stringify(d).slice(0, 250), false)); return; }
      // Tokens are stored per account (keyed by open_id) so @refilleryhaus and
      // @thefoldlabel can both be connected without overwriting each other.
      let profile = {};
      try {
        const ur = await fetch("https://open.tiktokapis.com/v2/user/info/?fields=open_id,display_name,avatar_url", { headers: { Authorization: "Bearer " + d.access_token } });
        profile = (((await ur.json()) || {}).data || {}).user || {};
      } catch {}
      const kvKey = sandbox ? "tiktok_oauth_sandbox" : "tiktok_oauth";
      const map = tiktokAccounts(await kvGet(kvKey));
      map[d.open_id] = {
        access_token: d.access_token, refresh_token: d.refresh_token,
        open_id: d.open_id, scope: d.scope, sandbox,
        expires_in: d.expires_in, refresh_expires_in: d.refresh_expires_in,
        display_name: profile.display_name || null, avatar_url: profile.avatar_url || null,
        savedAt: new Date().toISOString(),
      };
      await kvSet(kvKey, map);
      const who = profile.display_name ? '"' + profile.display_name + '" is' : "The account is";
      res.send(page((sandbox ? who + " linked in the sandbox for the review demo." : who + " linked and the token is stored. Publishing can post once TikTok approves the app's audit.") + " You can close this tab.", true));
    } catch (e) {
      res.status(500).send(page(String(e).slice(0, 200), false));
    }
    return;
  }

  // ── Instagram OAuth (Instagram API with Instagram Login) ────────────────────
  // Meta app "Refillery Haus" → Instagram sub-app "Refillery Haus-IG".
  // Same per-account pattern as TikTok: KV instagram_oauth = {user_id: token}.
  // Long-lived tokens (~60 days) are refreshed by the daily cron.
  if (req.method === "GET" && op === "instagram_auth") {
    if (!process.env.IG_APP_ID) { res.status(500).json({ error: "IG_APP_ID is not set in Vercel env vars yet." }); return; }
    const csrf = randomBytes(16).toString("hex");
    await kvSet("instagram_csrf", { v: csrf, t: Date.now() });
    const params = new URLSearchParams({
      client_id: process.env.IG_APP_ID,
      redirect_uri: "https://lavalle-haus-os.vercel.app/api/instagram-callback",
      response_type: "code",
      scope: "instagram_business_basic,instagram_business_content_publish,instagram_business_manage_comments,instagram_business_manage_messages,instagram_business_manage_insights",
      state: csrf,
      force_reauth: "true", // each brand account picks itself at login
    });
    res.writeHead(302, { Location: "https://www.instagram.com/oauth/authorize?" + params.toString() });
    res.end();
    return;
  }
  if (req.method === "GET" && op === "instagram_callback") {
    const page = (msg, ok) => '<!doctype html><html><body style="font-family:Georgia,serif;background:#FFFFFF;color:#1A1A1A;display:flex;align-items:center;justify-content:center;height:96vh"><div style="text-align:center;max-width:440px"><div style="font-family:Jost,Helvetica,Arial,sans-serif;letter-spacing:4px;font-size:11px;color:#8F8676">LAVALLE HAUS OS</div><h2 style="font-weight:400">' + (ok ? "Instagram connected." : "Instagram connection failed") + '</h2><p style="color:#71716C;line-height:1.7">' + msg + "</p></div></body></html>";
    try {
      if (req.query.error) { res.status(400).send(page(String(req.query.error_description || req.query.error), false)); return; }
      const saved = (await kvGet("instagram_csrf")) || {};
      if (!req.query.state || req.query.state !== saved.v) { res.status(400).send(page("Security check failed — start again from /api/instagram-auth.", false)); return; }
      const r = await fetch("https://api.instagram.com/oauth/access_token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: process.env.IG_APP_ID || "",
          client_secret: process.env.IG_APP_SECRET || "",
          grant_type: "authorization_code",
          redirect_uri: "https://lavalle-haus-os.vercel.app/api/instagram-callback",
          code: req.query.code || "",
        }),
      });
      const d = await r.json();
      if (!d.access_token) { res.status(400).send(page("Token exchange failed: " + JSON.stringify(d).slice(0, 250), false)); return; }
      // Swap the 1-hour token for a ~60-day one; the cron keeps it fresh.
      const llr = await fetch("https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=" + encodeURIComponent(process.env.IG_APP_SECRET || "") + "&access_token=" + encodeURIComponent(d.access_token));
      const ll = await llr.json();
      const token = ll.access_token || d.access_token;
      let profile = {};
      try { profile = await (await fetch("https://graph.instagram.com/v23.0/me?fields=user_id,username,name&access_token=" + encodeURIComponent(token))).json(); } catch {}
      const uid = String(profile.user_id || d.user_id);
      const map = igAccounts(await kvGet("instagram_oauth"));
      map[uid] = {
        access_token: token, user_id: uid, username: profile.username || null,
        permissions: d.permissions || null, long_lived: !!ll.access_token,
        expires_in: ll.expires_in || d.expires_in, savedAt: new Date().toISOString(),
      };
      await kvSet("instagram_oauth", map);
      res.send(page((profile.username ? "@" + profile.username + " is" : "The account is") + " linked and the token is stored. You can close this tab.", true));
    } catch (e) {
      res.status(500).send(page(String(e).slice(0, 200), false));
    }
    return;
  }

  // Card cover as a real image URL — Instagram's servers fetch media by URL,
  // and board covers live as data URLs inside the KV blob.
  if (req.method === "GET" && op === "card_media") {
    const data = await kvGet("lavalle_data");
    const blob = Array.isArray(data) ? data[0] : data;
    const board = blob && blob.boards && blob.boards[req.query.board];
    const card = board && (board.cards || []).find((x) => x.id === req.query.card);
    const m = card && typeof card.cover === "string" && /^data:(image\/[\w+]+);base64,(.+)$/.exec(card.cover);
    if (!m) { res.status(404).send("no cover"); return; }
    res.setHeader("Content-Type", m[1]);
    res.setHeader("Cache-Control", "public, max-age=300");
    res.send(Buffer.from(m[2], "base64"));
    return;
  }

  // Export a Google Sheet as CSV via the app's Google token (owner-only) —
  // used to migrate spreadsheets (e.g. The Loft's PR ready-to-ship tracker)
  // into native app data without retyping.
  if (req.method === "GET" && op === "sheet_csv") {
    const auth0 = await getAuthEarly(req);
    if (!ownerRole(auth0)) { res.status(403).json({ error: "Owner only." }); return; }
    const id = (req.query.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const token = await googleToken();
    if (!token) { res.status(400).json({ error: "google_not_connected" }); return; }
    const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}/export?mimeType=text%2Fcsv`, { headers: { Authorization: "Bearer " + token } });
    if (!r.ok) { res.status(400).json({ error: "export_failed " + r.status }); return; }
    res.setHeader("Content-Type", "text/csv");
    res.send(await r.text());
    return;
  }

  // Lightweight poll target for the app-level reel finisher: just the list of
  // in-flight publishes (converting/processing). The finisher used to download
  // the ENTIRE data blob every 12s from every open device — that alone burned
  // through Vercel's Hobby origin-transfer allowance and paused the project.
  if (req.method === "GET" && op === "pub_inflight") {
    const data = (await kvGet("lavalle_data")) || null;
    const blob = Array.isArray(data) ? data[0] : data;
    const jobs = [];
    for (const [bk, board] of Object.entries((blob && blob.boards) || {})) {
      if (bk.startsWith("_") || !board || !board.cards) continue;
      for (const cd of board.cards) if (cd.pub && (cd.pub.status === "converting" || cd.pub.status === "processing")) jobs.push({ bk, id: cd.id, account: cd.pub.account || null });
    }
    res.setHeader("Cache-Control", "no-store");
    res.json({ jobs });
    return;
  }

  // ── Media store ────────────────────────────────────────────────────────────
  // Images used to be pasted into the main data blob as base64. That blob is
  // POSTed whole on every save, and Vercel rejects request bodies over 4.5MB —
  // so once enough covers were added, saves failed with 413 and an hour of work
  // vanished silently. Images now live in their own KV entries and the board
  // only keeps a short reference.
  // ── KV health + media garbage collection (owner) ───────────────────────────
  // The media store keeps images as base64 in Redis. When the database hits its
  // storage cap, Upstash rejects every write while reads keep working — and
  // because kvSet never checked the response, the app kept answering "saved".
  // kv_health surfaces the raw SET response; media_gc deletes media_* keys no
  // other key references (dry run unless {apply:true}; {keep:[ids]} protects ids).
  // Lightweight freshness probe: per-board _stamp map so an open tab can tell
  // it's gone stale BEFORE the user types into it (Courtney's chronic mass-blind
  // refusals came from a Chrome tab left open for days — visible tabs never hit
  // the hidden>10min resume reload). Any signed-in member may ask.
  if (op === "revs" && req.method === "GET") {
    const authRV = await getAuthEarly(req);
    if (!authRV) { res.status(401).json({ error: "Locked." }); return; }
    const rawRV = await kvGet("lavalle_data");
    const blobRV = Array.isArray(rawRV) ? rawRV[0] : rawRV;
    const out = {};
    for (const [bk, b] of Object.entries((blobRV && blobRV.boards) || {})) { if (!bk.startsWith("_") && b && b._stamp) out[bk] = b._stamp; }
    res.json({ boards: out });
    return;
  }
  if (op === "kv_backup" && req.method === "POST") {
    // Her rule Oct 17 2026, after the quota suspension scare: the whole app
    // state (minus media blobs and secrets) goes to Drive daily, so a dead or
    // locked database can never again mean data loss. Rides the pinger with a
    // 20h throttle; ?force=1 skips the throttle.
    const okKeyB = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authB = okKeyB ? null : await getAuthEarly(req);
    if (!okKeyB && !ownerRole(authB)) { res.status(403).json({ error: "Owner or key only." }); return; }
    if (req.query.auto === "1" && !req.query.force) {
      const lastB = await kvGet("kv_backup_last");
      if (lastB && Date.now() - new Date(lastB).getTime() < 20 * 3600 * 1000) { res.json({ ok: true, skipped: "ran recently" }); return; }
    }
    const gtB = await googleToken();
    if (!gtB) { res.status(400).json({ error: "google_not_connected" }); return; }
    const KEYS_B = ["lavalle_data", "lavalle_users", "sisters_grid_tiles_1", "sisters_grid_tiles_2", "sisters_grid_tray",
      "sisters_grid_hist_1", "sisters_grid_hist_2", "sisters_cycle_state", "sisters_courtney_start", "sisters_cover_drive_md5",
      "courtney_twelve_covers", "grid_used", "outlook_ics_url"]; // secrets (oauth tokens) deliberately excluded — re-auth beats leaking
    const dump = { at: new Date().toISOString(), keys: {} };
    for (const k of KEYS_B) { try { dump.keys[k] = await kvGet(k); } catch (eK) { dump.keys[k] = { _backupError: String(eK).slice(0, 100) }; } }
    const zlibB = await import("node:zlib");
    const bufB = zlibB.gzipSync(Buffer.from(JSON.stringify(dump), "utf8"));
    const qB = encodeURIComponent("name='Lavalle Haus OS — DB backups' and mimeType='application/vnd.google-apps.folder' and trashed=false");
    const fB = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + qB + "&fields=files(id)", { headers: { Authorization: "Bearer " + gtB } })).json();
    let folderB = fB.files && fB.files[0] && fB.files[0].id;
    if (!folderB) folderB = (await (await fetch("https://www.googleapis.com/drive/v3/files?fields=id", { method: "POST", headers: { Authorization: "Bearer " + gtB, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Lavalle Haus OS — DB backups", mimeType: "application/vnd.google-apps.folder" }) })).json()).id;
    const nmB2 = "lavalle-haus-os backup " + new Date().toISOString().slice(0, 10) + ".json.gz";
    const bdyB2 = "lhdb" + bufB.length.toString(36);
    const metaB2 = JSON.stringify({ name: nmB2, parents: [folderB] });
    const preB2 = `--${bdyB2}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaB2}\r\n--${bdyB2}\r\nContent-Type: application/gzip\r\n\r\n`;
    const upB2 = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,size", { method: "POST", headers: { Authorization: "Bearer " + gtB, "Content-Type": `multipart/related; boundary=${bdyB2}` }, body: Buffer.concat([Buffer.from(preB2, "utf8"), bufB, Buffer.from(`\r\n--${bdyB2}--`, "utf8")]) });
    const dB2 = await upB2.json();
    if (!upB2.ok) { res.status(400).json({ error: (dB2.error && dB2.error.message) || "upload_failed" }); return; }
    await kvSet("kv_backup_last", new Date().toISOString());
    res.json({ ok: true, file: dB2.name, bytes: bufB.length, keys: Object.keys(dump.keys).length });
    return;
  }
  if (op === "kv_diag" && req.method === "POST") {
    const authKD = await getAuthEarly(req);
    if (!ownerRole(authKD)) { res.status(403).json({ error: "Owner only." }); return; }
    const cmdKD = async (arr) => { try { const r = await fetch(KV_URL, { method: "POST", headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(arr) }); return { status: r.status, body: (await r.text()).slice(0, 300) }; } catch (e) { return { err: String(e).slice(0, 200) }; } };
    res.json({ host: (KV_URL || "unset").replace(/^https?:\/\//, "").split("/")[0], raw: await kvRawDiag("lavalle_data"), dbsize: await cmdKD(["DBSIZE"]), keysSample: await cmdKD(["SCAN", "0", "COUNT", "20"]) });
    return;
  }
  if (op === "kv_health" && req.method === "POST") {
    const authKH = await getAuthEarly(req);
    if (!ownerRole(authKH)) { res.status(403).json({ error: "Owner only." }); return; }
    const cmd = async (arr) => { const r = await fetch(KV_URL, { method: "POST", headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(arr) }); return { status: r.status, body: (await r.text()).slice(0, 300) }; };
    const dbsize = await cmd(["DBSIZE"]);
    const probe = await cmd(["SET", "lh_probe", String(Date.now()), "EX", "60"]);
    const big = await cmd(["SET", "lh_probe_big", "x".repeat(200000), "EX", "60"]);
    res.json({ ok: true, dbsize, probe, big });
    return;
  }
  if (op === "media_migrate" && req.method === "POST") {
    // Move inline-b64 media records to the Drive media store, batch by batch.
    // POST {cursor, n} → {cursor, migrated, skipped, done}; loop until done.
    const okKeyMM = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authMM = okKeyMM ? null : await getAuthEarly(req);
    if (!okKeyMM && !ownerRole(authMM)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const gtMM = await googleToken();
    if (!gtMM) { res.status(400).json({ error: "google_not_connected" }); return; }
    const bMM = req.body || {};
    const cmdMM = async (arr) => { const r = await fetch(KV_URL, { method: "POST", headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(arr) }); const d = await r.json().catch(() => ({})); return d.result; };
    let cursorMM = String(bMM.cursor || "0");
    const limMM = Math.min(Number(bMM.n) || 15, 40);
    let migrated = 0, skipped = 0, failed = 0;
    const t0MM = Date.now();
    do {
      const r = await cmdMM(["SCAN", cursorMM, "MATCH", "media_*", "COUNT", "100"]);
      if (!r) break;
      cursorMM = String(r[0]);
      for (const k of r[1] || []) {
        if (migrated >= limMM || Date.now() - t0MM > 40000) break;
        const rec = await kvGet(k);
        if (!rec || !rec.b64) { skipped++; continue; }
        const resMM = await mediaStore(k.slice(6), rec.type || rec.ct || "image/jpeg", Buffer.from(rec.b64, "base64"));
        if (resMM.driveId) migrated++; else { failed++; break; }
      }
      if (migrated >= limMM || failed || Date.now() - t0MM > 40000) break;
    } while (cursorMM !== "0");
    res.json({ ok: !failed, cursor: cursorMM, migrated, skipped, failed, done: cursorMM === "0" && !failed, ms: Date.now() - t0MM });
    return;
  }
  if (op === "media_gc" && req.method === "POST") {
    const okKeyGC = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authGC = okKeyGC ? null : await getAuthEarly(req);
    if (!okKeyGC && !ownerRole(authGC)) { res.status(403).json({ error: "Owner only." }); return; }
    let bGC = req.body || {};
    // daily auto-sweep (the quota filled twice in a week — Oct 6 + Oct 13):
    // the pinger calls ?auto=1 every 15 min; it actually runs once a day and
    // deletes ONLY media nothing references.
    if (req.query.auto === "1") {
      const lastGC = (await kvGet("media_gc_last")) || 0;
      if (Date.now() - lastGC < 24 * 3600 * 1000) { res.json({ ok: true, skipped: "ran within 24h" }); return; }
      await kvSet("media_gc_last", Date.now());
      bGC = { apply: true };
    }
    const cmd = async (arr) => { const r = await fetch(KV_URL, { method: "POST", headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(arr) }); const d = await r.json().catch(() => ({})); return d.result; };
    const pipe = async (cmds) => { const r = await fetch(KV_URL + "/pipeline", { method: "POST", headers: { Authorization: `Bearer ${KV_TOKEN}`, "Content-Type": "application/json" }, body: JSON.stringify(cmds) }); return (await r.json().catch(() => [])) || []; };
    const t0 = Date.now();
    // 1. every key
    let cursor = "0"; const keys = [];
    do { const r = await cmd(["SCAN", cursor, "COUNT", "1000"]); if (!r) break; cursor = String(r[0]); keys.push(...(r[1] || [])); } while (cursor !== "0" && keys.length < 200000);
    const mediaKeys = keys.filter((k) => k.startsWith("media_"));
    const otherKeys = keys.filter((k) => !k.startsWith("media_") && !k.startsWith("lh_probe"));
    // 2. tokens referenced anywhere outside the media store
    const referenced = new Set((bGC.keep || []).map(String));
    for (let i = 0; i < otherKeys.length; i += 20) {
      const chunk = otherKeys.slice(i, i + 20);
      const vals = await pipe(chunk.map((k) => ["GET", k]));
      for (const v of vals) { const s = typeof (v && v.result) === "string" ? v.result : JSON.stringify((v && v.result) || ""); for (const m of s.matchAll(/[A-Za-z0-9]{14,}/g)) referenced.add(m[0]); }
      if (Date.now() - t0 > 40000) { res.json({ ok: false, error: "timeout while scanning references", scanned: i, ofKeys: otherKeys.length, mediaKeys: mediaKeys.length }); return; }
    }
    const orphans = mediaKeys.filter((k) => !referenced.has(k.slice(6)));
    let deleted = 0;
    if (bGC.apply) {
      // Drive-backed records: trash the Drive file too, so orphans don't pile
      // up in the media-store folder (b64 records just get their key deleted).
      const gtGC = await googleToken().catch(() => null);
      for (let i = 0; i < orphans.length; i += 50) {
        const chunkGC = orphans.slice(i, i + 50);
        if (gtGC) {
          const vals = await pipe(chunkGC.map((k) => ["GET", k]));
          for (const v of vals) {
            try {
              const o = JSON.parse((v && v.result) || "null");
              if (o && o.driveId) await fetch("https://www.googleapis.com/drive/v3/files/" + o.driveId, { method: "PATCH", headers: { Authorization: "Bearer " + gtGC, "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) }).catch(() => {});
            } catch (eO) {}
          }
        }
        const r = await cmd(["DEL", ...chunkGC]);
        deleted += Number(r) || 0;
        if (Date.now() - t0 > 50000) break;
      }
    }
    res.json({ ok: true, keys: keys.length, mediaKeys: mediaKeys.length, otherKeys: otherKeys.length, referencedTokens: referenced.size, orphans: orphans.length, sample: orphans.slice(0, 8), deleted, applied: !!bGC.apply, ms: Date.now() - t0 });
    return;
  }
  if (op === "media_put" && req.method === "POST") {
    const b = req.body || {};
    const m = /^data:(image\/[\w+.-]+);base64,(.+)$/.exec(String(b.dataUrl || ""));
    if (!m) { res.status(400).json({ error: "Expected an image data URL." }); return; }
    const id = "m" + randomBytes(10).toString("hex");
    const stMP = await mediaStore(id, m[1], Buffer.from(m[2], "base64"));
    // `drive` tells the caller WHERE the bytes landed. mediaStore falls back to
    // inline base64 in KV when Drive is disconnected, which is right for a one
    // off card cover and wrong for a bulk push — the wardrobe sync uploads a
    // cutout per piece and would fill the 256MB cap. It watches this flag and
    // stops rather than carrying on into KV.
    res.json({ ok: true, id, url: "/api/data?op=media&id=" + id, drive: !!stMP.driveId });
    return;
  }
  // Public like card_media/drive_img — <img> tags can't send the app token.
  if (req.method === "GET" && op === "media") {
    const id = String(req.query.id || "").replace(/\.jpe?g$/i, "").replace(/[^a-zA-Z0-9_-]/g, "");
    const rec = id && (await kvGet("media_" + id));
    if (!rec || (!rec.b64 && !rec.driveId)) { res.status(404).send("no media"); return; }
    let rawM;
    if (rec.b64) rawM = Buffer.from(rec.b64, "base64");
    else {
      const tokM = await googleToken();
      if (!tokM) { res.status(503).send("google_not_connected"); return; }
      const irM = await fetch(`https://www.googleapis.com/drive/v3/files/${rec.driveId}?alt=media&supportsAllDrives=true`, { headers: { Authorization: "Bearer " + tokM } });
      if (!irM.ok) { res.status(502).send("drive_fail"); return; }
      rawM = Buffer.from(await irM.arrayBuffer());
    }
    // Same ?fit= shaping as Drive images — uploaded covers publish too.
    const fitted = await fitImage(rawM, rec.type || rec.ct || "image/jpeg", req.query.fit);
    const buf = fitted.buf;
    res.setHeader("Content-Type", fitted.ctype);
    res.setHeader("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable");
    res.send(buf);
    return;
  }

  // Stream a Drive image by file id via the app's Google token — lets a board
  // card cover be a tiny reference (?op=drive_img&id=…) instead of inline base64,
  // and renders for every viewer (server holds the token). Unauthenticated like
  // card_media, since <img> tags can't send the x-app-token header.
  if (req.method === "GET" && op === "drive_img") {
    const id = String(req.query.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!id) { res.status(400).send("no id"); return; }
    try {
      const token = await googleToken();
      if (!token) { res.status(400).send("google_not_connected"); return; }
      const ir = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, { headers: { Authorization: "Bearer " + token } });
      if (!ir.ok) { res.status(ir.status).send("drive_fail"); return; }
      let buf = Buffer.from(await ir.arrayBuffer());
      let ctype = ir.headers.get("content-type") || "image/jpeg";
      const fitted = await fitImage(buf, ctype, req.query.fit);
      buf = fitted.buf; ctype = fitted.ctype;
      res.setHeader("Content-Type", ctype);
      res.setHeader("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable");
      res.send(buf);
    } catch (e) { res.status(500).send("err"); }
    return;
  }

  // Download a card's cover at its best available resolution: the Drive
  // original (card.coverUrl Drive link → drive_img ref → the board's
  // <Month>/Cover photos/<n>.jpg), else the media-store copy. Streams as an
  // attachment. Public by ids, like drive_img — <a download> can't send headers.
  if (req.method === "GET" && op === "cover_download") {
    const bkD = String(req.query.board || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const cidD = String(req.query.card || "").replace(/[^a-zA-Z0-9_-]/g, "");
    const rawD = await kvGet("lavalle_data"); const blobD = Array.isArray(rawD) ? rawD[0] : rawD;
    const bdD = blobD && blobD.boards && blobD.boards[bkD];
    const cardD = bdD && (bdD.cards || []).find((c) => c.id === cidD);
    if (!cardD) { res.status(404).send("no card"); return; }
    const safeName = (String(cardD.name || "cover").replace(/[^\w\- ]+/g, "").trim().replace(/\s+/g, "-") || "cover").slice(0, 80);
    const idFromLink = (s) => ((String(s || "").match(/[-\w]{25,}/) || [])[0]) || null;
    let fidD = cardD.coverUrl ? idFromLink(cardD.coverUrl) : null;
    if (!fidD && /op=drive_img/.test(cardD.cover || "")) fidD = (/[?&]id=([-\w]+)/.exec(cardD.cover) || [])[1] || null;
    const tokenD = await googleToken();
    if (!fidD && tokenD) {
      const nD = (/^post\s*(\d+)/i.exec(cardD.name || "") || [])[1];
      const cfgD = bkD === "the-fold" ? { root: "1lHEphb2pERjSK3sLktXxRgoC_GAvLMcC", mk: "fold_working_month" } : bkD === "lavalle-sisters" ? { root: "1L6Y0HBNlFmFGt5tWDtsJUL-7jGeGQ8JU", mk: "sisters_working_month" } : null;
      if (nD && cfgD) {
        try {
          const lsD = async (fid) => (await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "' in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + tokenD } })).json()).files || [];
          const monthD = String((await kvGet(cfgD.mk)) || "September");
          const mF = (await lsD(cfgD.root)).find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === monthD.toLowerCase());
          const cpF = mF && (await lsD(mF.id)).find((f) => f.mimeType === "application/vnd.google-apps.folder" && /^cover photos$/i.test((f.name || "").trim()));
          const hit = cpF && (await lsD(cpF.id)).find((f) => new RegExp("^" + nD + "\\.(jpe?g|png|heic|webp)$", "i").test((f.name || "").trim()));
          if (hit) fidD = hit.id;
        } catch (eD) {}
      }
    }
    try {
      if (fidD && tokenD) {
        const ir = await fetch(`https://www.googleapis.com/drive/v3/files/${fidD}?alt=media&supportsAllDrives=true`, { headers: { Authorization: "Bearer " + tokenD } });
        if (ir.ok) {
          const ct = ir.headers.get("content-type") || "image/jpeg";
          const ext = /png/.test(ct) ? "png" : /heic/.test(ct) ? "heic" : /webp/.test(ct) ? "webp" : "jpg";
          res.setHeader("Content-Type", ct);
          res.setHeader("Content-Disposition", `attachment; filename="${safeName}.${ext}"`);
          res.setHeader("Cache-Control", "private, max-age=0");
          res.send(Buffer.from(await ir.arrayBuffer()));
          return;
        }
      }
      if (cardD.cover) {
        const u = /^https?:/.test(cardD.cover) ? cardD.cover : APP_ORIGIN + cardD.cover;
        const mr = await fetch(u);
        if (mr.ok) {
          const ct = mr.headers.get("content-type") || "image/jpeg";
          res.setHeader("Content-Type", ct);
          res.setHeader("Content-Disposition", `attachment; filename="${safeName}.${/png/.test(ct) ? "png" : "jpg"}"`);
          res.setHeader("Cache-Control", "private, max-age=0");
          res.send(Buffer.from(await mr.arrayBuffer()));
          return;
        }
      }
      res.status(404).send("no cover source");
    } catch (eD2) { res.status(500).send("err"); }
    return;
  }

  // Stream a Drive video by id — the public video_url Instagram fetches when it
  // ingests a Reel. Streamed (not buffered) with Range passthrough so large
  // files don't blow the function's response limit. Uses the app's Google token
  // internally, so the file never has to be shared publicly on Drive.
  if (req.method === "GET" && op === "drive_video") {
    const id = String(req.query.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!id) { res.status(400).send("no id"); return; }
    try {
      const token = await googleToken();
      if (!token) { res.status(400).send("google_not_connected"); return; }
      const hdrs = { Authorization: "Bearer " + token };
      if (req.headers.range) hdrs.Range = req.headers.range;
      const ir = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?alt=media&supportsAllDrives=true`, { headers: hdrs });
      if (!ir.ok && ir.status !== 206) { res.status(ir.status).send("drive_fail"); return; }
      res.status(ir.status);
      res.setHeader("Content-Type", ir.headers.get("content-type") || "video/mp4");
      res.setHeader("Accept-Ranges", "bytes");
      const cl = ir.headers.get("content-length"); if (cl) res.setHeader("Content-Length", cl);
      const cr = ir.headers.get("content-range"); if (cr) res.setHeader("Content-Range", cr);
      res.setHeader("Cache-Control", "public, max-age=31536000, s-maxage=31536000, immutable");
      if (ir.body) { Readable.fromWeb(ir.body).pipe(res); } else { res.end(); }
    } catch (e) { res.status(500).send("err"); }
    return;
  }

  // Invite details: lets the accept screen greet the person by name.
  if (req.method === "GET" && op === "invite_info") {
    const t = (req.query.invite || "").trim();
    const users = (await kvGet("lavalle_users")) || [];
    const u = users.find((x) => x.inviteToken && x.inviteToken === t && !x.revoked);
    if (!u || (u.inviteExp && Date.now() > u.inviteExp)) { res.status(404).json({ error: "This invite link is no longer valid. Ask for a new one." }); return; }
    res.json({ name: u.name, email: u.email, role: u.role });
    return;
  }

  // Accept an invite: set a personal password, get a session token.
  if (req.method === "POST" && op === "accept") {
    const b = req.body || {};
    const t = (b.invite || "").trim();
    const pw = b.password || "";
    if (pw.length < 8) { res.status(400).json({ error: "Password must be at least 8 characters." }); return; }
    const users = (await kvGet("lavalle_users")) || [];
    const u = users.find((x) => x.inviteToken && x.inviteToken === t && !x.revoked);
    if (!u || (u.inviteExp && Date.now() > u.inviteExp)) { res.status(404).json({ error: "This invite link is no longer valid. Ask for a new one." }); return; }
    u.salt = randomBytes(16).toString("hex");
    u.hash = hashPassword(pw, u.salt);
    u.inviteToken = null;
    u.inviteExp = null;
    u.acceptedAt = new Date().toISOString();
    await kvSet("lavalle_users", users);
    res.json({ token: makeUserToken(u), user: { name: u.name, role: u.role, email: u.email, pages: u.pages || null, denySegs: u.denySegs || null } });
    return;
  }

  // ── Team meetings (Fathom) ───────────────────────────────────────────────────
  // Fathom fires this webhook when a meeting finishes processing. The meeting is
  // stored for the Meetings tab, and its notes are auto-emailed to the saved
  // recipients. Secured by the shared publish key in the URL she pastes into
  // Fathom's webhook settings.
  if (op === "fathom_webhook" && req.method === "POST") {
    if (!process.env.PUBLISH_KEY || req.query.key !== process.env.PUBLISH_KEY) { res.status(403).json({ error: "bad key" }); return; }
    const b = req.body || {};
    // liberal field mapping — Fathom payloads vary by event version
    const title = String(b.title || b.meeting_title || (b.meeting || {}).title || "Meeting").slice(0, 160);
    const url2 = String(b.share_url || b.url || b.recording_url || (b.recording || {}).url || "").slice(0, 500);
    const when = String(b.started_at || b.created_at || (b.meeting || {}).scheduled_start_time || new Date().toISOString());
    const summary = String(b.summary || (b.ai_summary || {}).markdown_formatted || b.markdown_formatted || "").slice(0, 6000);
    const raw = await kvGet("lavalle_data");
    const blob = Array.isArray(raw) ? raw[0] : raw;
    if (!blob) { res.json({ ok: false }); return; }
    blob.teamMeetings = blob.teamMeetings || { recipients: [], items: [] };
    const item = { id: "mt" + randomBytes(5).toString("hex"), title, url: url2, date: when, summary, from: "fathom", sentTo: [] };
    blob.teamMeetings.items.unshift(item);
    blob.teamMeetings.items = blob.teamMeetings.items.slice(0, 300);
    const recips = (blob.teamMeetings.recipients || []).filter((e2) => /@/.test(e2));
    const apiKey = process.env.RESEND_API_KEY;
    if (apiKey && recips.length) {
      const from = process.env.RESEND_FROM || "Lavalle Haus OS <onboarding@resend.dev>";
      const html = '<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;padding:24px">'
        + '<p style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#8F8676;font-family:Arial">Meeting notes</p>'
        + '<p style="font-size:17px;color:#1A1A1A">' + title + "</p>"
        + (summary ? '<div style="font-size:13px;color:#444;white-space:pre-wrap">' + summary.replace(/</g, "&lt;") + "</div>" : "")
        + (url2 ? '<p><a href="' + url2 + '" style="display:inline-block;background:#1A1A1A;color:#fff;text-decoration:none;padding:11px 20px;letter-spacing:2px;font-family:Arial;font-size:11px;text-transform:uppercase">View recording</a></p>' : "")
        + '<p style="font-size:11px;color:#71716C">Sent automatically from Lavalle Haus.</p></div>';
      for (const to of recips) {
        try {
          const rr = await fetch("https://api.resend.com/emails", { method: "POST", headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" }, body: JSON.stringify({ from, to: [to], subject: "Meeting notes — " + title, html }) });
          if (rr.ok) item.sentTo.push(to);
        } catch (e2) {}
      }
    }
    await kvSet("lavalle_data", blob);
    // File the meeting into Drive: "Meeting Recordings" → Marketing | R&D.
    // A text doc per meeting (title, date, notes, recording link) — the
    // recording itself stays hosted on Fathom, the doc is the searchable trail.
    let drive = null;
    try {
      const gt = await googleToken();
      if (gt) {
        const dept = /r\s*&\s*d|manufactur|supplier|formul|packag|lab\b|sample/i.test(title + " " + summary.slice(0, 400)) ? "R&D" : "Marketing";
        const findOrCreate = async (name, parent) => {
          const q = encodeURIComponent("name='" + name.replace(/'/g, "\\'") + "' and mimeType='application/vnd.google-apps.folder' and trashed=false" + (parent ? " and '" + parent + "' in parents" : ""));
          const fr = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + q + "&fields=files(id)&supportsAllDrives=true", { headers: { Authorization: "Bearer " + gt } })).json();
          if (fr.files && fr.files[0]) return fr.files[0].id;
          const cr = await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true", {
            method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": "application/json" },
            body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: parent ? [parent] : undefined }),
          })).json();
          return cr.id;
        };
        const rootId = await findOrCreate("Meeting Recordings", null);
        const deptId = await findOrCreate(dept, rootId);
        const fname = (when || "").slice(0, 10) + " — " + title;
        const body2 = title + "\n" + when + "\n\nRecording: " + (url2 || "(no link)") + "\n\n" + (summary || "(no notes)");
        const boundary = "lhmeet" + Date.now();
        const mp = "--" + boundary + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n"
          + JSON.stringify({ name: fname, parents: [deptId], mimeType: "application/vnd.google-apps.document" })
          + "\r\n--" + boundary + "\r\nContent-Type: text/plain; charset=UTF-8\r\n\r\n" + body2 + "\r\n--" + boundary + "--";
        const up = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true", {
          method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": "multipart/related; boundary=" + boundary },
          body: mp,
        })).json();
        if (up.id) { drive = { fileId: up.id, dept }; item.driveFileId = up.id; item.dept = dept; await kvSet("lavalle_data", blob); }
      }
    } catch (e2) {}
    res.json({ ok: true, stored: item.id, emailed: item.sentTo.length, drive });
    return;
  }
  // Calendar-subscription feed: add this URL once in Google Calendar
  // ("Other calendars → From URL") and every meeting shows up and stays synced.
  if (op === "meetings_ics" && req.method === "GET") {
    if (!process.env.PUBLISH_KEY || req.query.key !== process.env.PUBLISH_KEY) { res.status(403).send("bad key"); return; }
    const raw = await kvGet("lavalle_data");
    const blob = Array.isArray(raw) ? raw[0] : raw;
    const items = ((blob || {}).teamMeetings || {}).items || [];
    const esc = (t) => String(t || "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");
    const dt = (iso) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const lines = ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Lavalle Haus//Meetings//EN", "X-WR-CALNAME:Lavalle Haus Meetings"];
    for (const m of items) {
      const start = new Date(m.date || Date.now());
      const end = new Date(start.getTime() + 3600000);
      lines.push("BEGIN:VEVENT", "UID:" + m.id + "@lavalle-haus-os", "DTSTAMP:" + dt(start.toISOString()), "DTSTART:" + dt(start.toISOString()), "DTEND:" + dt(end.toISOString()), "SUMMARY:" + esc(m.title), "DESCRIPTION:" + esc((m.summary || "").slice(0, 500) + (m.url ? "\n" + m.url : "")), "END:VEVENT");
    }
    lines.push("END:VCALENDAR");
    res.setHeader("Content-Type", "text/calendar; charset=utf-8");
    res.send(lines.join("\r\n"));
    return;
  }

  // ── The Fold cover watcher ───────────────────────────────────────────────────
  // Runs daily: finds month folders under The Fold > Social Media that contain
  // a "Cover Photos" subfolder (found via SEARCH, because child listings on
  // that shared drive are patchy), syncs numbered files onto the Schedule 1-21
  // cards, and writes a caption + 2 broad TikTok tags for each NEW cover using
  // vision + the live thefoldlabel.com catalog. Old captions are stashed in
  // card comments, never destroyed.
  // Whose Google account is the app? (i.e., whom to share Drive folders with)
  if (req.method === "GET" && op === "drive_whoami") {
    const auth0d = await getAuthEarly(req);
    if (!ownerRole(auth0d)) { res.status(403).json({ error: "Owner only." }); return; }
    const gt = await googleToken();
    if (!gt) { res.json({ connected: false }); return; }
    const d0 = await (await fetch("https://www.googleapis.com/drive/v3/about?fields=user", { headers: { Authorization: "Bearer " + gt } })).json();
    res.json({ connected: true, user: d0.user || null });
    return;
  }
  if (op === "fold_cover_sync" && req.method === "POST") {
    const okKey = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const auth0c = okKey ? null : await getAuthEarly(req);
    if (!okKey && !ownerRole(auth0c)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const SM = "1lHEphb2pERjSK3sLktXxRgoC_GAvLMcC"; // The Fold > Social Media
    const gt = await googleToken();
    if (!gt) { res.status(400).json({ error: "google_not_connected" }); return; }
    const gfetch = async (u) => (await fetch(u, { headers: { Authorization: "Bearer " + gt } })).json();
    // 1. all Cover Photos folders → keep those whose parent is a month under SM
    const sr = await gfetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("name contains 'Cover Photos' and mimeType='application/vnd.google-apps.folder' and trashed=false") + "&fields=files(id,name,parents)&pageSize=50&supportsAllDrives=true&includeItemsFromAllDrives=true");
    // A month folder counts when its parent chain is Social Media directly
    // (…/Social Media/September/Cover Photos) OR goes through a year folder
    // (…/Social Media/2027/January/Cover Photos) — both layouts work, every
    // month, every year, no per-month setup.
    const MO = ["january","february","march","april","may","june","july","august","september","october","november","december"];
    const months = [];
    for (const f of sr.files || []) {
      const pid = (f.parents || [])[0];
      if (!pid) continue;
      const pm = await gfetch("https://www.googleapis.com/drive/v3/files/" + pid + "?fields=id,name,parents&supportsAllDrives=true");
      const mi = MO.findIndex((x) => (pm.name || "").trim().toLowerCase().startsWith(x));
      if (mi < 0) continue;
      const gpid = (pm.parents || [])[0];
      let year = null;
      if (gpid === SM) {
        // no year folder: a month far behind today means NEXT year (a January
        // folder made in November is January of the coming year)
        const now = new Date();
        year = now.getFullYear();
        if (mi < now.getMonth() - 5) year += 1;
      } else if (gpid) {
        const gp = await gfetch("https://www.googleapis.com/drive/v3/files/" + gpid + "?fields=id,name,parents&supportsAllDrives=true");
        const ym = /^(20\d{2})$/.exec((gp.name || "").trim());
        if (ym && (gp.parents || []).includes(SM)) year = Number(ym[1]);
      }
      if (year !== null) months.push({ month: pm.name.trim(), year, mi, folderId: f.id, date: new Date(year, mi, 1) });
    }
    if (!months.length) { res.json({ ok: true, note: "no month folders found" }); return; }
    // 2. prefer THIS month; else the nearest upcoming; else the latest past
    const thisMonth = new Date(new Date().getFullYear(), new Date().getMonth(), 1);
    const current = months.find((m) => m.date.getTime() === thisMonth.getTime());
    const upcoming = months.filter((m) => m.date > thisMonth).sort((a, b) => a.date - b.date)[0];
    const latest = months.sort((a, b) => b.date - a.date)[0];
    const target = current || upcoming || latest;
    // 3. numbered files inside it
    const lr = await gfetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + target.folderId + "' in parents and trashed=false") + "&fields=files(id,name)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true");
    const byN = {};
    for (const f of lr.files || []) { const m2 = /^(\d{1,2})\./.exec(f.name); if (m2) byN[Number(m2[1])] = f.id; }
    // 4. sync onto Schedule 1-21 cards
    const raw = await kvGet("lavalle_data");
    const blob = Array.isArray(raw) ? raw[0] : raw;
    const board = blob && blob.boards && blob.boards["the-fold"];
    if (!board) { res.json({ ok: false, error: "no board" }); return; }
    const schedIds = new Set((board.lists || []).filter((l) => /^schedule\s*1\s*[-–]\s*21$/i.test((l.name || "").trim())).map((l) => l.id));
    const changed = [];
    for (const card of board.cards) {
      if (!schedIds.has(card.listId)) continue;
      const m3 = /^post\s*(\d+)/i.exec(card.name || "");
      const fid = m3 && byN[Number(m3[1])];
      // FILL-ONLY (her rules, Oct 5 2026): the grid is the cover of record —
      // this sync only dresses cards that have NO cover yet, and never writes
      // process notes into the card's comments (comments are team-only).
      if (!fid || card.cover) continue;
      card.cover = "/api/data?op=drive_img&id=" + fid;
      card.coverUrl = "https://drive.google.com/file/d/" + fid + "/view";
      changed.push({ card, n: Number(m3[1]) });
    }
    // 5. caption + tags for new covers (vision, capped per run)
    const akey = process.env.ANTHROPIC_API_KEY;
    let captioned = 0;
    if (akey && changed.length) {
      let catalog = "Romy Cardigan, Lucia Dress, Olivia Dress, Iris Dress, Renata Dress, Margaux Blouse, Sera Top, Sable Pant, Luce Pants, Hazel Sweater, Dove Sweater, Selene Necklace, Cora Bracelet, Mira Earrings";
      try {
        const site = await (await fetch("https://thefoldlabel.com/collections/all")).text();
        const names = [...new Set([...site.matchAll(/\/products\/([a-z0-9-]+)/g)].map((x) => x[1].replace(/-/g, " ")))].slice(0, 40);
        if (names.length > 3) catalog = names.join(", ");
      } catch (e3) {}
      for (const ch of changed.slice(0, 8)) {
        try {
          const r4 = await fetch("https://api.anthropic.com/v1/messages", {
            method: "POST", headers: { "x-api-key": akey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
            body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 300, messages: [{ role: "user", content: [
              { type: "image", source: { type: "url", url: APP_ORIGIN + ch.card.cover + "&fit=igfeed" } },
              { type: "text", text: "This is a grid post for The Fold (thefoldlabel.com) — quiet-luxury womenswear, The Row/Toteme register. Catalog: " + catalog + ". Write ONE understated sentence describing what's pictured (name the product ONLY if clearly identifiable from the catalog; plain punctuation, never an em dash), plus exactly 2 broad TikTok hashtags (never the brand name, no niche tags — think #quietluxury #ootd #minimalstyle #naturalfibers #knitwear #outfitideas #styleinspo). Return ONLY JSON: {\"caption\":\"…\",\"tags\":\"#a #b\"}" },
            ] }] }),
          });
          const d4 = await r4.json();
          const txt = ((d4.content || [])[0] || {}).text || "";
          const parsed = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
          if (parsed.caption && !isCourtneyCard(ch.card)) { ch.card.desc = String(parsed.caption).slice(0, 300); ch.card.tags = String(parsed.tags || "").slice(0, 80); captioned++; }
        } catch (e4) {}
      }
    }
    // ── Step 3: format detection ─────────────────────────────────────────────
    // Look at the month's ASSETS (videos, image sets) and label each post
    // [reel] / [carousel] / [IG static] from what actually exists — plus link
    // the asset onto the card so publishing has it. Expected mix: ~10-12 reels,
    // mostly carousels, a couple of statics. Scans the month folder AND any
    // "Content by the Loft" folder beside/inside it, one level of subfolders.
    const fmt = { relabeled: 0, linked: 0, scanned: 0 };
    try {
      const roots = [target.folderId];
      const monthParentQ = await gfetch("https://www.googleapis.com/drive/v3/files/" + target.folderId + "?fields=parents&supportsAllDrives=true");
      const monthId = (monthParentQ.parents || [])[0]; // the month folder itself (Cover Photos' parent)
      if (monthId) roots.push(monthId);
      // Provider folders: The Loft (video/photo content) and Ashe Design
      // (ecomm imagery) — both live under Social Media or inside the month,
      // with month-named subfolders that the scanner walks into.
      for (const provider of ["Loft", "Ashe"]) {
        const pq = await gfetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("name contains '" + provider + "' and mimeType='application/vnd.google-apps.folder' and trashed=false") + "&fields=files(id,name,parents)&pageSize=20&supportsAllDrives=true&includeItemsFromAllDrives=true");
        for (const lf of pq.files || []) if ((lf.parents || []).some((pp) => pp === monthId || pp === SM)) roots.push(lf.id);
      }
      const assets = {}; // N -> { videos: [ids], folders: [{id, imgs, vids}], images: [ids] }
      const scan = async (fid, depth) => {
        const ls = await gfetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "'" + " in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true");
        for (const f of ls.files || []) {
          fmt.scanned++;
          // Accept "3.mp4", "reel 3.mov", "Post 12", "carousel #4" — she names
          // uploads either way, and both must land on the right Post card.
          const nm5 = (f.name || "").trim().replace(/\.\w+$/, "");
          const m5 = /^(\d{1,2})\b/.exec(nm5) || /^(?:reel|post|video|vid|carousel|story)\s*#?\s*(\d{1,2})$/i.exec(nm5);
          const isDir = f.mimeType === "application/vnd.google-apps.folder";
          if (m5) {
            const n5 = Number(m5[1]);
            if (n5 >= 1 && n5 <= 21) {
              assets[n5] = assets[n5] || { videos: [], folders: [], images: [] };
              if (isDir) {
                const inner = await gfetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + f.id + "'" + " in parents and trashed=false") + "&fields=files(id,mimeType)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true");
                const imgs = (inner.files || []).filter((x) => (x.mimeType || "").startsWith("image/")).length;
                const vids = (inner.files || []).filter((x) => (x.mimeType || "").startsWith("video/")).length;
                assets[n5].folders.push({ id: f.id, imgs, vids });
              } else if ((f.mimeType || "").startsWith("video/")) assets[n5].videos.push(f.id);
              else if ((f.mimeType || "").startsWith("image/") && fid !== target.folderId) assets[n5].images.push(f.id);
            }
          } else if (isDir && depth < 1 && !/cover photos/i.test(f.name || "")) {
            await scan(f.id, depth + 1); // e.g. a "Reels" or "Carousels" folder
          }
        }
      };
      for (const r5 of roots) { try { await scan(r5, 0); } catch (e5) {} }
      for (const card of board.cards) {
        if (!schedIds.has(card.listId)) continue;
        const m6 = /^post\s*(\d+)/i.exec(card.name || "");
        if (!m6) continue;
        const a6 = assets[Number(m6[1])];
        if (!a6) continue;
        const vidInFolder = a6.folders.find((x) => x.vids > 0);
        const carFolder = a6.folders.find((x) => x.imgs >= 2);
        let label = null, asset = null;
        if (a6.videos.length || vidInFolder) { label = "reel"; asset = a6.videos[0] ? "https://drive.google.com/file/d/" + a6.videos[0] + "/view" : "https://drive.google.com/drive/folders/" + vidInFolder.id; }
        else if (carFolder || a6.images.length >= 2) { label = "carousel"; asset = carFolder ? "https://drive.google.com/drive/folders/" + carFolder.id : null; }
        else if (a6.images.length === 1 || a6.folders.some((x) => x.imgs === 1)) { label = "IG static"; const sf = a6.folders.find((x) => x.imgs === 1); asset = a6.images[0] ? "https://drive.google.com/file/d/" + a6.images[0] + "/view" : (sf ? "https://drive.google.com/drive/folders/" + sf.id : null); }
        if (!label) continue;
        const newName = /\[.*?\]/.test(card.name) ? card.name.replace(/\[.*?\]/, "[" + label + "]") : card.name + " [" + label + "]";
        if (newName !== card.name) { card.name = newName; fmt.relabeled++; }
        if (asset && card.assetUrl !== asset && !isCourtneyCard(card)) { card.assetUrl = asset; fmt.linked++; }
      }
    } catch (e6) {}
    // Board backgrounds follow the covers (her rule): when a month's Cover
    // Photos land, The Fold board's background becomes that month's Post 1
    // cover; the other brand boards take their own newest card cover.
    let bgChanged = 0;
    try {
      if (byN[1]) {
        const bgUrl = "/api/data?op=drive_img&id=" + byN[1];
        const fb = blob.boards && blob.boards["the-fold"];
        if (fb && fb.bg !== bgUrl) { fb.bg = bgUrl; bgChanged++; }
      }
      // Her rule: a board background is never a solo shot of either founder —
      // both of them together, or an aesthetic clothing/beauty product image.
      // Automation can't judge that from pixels, so these boards take a
      // designated pick (KV bg_pick_<board>, set during art direction) and are
      // left untouched when none exists.
      for (const bk of ["refillery-haus", "lavalle-sisters"]) {
        const bd = blob.boards && blob.boards[bk];
        if (!bd) continue;
        const pick = await kvGet("bg_pick_" + bk);
        if (pick && bd.bg !== pick) { bd.bg = pick; bgChanged++; }
      }
    } catch (eBG) {}
    if (changed.length || fmt.relabeled || fmt.linked || bgChanged) await kvSet("lavalle_data", blob);
    res.json({ ok: true, month: target.month + " " + target.year, candidates: months.map((m) => m.month + " " + m.year), filesFound: Object.keys(byN).length, coversUpdated: changed.length, captioned, format: fmt, bgChanged });
    return;
  }
  // ── Monthly grid generation: next month's 21-post grid, art-directed ─────────
  // Her rule: a Grid folder under Social Media holds one archive image per month
  // ("August grid.jpg" etc.). This op designs the NEXT month: it pulls candidate
  // photos from "Content by Ashe Design Haus" (that month's folder) and "Content
  // by the Loft" (skipping anything used in the last two months), shows Claude
  // the previous month's archived grid as the flow reference, and asks for a
  // 21-slot ordering tuned to the season's quiet-luxury trends. Then it copies
  // the picks — resized to 1080×1440 — into Social Media/<Month>/Cover Photos as
  // 1.jpg…21.jpg (which fold_cover_sync already dresses onto cards daily) and
  // renders the montage into Grid/<Month>.
  // One Vercel run can't move 21 images, so the op is a resumable state machine
  // (plan → copy in batches of 4 → composite), with progress in KV; call it
  // repeatedly until stage:"done". Body: {month?, year?, reset?, dry?}.
  // Generated-grid archive list for the planner's month dropdown: every
  // Social Media/<Month>/grid/"<Month> grid.jpg" that exists.
  if (op === "fold_grid_list" && req.method === "GET") {
    const authGL = await getAuthEarly(req);
    if (!authGL) { res.status(401).json({ error: "Locked." }); return; }
    const SMgl = "1lHEphb2pERjSK3sLktXxRgoC_GAvLMcC";
    const gtGL = await googleToken();
    if (!gtGL) { res.status(400).json({ error: "google_not_connected" }); return; }
    const listGL = async (fid) => (await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "' in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtGL } })).json()).files || [];
    const MOgl = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    const out = [];
    try {
      for (const f of await listGL(SMgl)) {
        if (f.mimeType !== "application/vnd.google-apps.folder") continue;
        const mi2 = MOgl.findIndex((m) => (f.name || "").trim().toLowerCase() === m.toLowerCase());
        if (mi2 < 0) continue;
        const sub = (await listGL(f.id)).find((s) => s.mimeType === "application/vnd.google-apps.folder" && (s.name || "").trim().toLowerCase() === "grid");
        if (!sub) continue;
        const gf = (await listGL(sub.id)).find((s) => / grid\.(jpe?g|png)$/i.test(s.name || ""));
        if (gf) out.push({ month: MOgl[mi2], mi: mi2, fileId: gf.id });
      }
    } catch (eGL) {}
    out.sort((a, b) => a.mi - b.mi);
    res.json({ grids: out });
    return;
  }
  // ── Trello → Courtney ideas sync ─────────────────────────────────────────
  // Standing rule: the 12 ideas on the Lavalle Sisters Trello board's
  // "COURTNEY CONTENT IDEAS" list mirror into the app board's "Courtney Posts
  // 1-12" list. Numbering is stable; new Trello ideas append as the next C#.
  // Needs TRELLO_KEY/TRELLO_TOKEN env (board is private); silently skips when
  // absent so the pinger can call it unconditionally.
  if (op === "trello_courtney_sync" && req.method === "POST") {
    const okKeyT = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authT = okKeyT ? null : await getAuthEarly(req);
    if (!okKeyT && !ownerRole(authT)) { res.status(403).json({ error: "Owner or key only." }); return; }
    if (!process.env.TRELLO_KEY || !process.env.TRELLO_TOKEN) { res.json({ ok: false, skipped: "trello_not_connected" }); return; }
    const trUrl = "https://api.trello.com/1/boards/o5o07L33?lists=open&cards=open&card_fields=name,idList&list_fields=name&key=" + process.env.TRELLO_KEY + "&token=" + process.env.TRELLO_TOKEN;
    const tb = await (await fetch(trUrl)).json();
    const src = (tb.lists || []).find((l) => /courtney content ideas/i.test(l.name || ""));
    if (!src) { res.json({ ok: false, error: "no COURTNEY CONTENT IDEAS list on Trello" }); return; }
    const ideas = (tb.cards || []).filter((c) => c.idList === src.id).map((c) => (c.name || "").trim()).filter(Boolean);
    const rawT = await kvGet("lavalle_data");
    const blobT = Array.isArray(rawT) ? rawT[0] : rawT;
    const bdT = blobT && blobT.boards && blobT.boards["lavalle-sisters"];
    if (!bdT) { res.json({ ok: false, error: "no lavalle-sisters board" }); return; }
    let crtT = bdT.lists.find((l) => /courtney\s*posts/i.test(l.name || ""));
    if (!crtT) { crtT = { id: "l" + Math.random().toString(36).slice(2, 9), name: "Courtney Posts 1-12" }; bdT.lists.push(crtT); }
    const curT = bdT.cards.filter((c) => c.listId === crtT.id);
    let maxN = 0;
    for (const c of curT) { const mN = /^c\s*(\d+)/i.exec(c.name || ""); if (mN) maxN = Math.max(maxN, Number(mN[1])); }
    let addedT = 0;
    for (const idea of ideas) {
      if (curT.some((c) => (c.name || "").includes(idea))) continue;
      maxN++;
      bdT.cards.push({ id: "c" + Math.random().toString(36).slice(2, 10), listId: crtT.id, name: "C" + maxN + " — " + idea, desc: "From Trello: COURTNEY CONTENT IDEAS", labels: [], members: [], attachments: [], links: [], cover: null, done: false });
      addedT++;
    }
    if (addedT) await kvSet("lavalle_data", blobT);
    res.json({ ok: true, ideas: ideas.length, added: addedT });
    return;
  }
  // ── Slack strategy-PDF watch ─────────────────────────────────────────────
  // Her rule (until the Loft contract ends Oct 2026): the Loft drops a monthly
  // strategy PDF for Refillery Haus in Slack — file it automatically into
  // Drive "Strategy & Reports/Strategy Outline" beside the previous months.
  // KV ledger avoids re-saving; newest saved id is reported for follow-up work.
  if (op === "slack_strategy_watch" && req.method === "POST") {
    const okKeyW = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authW = okKeyW ? null : await getAuthEarly(req);
    if (!okKeyW && !ownerRole(authW)) { res.status(403).json({ error: "Owner or key only." }); return; }
    if (Date.now() > Date.UTC(2026, 9, 31)) { res.json({ ok: true, skipped: "loft contract ended" }); return; }
    const mapW = (await kvGet("slack_oauth")) || {};
    const teams = Object.values(mapW).filter((t) => t && t.token);
    if (!teams.length) { res.json({ ok: false, error: "no slack teams connected" }); return; }
    const gtW = await googleToken();
    if (!gtW) { res.status(400).json({ error: "google_not_connected" }); return; }
    const OUTLINE = "1DjnKiexU13hxWHLsVYTGwajrPToty0IH"; // Strategy & Reports/Strategy Outline
    const ledW = (await kvGet("slack_pdf_saved")) || {};
    let saved = 0, checked = 0, lastSaved = null, apiErr = null;
    for (const team of teams) {
      const fl = await (await fetch("https://slack.com/api/files.list?types=pdfs&count=20", { headers: { Authorization: "Bearer " + team.token } })).json();
      if (!fl.ok) { apiErr = fl.error || "files.list failed"; continue; }
      for (const f of fl.files || []) {
        checked++;
        if (ledW[f.id] || !/pdf/i.test(f.filetype || "")) continue;
        const dl = await fetch(f.url_private_download || f.url_private, { headers: { Authorization: "Bearer " + team.token } });
        if (!dl.ok) continue;
        const buf = Buffer.from(await dl.arrayBuffer());
        if (buf.length < 10000) continue;
        const bdW = "lhw" + buf.length.toString(36);
        const metaW = JSON.stringify({ name: f.name || "strategy.pdf", parents: [OUTLINE] });
        const preW = `--${bdW}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaW}\r\n--${bdW}\r\nContent-Type: application/pdf\r\n\r\n`;
        const upW = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name", { method: "POST", headers: { Authorization: "Bearer " + gtW, "Content-Type": `multipart/related; boundary=${bdW}` }, body: Buffer.concat([Buffer.from(preW, "utf8"), buf, Buffer.from(`\r\n--${bdW}--`, "utf8")]) })).json();
        if (upW.id) { ledW[f.id] = upW.id; saved++; lastSaved = { name: f.name, driveId: upW.id }; }
      }
    }
    await kvSet("slack_pdf_saved", ledW);
    res.json({ ok: true, checked, saved, lastSaved, apiErr });
    return;
  }
  // ── Slack channel reader (owner) ─────────────────────────────────────────
  // Lifts a channel's recent messages + attached files out of Slack (the
  // Loft's grid-photo drops in #lavalle-haus) without opening the Slack UI.
  // ?channel=<name> (default lavalle-haus), ?limit, ?thread=<ts> for replies.
  if (op === "slack_channel_pull" && req.method === "GET") {
    const authSP = await getAuthEarly(req);
    if (!ownerRole(authSP)) { res.status(403).json({ error: "Owner only." }); return; }
    const want = String(req.query.channel || "lavalle-haus").toLowerCase();
    const lim = Math.min(100, Number(req.query.limit) || 40);
    const mapSP = (await kvGet("slack_oauth")) || {};
    const out = [];
    for (const [tid, team] of Object.entries(mapSP)) {
      if (!team || !team.token) continue;
      const H = { Authorization: "Bearer " + team.token };
      if (req.query.files) {
        // files.list sees what the bot token can access even in channels it
        // can't list (the strategy-PDF watcher relies on this) — use it to
        // find the Loft's photo drops without channel membership.
        const fl = await (await fetch("https://slack.com/api/files.list?types=" + encodeURIComponent(String(req.query.files)) + "&count=60", { headers: H })).json();
        if (!fl.ok) { out.push({ team: team.name || tid, error: fl.error }); continue; }
        out.push({ team: team.name || tid, files: (fl.files || []).map((f) => ({ id: f.id, name: f.name, mime: f.mimetype, at: new Date((f.created || 0) * 1000).toISOString(), title: f.title, user: f.user, channels: (f.channels || []).concat(f.groups || []), w: f.original_w, h: f.original_h })) });
        continue;
      }
      const cl = await (await fetch("https://slack.com/api/conversations.list?types=public_channel,private_channel&limit=200", { headers: H })).json();
      if (!cl.ok) { out.push({ team: team.name || tid, error: cl.error }); continue; }
      const ch = (cl.channels || []).find((c) => (c.name || "").toLowerCase() === want);
      if (!ch) { out.push({ team: team.name || tid, error: "no #" + want, channels: (cl.channels || []).map((c) => c.name).slice(0, 40) }); continue; }
      const url = req.query.thread
        ? `https://slack.com/api/conversations.replies?channel=${ch.id}&ts=${encodeURIComponent(req.query.thread)}&limit=${lim}`
        : `https://slack.com/api/conversations.history?channel=${ch.id}&limit=${lim}`;
      const hi = await (await fetch(url, { headers: H })).json();
      if (!hi.ok) { out.push({ team: team.name || tid, channelId: ch.id, error: hi.error }); continue; }
      const names = {};
      const uname = async (u) => { if (!u) return "?"; if (!names[u]) { try { const ur = await (await fetch("https://slack.com/api/users.info?user=" + u, { headers: H })).json(); names[u] = (ur.user && (ur.user.real_name || ur.user.name)) || u; } catch (eU) { names[u] = u; } } return names[u]; };
      const msgs = [];
      for (const m of hi.messages || []) {
        msgs.push({ ts: m.ts, at: new Date(parseFloat(m.ts) * 1000).toISOString(), user: await uname(m.user), text: (m.text || "").slice(0, 900), replies: m.reply_count || 0, files: (m.files || []).map((f) => ({ id: f.id, name: f.name, mime: f.mimetype, w: f.original_w, h: f.original_h })) });
      }
      out.push({ team: team.name || tid, channelId: ch.id, msgs });
    }
    res.json({ teams: out });
    return;
  }
  // Stream one Slack file (owner) — url_private needs the bot bearer, so the
  // browser can't load it directly; this proxies it through the app session.
  if (op === "slack_file" && req.method === "GET") {
    const authSF = await getAuthEarly(req);
    if (!ownerRole(authSF)) { res.status(403).json({ error: "Owner only." }); return; }
    const fid = String(req.query.file || "").replace(/[^A-Za-z0-9]/g, "");
    if (!fid) { res.status(400).json({ error: "file id required" }); return; }
    const mapSF = (await kvGet("slack_oauth")) || {};
    for (const team of Object.values(mapSF)) {
      if (!team || !team.token) continue;
      const H = { Authorization: "Bearer " + team.token };
      const fi = await (await fetch("https://slack.com/api/files.info?file=" + fid, { headers: H })).json();
      if (!fi.ok || !fi.file) continue;
      const dl = await fetch(fi.file.url_private_download || fi.file.url_private, { headers: H });
      if (!dl.ok) continue;
      const bufSF = Buffer.from(await dl.arrayBuffer());
      res.setHeader("Content-Type", fi.file.mimetype || "application/octet-stream");
      res.setHeader("Cache-Control", "private, max-age=300");
      res.send(bufSF);
      return;
    }
    res.status(404).json({ error: "file not found in any connected workspace" });
    return;
  }
  // ── Loft → Sisters "Courtney to edit" auto-copy ──────────────────────────
  // Her rule (until the Loft contract ends Oct 2026): every new file the Loft
  // delivers under RH "Content by The Loft" mirrors into Lavalle Sisters /
  // <working month> / "Courtney to edit" / "From the Loft — <delivery folder>"
  // so Courtney never has to ask for shares. KV ledger prevents re-copies;
  // KV sisters_working_month picks the destination month (default September).
  if (op === "loft_sisters_sync" && req.method === "POST") {
    const okKeyL = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authL = okKeyL ? null : await getAuthEarly(req);
    if (!okKeyL && !ownerRole(authL)) { res.status(403).json({ error: "Owner or key only." }); return; }
    if (Date.now() > Date.UTC(2026, 9, 31)) { res.json({ ok: true, skipped: "loft contract ended Oct 2026" }); return; }
    const gtL2 = await googleToken();
    if (!gtL2) { res.status(400).json({ error: "google_not_connected" }); return; }
    const gJ = async (u) => (await (await fetch(u, { headers: { Authorization: "Bearer " + gtL2 } })).json());
    const lsL = async (fid) => (await gJ("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "' in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true")).files || [];
    const mkL = async (name, parent) => {
      const kids = await lsL(parent);
      const hit = kids.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim() === name);
      if (hit) return hit.id;
      return (await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true", { method: "POST", headers: { Authorization: "Bearer " + gtL2, "Content-Type": "application/json" }, body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parent] }) })).json()).id;
    };
    const CBL = "1jphvq5_W89utxArSnbV1sgIpp-ZJ_tCS"; // RH Content by The Loft
    const SIS = "1L6Y0HBNlFmFGt5tWDtsJUL-7jGeGQ8JU"; // Lavalle Sisters folder
    const wm = (await kvGet("sisters_working_month")) || "September";
    const led = (await kvGet("loft_sisters_copied")) || {};
    const monthL = await mkL(wm, SIS);
    const cteL = await mkL("Courtney to edit", monthL);
    let copied = 0, seen = 0;
    const budget = Date.now() + 40000; // stay under the function limit; pinger resumes
    const walkL = async (fid, destParent, label) => {
      for (const f of await lsL(fid)) {
        if (Date.now() > budget) return;
        if (f.mimeType === "application/vnd.google-apps.folder") {
          await walkL(f.id, destParent, label + " — " + (f.name || "").trim());
        } else {
          seen++;
          if (led[f.id]) continue;
          const dst = await mkL("From the Loft — " + label, cteL);
          const cp2 = await (await fetch("https://www.googleapis.com/drive/v3/files/" + f.id + "/copy?supportsAllDrives=true&fields=id", { method: "POST", headers: { Authorization: "Bearer " + gtL2, "Content-Type": "application/json" }, body: JSON.stringify({ name: f.name, parents: [dst] }) })).json();
          if (cp2.id) { led[f.id] = 1; copied++; }
        }
      }
    };
    for (const mf of await lsL(CBL)) {
      if (Date.now() > budget) break;
      if (mf.mimeType !== "application/vnd.google-apps.folder") continue;
      await walkL(mf.id, cteL, (mf.name || "").trim());
    }
    await kvSet("loft_sisters_copied", led);
    res.json({ ok: true, month: wm, copied, seen, more: Date.now() > budget });
    return;
  }
  // ── Lavalle Sisters pre-grid ─────────────────────────────────────────────
  // Her hand-off rule: SHE doesn't wait on Courtney's 12-grid. The app renders
  // a PRE-GRID — her current Schedule 1-21 with any covered Courtney cards
  // woven in after the Mon/Wed/Fri dailies — that she hands over (or Courtney
  // views in the app, then refines herself once she's onboarded in Sept).
  // Montage → Drive archive folder + media store; KV "sisters_pregrid" holds
  // the current pointer for the UI.
  if (op === "sisters_pregrid" && req.method === "POST") {
    const okKeyP = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authP = okKeyP ? null : await getAuthEarly(req);
    if (!okKeyP && !ownerRole(authP)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const gtP = await googleToken();
    if (!gtP) { res.status(400).json({ error: "google_not_connected" }); return; }
    const rawP = await kvGet("lavalle_data");
    const blobP = Array.isArray(rawP) ? rawP[0] : rawP;
    const bdP = blobP && blobP.boards && blobP.boards["lavalle-sisters"];
    if (!bdP) { res.json({ ok: false, error: "no board" }); return; }
    const schedP = bdP.lists.find((l) => /^schedule\s*1\s*[-–]\s*21$/i.test((l.name || "").trim()));
    const courtP = bdP.lists.find((l) => /courtney\s*posts/i.test(l.name || ""));
    if (!schedP) { res.json({ ok: false, error: "no Schedule 1-21 list" }); return; }
    const numP = (c) => Number((/^post\s*(\d+)/i.exec(c.name) || [])[1] || 0);
    const kCards = bdP.cards.filter((c) => c.listId === schedP.id && numP(c) >= 1 && numP(c) <= 21).sort((a, b) => numP(a) - numP(b));
    const cCards = courtP ? bdP.cards.filter((c) => c.listId === courtP.id && c.cover && /\d+/.test(c.name || "")).sort((a, b) => Number((/(\d+)/.exec(a.name) || [])[1]) - Number((/(\d+)/.exec(b.name) || [])[1])) : [];
    // cycle start date from Post 1's title ("Post 1 July 30th"); daily cadence
    const MOP = ["january","february","march","april","may","june","july","august","september","october","november","december"];
    let startP = new Date();
    const mD = /(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})/i.exec((kCards[0] || {}).name || "");
    if (mD) { startP = new Date(Date.UTC(new Date().getUTCFullYear(), MOP.indexOf(mD[1].toLowerCase()), Number(mD[2]))); }
    // Courtney's Mon/Wed/Fri posts only begin once she's actually onboarded —
    // before her start date the grid is Kiabeth's dailies alone.
    const bodyP = req.body || {};
    if (bodyP.courtneyStart) await kvSet("sisters_courtney_start", String(bodyP.courtneyStart).slice(0, 10));
    const cStartS = await kvGet("sisters_courtney_start");
    const cStartT = cStartS ? Date.parse(cStartS + "T00:00:00Z") : 0;
    const seqP = [];
    let ciP = 0;
    for (let d = 0; d < kCards.length; d++) {
      const day = new Date(startP.getTime() + d * 86400000);
      seqP.push({ cover: kCards[d].cover, tag: "K" });
      if ([1, 3, 5].includes(day.getUTCDay()) && day.getTime() >= cStartT && ciP < cCards.length) { seqP.push({ cover: cCards[ciP].cover, tag: "C" }); ciP++; }
    }
    const Jimp = (await import("jimp")).default;
    const rowsP = Math.max(1, Math.ceil(seqP.length / 3));
    const cvP = await new Jimp(1080, rowsP * 480, 0xffffffff);
    for (let i = 0; i < seqP.length; i++) {
      if (!seqP[i].cover) continue;
      try {
        const full = /^https?:/.test(seqP[i].cover) ? seqP[i].cover : APP_ORIGIN + seqP[i].cover;
        const rT = await fetch(full);
        if (!rT.ok) continue;
        const t = (await Jimp.read(Buffer.from(await rT.arrayBuffer()))).cover(360, 480);
        if (seqP[i].tag === "C") { const cx = t.getWidth() - 26, cy = 26, r = 9; t.scan(cx - r - 4, cy - r - 4, (r + 4) * 2, (r + 4) * 2, function (x2, y2, idx2) { const dd = (x2 - cx) * (x2 - cx) + (y2 - cy) * (y2 - cy); if (dd <= r * r) { this.bitmap.data[idx2] = 255; this.bitmap.data[idx2 + 1] = 255; this.bitmap.data[idx2 + 2] = 255; } else if (dd <= (r + 2) * (r + 2)) { this.bitmap.data[idx2] = 120; this.bitmap.data[idx2 + 1] = 114; this.bitmap.data[idx2 + 2] = 104; } }); }
        cvP.composite(t, (2 - (i % 3)) * 360, (rowsP - 1 - Math.floor(i / 3)) * 480);
      } catch (eT) {}
    }
    cvP.quality(88);
    const bufP = await cvP.getBufferAsync(Jimp.MIME_JPEG);
    // media store copy for the in-app viewer
    const midP = "sg" + createHash("sha256").update(bufP).digest("hex").slice(0, 14);
    await mediaStore(midP, "image/jpeg", bufP);
    const up8 = { id: null }; // Drive copy removed — the archive holds exactly the two named grids; the app reads the media-store render
    await kvSet("sisters_pregrid", { mid: midP, fileId: up8.id || null, kTiles: kCards.filter((c) => c.cover).length, cTiles: ciP, at: Date.now() });
    res.json({ ok: true, tiles: seqP.length, kTiles: kCards.filter((c) => c.cover).length, cWoven: ciP, fileId: up8.id || null, view: "/cover/" + midP + ".jpg" });
    return;
  }
  // Board-generic config for the automation suite: the same ops serve the
  // Sisters board and The Fold (minus everything Courtney-specific).
  const SBOARD = (() => {
    const bkq = (req.query && req.query.board) || (req.body && req.body.board) || "";
    if (bkq === "the-fold") return {
      key: "the-fold", label: "THE FOLD", themeLabelBrand: "The Fold (thefoldlabel.com) — quiet-luxury womenswear",
      kvSuffix: "_tf", qs: "&board=the-fold", igMatch: /thefold/i, driveRootId: "1lHEphb2pERjSK3sLktXxRgoC_GAvLMcC", // The Fold > Social Media (month folders)
      monthDefaultKv: "fold_working_month", hasCourtney: false,
      // Month sub-tabs on this board come from each POST'S OWN DATE (a Tue/Thu
      // cycle spans ~2.5 months, so a month tag on the whole column would be a
      // lie), so the grid windows must be calendar months too - see monthWin.
      monthWindows: true,
    };
    // Lavalle Haus (board key is the pre-rebrand "refillery-haus"). Added Oct 24
    // 2026 so the Sisters automation suite — grid tiles, the rendered Grid card,
    // cover sync, the Links card, the month's strategy deck — runs here too.
    if (bkq === "refillery-haus" || bkq === "lavalle-haus") return {
      key: "refillery-haus", label: "LAVALLE HAUS", themeLabelBrand: "@lavallehausofficial — Lavalle Haus (lavallehaus.com), refillable body care, candles and vessels",
      kvSuffix: "_lh", qs: "&board=refillery-haus", igMatch: /lavallehaus/i, driveRootId: "1AiqTBFxc9Qfs9pixso_X2UeLcgIL1W82", // Lavalle Haus > Social Media Management (month folders)
      monthDefaultKv: "lh_working_month", hasCourtney: false,
    };
    return {
      key: "lavalle-sisters", label: "LAVALLE SISTERS", themeLabelBrand: "@lavallesisters — The Fold + Lavalle Haus, run by two sisters",
      kvSuffix: "", qs: "", igMatch: /sister/i, driveRootId: "1L6Y0HBNlFmFGt5tWDtsJUL-7jGeGQ8JU",
      monthDefaultKv: "sisters_working_month", hasCourtney: true,
      // Nov 23 2026 (her ask): the Grid card showed a fixed 10-21 window, so
      // November opened on Post 10 when Courtney had actually stopped posting
      // at Post 4. A cycle no longer lines up with 1-9 / 10-21 - November runs
      // 4-21 after the renumber - so each window is a calendar month here too,
      // the same rule The Fold already uses.
      monthWindows: true,
    };
  })();
  // ── Automations card (plain-English registry) ────────────────────────────
  // Her rule: a card the whole team can read that says what runs on its own,
  // and what triggers it. Regenerated from this registry so it never drifts.
  const AUTOMATIONS = [
    ["Grid card refresh", "Every 15 min", "The Grid card re-renders the numbered windows (split 1–9, 10–21, 22–30, 31–42) from whatever is saved in the grid editor; its cover advances to the window we're in, and a window drops off the card entirely once every post in it is crossed off. White dot = Courtney's post. Card names carry no dates; the slot number is the sequence."],
    ["Monthly strategy trigger", "Every 15 min", "The moment a month's grid is complete (its next-month Schedule 1-21 list has all 21 covers), the channel audit runs as market research and the month's strategy card writes itself from the Instagram + TikTok findings.", ["lavalle-sisters"]],
    ["Editorial cover pick", "Every 15 min (re-runs when the grid changes)", "Reads the current grid's photos and picks the most editorial product shot as the Strategy Outline card's cover. Category alternates as grids switch: the first grid takes its majority (fashion if 12 of 21 lean fashion), the next grid takes the other, and so on. Also ranks photos for the collage on the Strategy page.", ["lavalle-sisters"]],
    ["Strategy Outline PDF", "For the month we're posting: when every one of OUR posts is marked Approved (Courtney's 12 don't count). For NEXT month: the second its grid is locked (all 21 covers in), so the deck is ready before the month starts. After either, whenever the grid, a caption, a hashtag, the theme or the cover pick changes", "Builds the month's Strategy Outline from the locked grid (the grid is the sequence: C-dotted tiles are Courtney's), the theme, and each card's title, caption and 2 TikTok hashtags. Saves the PDF to Drive → <Month> → Strategy outline, renders the pages as images on the Strategy Outline card (swipe; ⤢ for present mode) and links the PDF on the Grid card. House rule: captions carry no em dashes.", ["lavalle-sisters"]],
    ["Card concepts — point of the post", "Every 15 min, a few posts per tick (re-runs when a post's cover photo or caption changes)", "Reads each post's cover photo and auto-caption and writes a short point-of-the-post into the card title — \"Post n <date> - TF: linen set styling\" — recognizing whether the product is The Fold (TF) or Lavalle Haus (LH). Courtney's titles and anything typed by hand are never overwritten.", ["lavalle-sisters"]],
    ["Platform-sized cover files", "Every 15 min, a few posts per tick (re-runs when a tile photo or a post's IG/TT format changes)", "Rule: when a post is a reel on one platform and a feed post (carousel/static) on the other, its photo is saved to Drive → Cover photos in BOTH sizes — <n>-IG.jpg and <n>-TT.jpg (1080×1350 feed / 1080×1920 vertical). Same-shape posts keep one numbered file. Either way, when a grid photo is REPLACED the Drive file refreshes in place and the cover photo link on the card always points at the current file.", ["lavalle-sisters"]],
    ["Post formats — IG vs TT tags", "Every 15 min (re-runs when the month's Reels/Carousels folders, Blerina's or Courtney's edit folders, the grid, or a Courtney format pick change)", "Tags every card IG · … and TT · … with locked neutral colors (ivory = IG, slate = TT). Courtney's 12: her pick (reel or carousel, switchable on her card) and the SAME format on both channels. Our posts: TikTok runs mainly FTC, face to camera (a few B-roll/Carousel exceptions), each day tagged as exactly one thing, while Instagram keeps the b-roll / carousel / static read since heavy FTC underperforms there. Cadence: at most 2 statics, Instagram-only; TikTok runs a carousel on those days.", ["lavalle-sisters"]],
    ["Courtney's 12 \u2014 the ask", "The 24th of each month", "Posts a dated card asking Courtney for the following month's 12, due the 7th, with the creative deck linked. Two weeks of runway so the 12 get read before the shoot \u2014 and the deck page, not Slack, is where she delivers them.", ["lavalle-sisters"]],
    ["Cycle rotation", "When Post 10 is checked done", "Archives the finishing grid to Drive (Grid Archive), deletes completed cards, writes the next dated Post cards.", ["lavalle-sisters"]],
    ["Loft deliveries → Courtney", "Every 15 min until Oct 2026", "New files the Loft delivers for Lavalle Haus are copied into Lavalle Sisters → <working month> → Courtney to edit → From the Loft.", ["lavalle-sisters"]],
    ["Loft strategy PDF from Slack", "Every 15 min until Oct 2026 (needs Slack files permission)", "Files the Loft's monthly strategy PDF into Drive → Strategy & Reports → Strategy Outline.", ["lavalle-sisters"]],
    ["Reel / cover link-up (The Fold)", "Every 15 min", "A reel named “3” or “reel 3” dropped into a month's Reels folder links to Post 3; numbered cover photos dress their cards; board backgrounds follow designated picks.", ["the-fold"]],
    ["Links card", "Every 15 min", "The Links card in Strategy Outline always points at the month we're working in, and the working month advances itself: the moment the previous month's last scheduled post is checked off, the links (and every month-keyed automation) move to the next month's folders. The Fold's month folders always carry Cover Photos, Carousel and Reels; missing ones are created, plus the Grid Archive."],
    ["Caption approval", "When you tick “Approve caption + hashtags” on a card", "An APPROVED tag shows on the card face. When all of OUR 1–42 are approved, the Strategy Outline PDF builds itself (see above).", ["lavalle-sisters"]],
    ["Cadence card", "Every 15 min (writes only when the schedule actually changes)", "The \"Cadence \u2014 who posts, how many, which days\" card under Strategy Outline re-reads every dated card on the board and reports, per month, the post count, Courtney's share, Kiabeth's share and the weekday spread. Standing rule on the card: Tuesday and Thursday are Courtney's, Friday is Kiabeth's (she cuts, Courtney posts), and the Tuesdays and Thursdays past Courtney's six a month stay dark. Because it is read off the cards it follows every re-date on its own.", ["the-fold"]],
    ["Channel audit (auto)", "Every 15 min; refreshes every 3 days", "The Audit card under Strategy Outline re-reads @thefoldlabel's trailing 30 days (Instagram now, TikTok as soon as that account is connected) and writes short findings plus what to carry into next month. Next month's theme and captions are drawn from it.", ["the-fold"]],
    ["Hashtag bank — earned, not collected", "Daily", "Reads the last 60 days on Instagram and works out this account's own median reach. A hashtag only joins the Hashtags card when it was on a post that beat that median (or saved unusually well), and the number it earned shows beside it in the card sheet's hashtag picker. Brand names never join. Nothing is promoted off fewer than 6 measured posts, so a quiet window adds nothing rather than noise. Courtney's last 10 posts also keep a COURTNEY RECENT line up to date, read-only.", ["lavalle-sisters"]],
    ["Live chip + format tag", "Every 15 min", "A checked-off post carries the Live chip on its own, and unchecking takes it back off. A [reel] or [carousel] marker typed into a title moves to where format belongs, the tag.", ["lavalle-sisters"]],
    ["Theme, captions + Strategy Outline (per cycle)", "Every 15 min, one step per tick", "Each cycle (October = Posts 5-21, November = Posts 22-42, and so on) gets its own theme (1-2 sentences from the live site's products, the audit and current quiet-luxury direction), 1-2 sentence captions with 2 bank hashtags per post (hand-written captions are never overwritten), and its own Strategy Outline card + PDF, which rebuilds whenever the theme, a caption or the audit changes. The outline builds once the cycle's grid is complete; both cycles' outlines sit in Strategy Outline, the live month on top.", ["the-fold"]],
    ["Save arrangement", "When you hit Save in the grid editor", "The grid IS the sequence: tile 1 is Post 1 … tile 42 is Post 42 (grid 1 = Schedule 1-21, grid 2 = Schedule 22-42). Swapping two tiles swaps their cards too — caption, hashtags, approval and Courtney concept travel with the photo; a tray photo dropped in keeps the slot's caption. Dates re-flow from the slot (each of our posts advances a day, Courtney's share the day before it). The montage, the Grid card and the Strategy Outline follow."],
  ];
  // ── Team roster: remove a member everywhere (admin) ───────────────────────
  // Pulls the name off the roster AND off every card's member list, so the
  // assign dropdown (which unions roster + names already on cards) forgets
  // them too. Login revoke stays separate on the Action Items roster.
  if (op === "team_remove_member" && req.method === "POST") {
    const authTR = await getAuthEarly(req);
    if (!ownerRole(authTR)) { res.status(403).json({ error: "Owner only." }); return; }
    const nmTR = String((req.body || {}).name || "").trim().toLowerCase();
    if (!nmTR) { res.status(400).json({ error: "name required" }); return; }
    const rawTR = await kvGet("lavalle_data"); const blobTR = Array.isArray(rawTR) ? rawTR[0] : rawTR;
    if (!blobTR) { res.json({ ok: false }); return; }
    let rosterHits = 0, cardHits = 0;
    const abTR = blobTR.actionsBoard || {};
    if (Array.isArray(abTR.team)) { const b4 = abTR.team.length; abTR.team = abTR.team.filter((t) => ((t && t.name) || "").trim().toLowerCase() !== nmTR); rosterHits = b4 - abTR.team.length; }
    for (const [bkTR, bdTR] of Object.entries(blobTR.boards || {})) {
      if (bkTR.startsWith("_") || !bdTR || !bdTR.cards) continue;
      for (const cdTR of bdTR.cards) {
        const msTR = cdTR.members || [];
        const keepTR = msTR.filter((m) => String(m).trim().toLowerCase() !== nmTR);
        if (keepTR.length !== msTR.length) { cdTR.members = keepTR; cardHits++; }
      }
    }
    await kvSet("lavalle_data", blobTR);
    res.json({ ok: true, roster: rosterHits, cards: cardHits });
    return;
  }

  // ── LH Operations: Inventory column ⟷ Shopify autosync ────────────────────
  // Recurring (pinger). Matches each card in the Inventory column to its
  // Shopify product by name, sets the card photo to the product's CURRENT
  // featured image (Shopify CDN URL — image swaps show up on their own) and
  // writes the live on-hand count as the first line of the notes, keeping the
  // human notes below it. Cards with no Shopify match (Amazon-only stock,
  // discontinued pieces) are left untouched.
  if (op === "ops_inventory_sync" && req.method === "POST") {
    const okKeyOI = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authOI = okKeyOI ? null : await getAuthEarly(req);
    if (!okKeyOI && !ownerRole(authOI)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const soOI = (await kvGet("shopify_oauth")) || {};
    const stokOI = soOI.accessToken || soOI.token;
    if (!stokOI || !soOI.shop) { res.json({ ok: false, error: "shopify_not_connected" }); return; }
    const qOI = `query { products(first: 150, query: "status:active") { edges { node { title status tags onlineStoreUrl featuredImage { url(transform: { maxWidth: 1600 }) } totalInventory productType variants(first: 5) { edges { node { inventoryPolicy inventoryQuantity inventoryItem { tracked } } } } } } } }`;
    const rOI = await fetch(`https://${soOI.shop}/admin/api/2025-10/graphql.json`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": stokOI },
      body: JSON.stringify({ query: qOI }),
    });
    const dOI = await rOI.json().catch(() => ({}));
    // HER RULE (Aug 25): only SKUs LIVE ON THE WEBSITE sync to the Inventory
    // column — active-but-unpublished products don't get cards, counts, or a
    // Pre-Orders line. onlineStoreUrl is null when a product isn't published
    // to the Online Store channel.
    const prodsOI = (((dOI.data || {}).products || {}).edges || []).filter((e) => e.node.onlineStoreUrl).map((e) => ({ title: e.node.title, image: (e.node.featuredImage || {}).url || null, inv: e.node.totalInventory, tags: e.node.tags || [], ptype: e.node.productType || "", oversell: ((e.node.variants || {}).edges || []).some((v) => v.node.inventoryPolicy === "CONTINUE"), tracked: ((e.node.variants || {}).edges || []).some((v) => ((v.node.inventoryItem || {}).tracked) !== false), approxInv: ((e.node.variants || {}).edges || []).reduce((a, v) => a + (Number(v.node.inventoryQuantity) || 0), 0) }));
    if (!prodsOI.length) { res.json({ ok: false, error: "no_products" }); return; }
    const rawOI = await kvGet("lavalle_data"); const blobOI = Array.isArray(rawOI) ? rawOI[0] : rawOI;
    const bdOI = blobOI && blobOI.boards && blobOI.boards["rh-operations"];
    if (!bdOI) { res.json({ ok: false }); return; }
    const invListOI = bdOI.lists.find((l) => /^inventory$/i.test((l.name || "").trim()));
    if (!invListOI) { res.json({ ok: false, error: "no_inventory_column" }); return; }
    let cardsOI = bdOI.cards.filter((c) => c.listId === invListOI.id);
    // Confirmed pairings: these cards carry the product's Shopify name from now on.
    const ALIAS_OI = { "candle sand": "Sandwax Refill Pouch", "raised arched onyx": "Onyx Arched Refillable Candle Set", "calcatta marble square": "Italian Viola Calcatta Refillable Candle Set" };
    const normOI = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    let renamedOI = 0;
    for (const cAl of cardsOI) { const al = ALIAS_OI[normOI(cAl.name)]; if (al && cAl.name !== al) { cAl.name = al; renamedOI++; } }
    // Self-healing: every active Shopify product (gift cards aside) gets a card
    // in the Inventory column, so new launches appear here on their own.
    // Self-cleanup for the same rule: a card this sync auto-created (sync line
    // only — no human notes, tags, members, or links) whose product is no
    // longer live comes back off the board. Human-touched cards always stay.
    let removedOI = 0;
    const liveSetOI = new Set(prodsOI.map((pp) => normOI(pp.title)));
    const untouchedOI = (c) => {
      const body = String(c.desc || "").split("\n").filter((l) => l.trim() && !l.startsWith("⟳")).join("");
      return !body && !(c.labels || []).length && !(c.members || []).length && !(c.links || []).length && !(c.attachments || []).length && !(c.checklist || []).length;
    };
    for (const cRm of [...cardsOI]) {
      if (/^pre-?orders/i.test(cRm.name || "")) continue;
      const cn = normOI(cRm.name);
      if (!cn || liveSetOI.has(cn) || [...liveSetOI].some((tn) => tn.includes(cn) || cn.includes(tn))) continue;
      if (!untouchedOI(cRm)) continue;
      bdOI.cards.splice(bdOI.cards.indexOf(cRm), 1);
      cardsOI = cardsOI.filter((x) => x !== cRm);
      removedOI++;
    }
    let createdOI = 0;
    for (const pEn of prodsOI) {
      if (/gift card/i.test(pEn.title)) continue;
      const tn = normOI(pEn.title);
      if (cardsOI.some((c) => { const cn = normOI(c.name); return cn === tn || cn.includes(tn) || tn.includes(cn); })) continue;
      const cNew = { id: "c" + Math.random().toString(36).slice(2, 10), listId: invListOI.id, name: pEn.title, desc: "", due: null, labels: [], members: [], attachments: [], links: [], done: false };
      bdOI.cards.push(cNew); cardsOI.push(cNew); createdOI++;
    }
    const sigOI = createHash("sha256").update(JSON.stringify([prodsOI, cardsOI.map((c) => c.id + (c.name || ""))])).digest("hex").slice(0, 12);
    const stOI = (await kvGet("ops_inventory_state")) || {};
    if (!(req.body || {}).force && !renamedOI && !createdOI && !removedOI && stOI.sig === sigOI) { res.json({ ok: true, skipped: true }); return; }
    // Cards no longer live on Shopify lose the auto "Shopify" chip; Amazon
    // chips (human-flagged) stay untouched. {setAmazon:[names]} flags cards.
    const cleanupChip = () => {
      for (const cCh of cardsOI) {
        if (cCh._matchedOI) { delete cCh._matchedOI; continue; }
        if (/^pre-?orders/i.test(cCh.name || "") || /^—/.test((cCh.name || "").trim())) continue;
        const kept = (cCh.labels || []).filter((lb) => (((typeof lb === "string" ? lb : (lb && lb.n)) || "").toLowerCase() !== "shopify"));
        if (kept.length !== (cCh.labels || []).length) { cCh.labels = kept; syncedOI++; }
      }
      // Amazon flags persist in KV and re-assert every run (stale-save proof).
      return (async () => {
        const flagsAz = new Set(((await kvGet("ops_amazon_flags")) || []).map(normOI));
        for (const nmAz of (Array.isArray((req.body || {}).setAmazon) ? req.body.setAmazon : [])) flagsAz.add(normOI(nmAz));
        await kvSet("ops_amazon_flags", [...flagsAz]);
        for (const cAz of cardsOI) {
          if (!flagsAz.has(normOI(cAz.name))) continue;
          if (!(cAz.labels || []).some((lb) => (((typeof lb === "string" ? lb : (lb && lb.n)) || "").toLowerCase() === "amazon"))) { cAz.labels = [...(cAz.labels || []), { n: "Amazon", c: "#E9E6DF" }]; syncedOI++; }
        }
      })();
    };
    // Manual pre-order units (Amazon-only stock with a shipment coming, e.g.
    // Dark Dough Bowl 200): {setPreorder:[{name,units,note}]} persists in KV
    // and is re-asserted every run — the card face shows "Pre-order N".
    const manualPre = (await kvGet("ops_preorder_manual")) || {};
    for (const mp of (Array.isArray((req.body || {}).setPreorder) ? req.body.setPreorder : [])) {
      if (!mp || !mp.name) continue;
      if (mp.remove) delete manualPre[normOI(mp.name)];
      else manualPre[normOI(mp.name)] = { units: Number(mp.units) || 0, note: String(mp.note || "") };
    }
    await kvSet("ops_preorder_manual", manualPre);
    const applyManualPre = () => {
      for (const cMP of cardsOI) {
        const rec = manualPre[normOI(cMP.name)];
        if (!rec) {
          // entry removed → its ⟳ Pre-order line comes off the card too
          if ((cMP.desc || "").split("\n").some((l) => l.startsWith("⟳ Pre-order"))) {
            cMP.desc = String(cMP.desc || "").split("\n").filter((l) => !l.startsWith("⟳ Pre-order")).join("\n").replace(/^\n+/, "");
            syncedOI++;
          }
          continue;
        }
        const lineMP = "⟳ Pre-order · " + rec.units + " units incoming" + (rec.note ? " · " + rec.note : "");
        const restMP = String(cMP.desc || "").split("\n").filter((l) => !l.startsWith("⟳ Pre-order")).join("\n").replace(/^\n+/, "");
        const wantMP = lineMP + (restMP ? "\n" + restMP : "");
        if (cMP.desc !== wantMP) { cMP.desc = wantMP; syncedOI++; }
        const hasPre = (cMP.labels || []).some((lb) => (((typeof lb === "string" ? lb : (lb && lb.n)) || "").toLowerCase()) === "pre-order");
        if (!hasPre) { cMP.labels = [{ n: "Pre-Order", c: "#D9CFC1" }, ...(cMP.labels || [])]; syncedOI++; }
      }
    };
    // Amazon restock sync (daily) → which listing(s) belong to which card.
    const amzItemsOI = Object.values(((blobOI.amazonRestock || {}).items) || {});
    const AMZ_MAP_OI = [
      [/candle sand|sand ?wax refill/i, "sandwax refill pouch"],
      [/small apple|mini.*apple/i, "mini spiced apple botanical candle"],
      [/large apple/i, "large spiced apple botanical candle"],
      [/bath salt/i, "bath salts"],
      [/dough bowl/i, "dark dough bowl"],
    ];
    const amzFor = (cardName) => {
      const cn = normOI(cardName);
      return amzItemsOI.filter((it) => { const m = AMZ_MAP_OI.find(([rx]) => rx.test(it.name || "")); return m && m[1] === cn; });
    };
    // Pre-order detection shared by the status tags and the Pre-Orders card.
    const isPreOI = (pp) => /pre.?order/i.test((pp.tags || []).join(" ")) || (pp.inv != null && pp.inv < 0) || (pp.oversell && (pp.inv == null || pp.inv < 1));
    let syncedOI = 0;
    for (const cOI of cardsOI) {
      if (/^pre-?orders/i.test(cOI.name || "")) continue;
      const cn = normOI(cOI.name);
      if (!cn) continue;
      const hit = prodsOI.find((pp) => normOI(pp.title) === cn) || prodsOI.find((pp) => normOI(pp.title).includes(cn) || cn.includes(normOI(pp.title)));
      if (!hit) continue;
      if (hit.image) cOI.cover = hit.image;
      // HER RULE: every synced SKU carries an auto status tag — "Pre-Order" when
      // the product is on pre-order, "Live" otherwise — and it flips on its own.
      // Status: Pre-Order beats Sold Out beats Live. Sold Out = zero on hand
      // with overselling off and no pre-order tag (her rule, Aug 25).
      const statusOI = isPreOI(hit) ? { n: "Pre-Order", c: "#D9CFC1" } : (hit.tracked && hit.inv != null && hit.inv <= 0) ? { n: "Sold Out", c: "#F3E6E3" } : { n: "Live", c: "#DCE3DC" };
      // Channel tags: "Shopify" is automatic (product is live on the site);
      // "Amazon" is a human flag the sync keeps but never adds or removes.
      const otherLb = (cOI.labels || []).filter((lb) => { const nmLb = ((typeof lb === "string" ? lb : (lb && lb.n)) || "").toLowerCase(); return nmLb !== "live" && nmLb !== "pre-order" && nmLb !== "preorder" && nmLb !== "sold out" && nmLb !== "shopify"; });
      cOI.labels = [statusOI, { n: "Shopify", c: "#C6CCCF" }, ...otherLb];
      cOI._matchedOI = true;
      const lineOI = "⟳ Shopify · " + (!hit.tracked ? (hit.approxInv > 0 ? "≈" + hit.approxInv + " (not tracked by Shopify)" : "not tracked by Shopify") : (hit.inv == null ? "—" : hit.inv) + " on hand") + " · synced " + new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" });
      // Amazon channel: matched against the daily Amazon restock sync — auto
      // "Amazon" chip + a second ⟳ line with FBA availability.
      const amzOI = amzFor(cOI.name);
      let amzLineOI = "";
      if (amzOI.length) {
        const avA = amzOI.reduce((a, x) => a + (Number(x.available) || 0), 0);
        const inA = amzOI.reduce((a, x) => a + (Number(x.inbound) || 0), 0);
        amzLineOI = "\n⟳ Amazon · " + avA + " available" + (inA ? " · " + inA + " inbound" : "") + (amzOI.some((x) => x.alert === "out_of_stock") ? " · OUT OF STOCK" : "");
        if (!(cOI.labels || []).some((lb) => (((typeof lb === "string" ? lb : (lb && lb.n)) || "").toLowerCase() === "amazon"))) cOI.labels = [...cOI.labels, { n: "Amazon", c: "#E9E6DF" }];
      }
      const restOI = String(cOI.desc || "").split("\n").filter((l) => !l.startsWith("⟳ Shopify") && !l.startsWith("⟳ Amazon") && !l.startsWith("⟳ Pre-order")).join("\n").replace(/^\n+/, "");
      cOI.desc = lineOI + amzLineOI + (restOI ? "\n\n" + restOI.replace(/^\n+/, "") : "");
      syncedOI++;
    }
    // Pre-Orders card: one auto-maintained card listing everything currently on
    // pre-order — tagged pre-order in Shopify, selling with no stock (oversell
    // on), or oversold (negative on-hand = units already pre-sold). The card's
    // "Notes:" section is human-owned and survives every sync.
    const preOI = prodsOI.filter(isPreOI);
    let preCard = bdOI.cards.find((c) => c.listId === invListOI.id && /^pre-?orders/i.test(c.name || ""));
    if (!preCard) {
      preCard = { id: "c" + Math.random().toString(36).slice(2, 10), listId: invListOI.id, name: "Pre-Orders — autosync", desc: "", due: null, labels: [{ n: "Ordered", c: "#D9CFC1" }], members: [], attachments: [], links: [], done: false };
      const firstInv = bdOI.cards.findIndex((c) => c.listId === invListOI.id);
      if (firstInv >= 0) bdOI.cards.splice(firstInv, 0, preCard); else bdOI.cards.push(preCard);
    }
    const noteIx = String(preCard.desc || "").indexOf("Notes:");
    const humanOI = noteIx >= 0 ? String(preCard.desc).slice(noteIx) : "Notes:\n- Onyx Arched Refillable Candle Set: 20 units coming.";
    const preLines = preOI.length
      ? preOI.map((pp) => "• " + pp.title + (pp.inv != null && pp.inv < 0 ? " — " + (-pp.inv) + " pre-sold beyond stock" : " — on hand " + (pp.inv == null ? "—" : pp.inv))).join("\n")
      : "• nothing on pre-order right now";
    const preDesc = "⟳ Shopify pre-orders · synced " + new Date().toLocaleDateString("en-US", { month: "short", day: "numeric" }) + "\n" + preLines + "\n\n" + humanOI;
    if (preCard.desc !== preDesc) { preCard.desc = preDesc; syncedOI++; }
    applyManualPre();
    await cleanupChip();
    // {setBg:"url"} persists to KV and is RE-ASSERTED every run — a stale
    // browser tab saving old state can no longer bring the Refillery Haus
    // background back (rebrand: no old-name imagery).
    if ((req.body || {}).setBg) await kvSet("ops_board_bg", String(req.body.setBg).slice(0, 500));
    const wantBgOI = await kvGet("ops_board_bg");
    if (wantBgOI && bdOI.bg !== wantBgOI) { bdOI.bg = wantBgOI; syncedOI++; }
    // HER RULE: the Inventory column reads clearly divided — BODY CARE first,
    // then HOME — with divider cards, regrouped automatically every sync.
    // Category scheme (her order, Aug 26): Body Care → Bundles → Diffusers →
    // Stone Vessels & Candle Sand → Botanical Candles (phase-outs at the bottom).
    const CAT_ORDER_OI = [["— BODY CARE —", "body"], ["— BUNDLES —", "bundle"], ["— DIFFUSERS —", "diffuser"], ["— CANDLE SAND VESSELS —", "stone"], ["— BOTANICAL CANDLES —", "botanical"]];
    const kindOf = (cK) => {
      const cn = normOI(cK.name);
      const hitK = prodsOI.find((pp) => normOI(pp.title) === cn) || prodsOI.find((pp) => normOI(pp.title).includes(cn) || cn.includes(normOI(pp.title)));
      const basis = ((hitK && (hitK.ptype + " " + hitK.title)) || cK.name || "");
      if (/pair\b|bundle|duo\b/i.test(basis)) return "bundle";
      if (/diffuser/i.test(basis)) return "diffuser";
      if (/botanical|spiced apple/i.test(basis)) return "botanical";
      if (/scrub|lotion|body|oil|soap|salt|cr[eè]me|cream|butter|wash|serum|skin/i.test(basis)) return "body";
      return "stone"; // vessels, candle sand, sandwax, dough bowl
    };
    const ensureDivOI = (nmD) => {
      let dv = bdOI.cards.find((c) => c.listId === invListOI.id && (c.name || "").trim().toLowerCase() === nmD.toLowerCase());
      if (!dv) { dv = { id: "c" + Math.random().toString(36).slice(2, 10), listId: invListOI.id, name: nmD, desc: "", labels: [], members: [], attachments: [], links: [], done: false }; bdOI.cards.push(dv); }
      return dv;
    };
    // retire dividers that aren't part of the current scheme (e.g. — HOME —)
    const validDivsOI = new Set(CAT_ORDER_OI.map(([nm]) => nm.toLowerCase()));
    bdOI.cards = bdOI.cards.filter((c) => !(c.listId === invListOI.id && /^—/.test((c.name || "").trim()) && !validDivsOI.has((c.name || "").trim().toLowerCase())));
    cardsOI = cardsOI.filter((c) => bdOI.cards.includes(c));
    const divsOI = CAT_ORDER_OI.map(([nm]) => ensureDivOI(nm));
    const invCardsAll = bdOI.cards.filter((c) => c.listId === invListOI.id);
    const headOI = invCardsAll.filter((c) => /^automations\b/i.test(c.name || "") || /^pre-?orders/i.test(c.name || "") || /^⚠/.test((c.name || "").trim()));
    const restInv = invCardsAll.filter((c) => !headOI.includes(c) && !/^—/.test((c.name || "").trim()));
    const desiredOI = [...headOI];
    CAT_ORDER_OI.forEach(([nm, kind], ixD) => { desiredOI.push(divsOI[ixD]); desiredOI.push(...restInv.filter((c) => kindOf(c) === kind)); });
    const curOrder = invCardsAll.map((c) => c.id).join(",");
    if (desiredOI.map((c) => c.id).join(",") !== curOrder) {
      const othersOI = bdOI.cards.filter((c) => c.listId !== invListOI.id);
      const firstIx = bdOI.cards.findIndex((c) => c.listId === invListOI.id);
      bdOI.cards = [...othersOI.slice(0, firstIx), ...desiredOI, ...othersOI.slice(firstIx)];
      syncedOI++;
    }
    if (syncedOI || renamedOI || createdOI || removedOI) await kvSet("lavalle_data", blobOI);
    await kvSet("ops_inventory_state", { sig: sigOI, at: Date.now() });
    res.json({ ok: true, synced: syncedOI, renamed: renamedOI, created: createdOI, removed: removedOI, products: prodsOI.length });
    return;
  }

  // ── LH Operations: Automations card (visible to admins only — the client
  // hides any card named "Automations…" from non-owner logins) ───────────────
  if (op === "ops_automations_card" && req.method === "POST") {
    const okKeyOA = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authOA = okKeyOA ? null : await getAuthEarly(req);
    if (!okKeyOA && !ownerRole(authOA)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const OPS_AUTOMATIONS = [
      ["Product stats — hover intelligence", "Every 15 min (refreshes when 6h old)", "Builds each SKU's 30-day picture from Shopify analytics + the Amazon sync — weekly velocity and trend, net sales, page visits, true page conversion vs store average, weeks of cover, FBA stock — and names the single lever to pull next week. Shown when an admin hovers a product card in Inventory; never visible to team members."],
      ["Pre-order guard", "Every 15 min", "Watches the pre-order setup (model: the preorder TAG pins the button, the allocation is available > 0 + DENY on the capped three, Onyx Arched stays CONTINUE while allocation-less). Alarms if a tag disappears, a capped product loses DENY, its allocation hits zero (off sale under DENY), the storefront stops being purchasable, or any available/tags value moves between checks (spelled out old → new). Findings appear as an ⚠ card at the top of Inventory and clear when healthy. Never writes to Shopify."],
      ["To be filmed ⟷ PR pairing", "Every 15 min", "Every card in To be filmed (4 per Q) automatically gets a matching card in the PR column (name-matched, created once, never deleted), so PR always mirrors what's being filmed."],
      ["Inventory — Shopify autosync", "Every 15 min (re-runs when Shopify stock, product photos, or the Inventory column change)", "Keeps the Inventory column mirroring the products LIVE on the website: every live product gets a card automatically (unpublished SKUs and gift cards excluded), each card wears the product's current Shopify photo, the live on-hand count is written as the first line of the notes (your own notes stay underneath), each SKU carries an auto status tag (Live, Sold Out when on-hand hits zero, or Pre-Order) plus channel tags — Shopify automatic; Amazon automatic when the product matches the daily Amazon restock sync (a second ⟳ line shows FBA availability + inbound), or flagged by you — and the column stays grouped in her order — Body Care, Bundles, Diffusers, Candle Sand Vessels, Botanical Candles (phase-outs at the bottom) — with divider cards. A Pre-Orders card lists everything currently on pre-order (tagged pre-order, selling with no stock, or oversold) with its own human Notes section. Cards without a Shopify match (e.g. Amazon-only stock) are left alone."],
    ];
    const rawOA = await kvGet("lavalle_data"); const blobOA = Array.isArray(rawOA) ? rawOA[0] : rawOA;
    const bdOA = blobOA && blobOA.boards && blobOA.boards["rh-operations"];
    if (!bdOA) { res.json({ ok: false }); return; }
    const listOA = bdOA.lists[0];
    let cardOA = bdOA.cards.find((c) => /^automations\b/i.test(c.name || ""));
    if (!cardOA) { cardOA = { id: "c" + Math.random().toString(36).slice(2, 10), listId: listOA.id, name: "Automations — what runs on its own", labels: [], members: [], attachments: [], links: [], done: false }; bdOA.cards.unshift(cardOA); }
    cardOA.name = "Automations — what runs on its own";
    cardOA.desc = "Plain-English map of everything automated on this board. Each line: WHAT · WHEN it triggers · what it does.\n\n" + OPS_AUTOMATIONS.map(([w, t, d]) => "• " + w + "\n  Trigger: " + t + "\n  " + d).join("\n\n") + "\n\n(Updated automatically whenever an automation is added or changed.)";
    await kvSet("lavalle_data", blobOA);
    res.json({ ok: true, automations: OPS_AUTOMATIONS.length });
    return;
  }

  // ── LH Operations: "To be filmed" ⟷ PR pairing ────────────────────────────
  // Recurring (pinger). Every card in "To be filmed (4 per Q)" gets a matching
  // card in the PR column (name-matched, created once, never deleted) so PR
  // always mirrors what's being filmed. Optional {add:"Name"} drops a new card
  // into To be filmed first — it pairs into PR on the same run.
  // ── Generic card patch (owner) — small targeted edits without a full-state
  // save: {board, cardId, patch:{name,desc,labels,members,cover,due,links}}.
  if (op === "card_patch" && req.method === "POST") {
    const authCP = await getAuthEarly(req);
    if (!ownerRole(authCP)) { res.status(403).json({ error: "Owner only." }); return; }
    const bCP = req.body || {};
    const rawCP = await kvGet("lavalle_data"); const blobCP = Array.isArray(rawCP) ? rawCP[0] : rawCP;
    const bdCP = blobCP && blobCP.boards && blobCP.boards[String(bCP.board || "")];
    if (bCP.create && bdCP) {
      const listCP = (bdCP.lists || []).find((l) => (bCP.create.listName ? new RegExp(bCP.create.listName, "i").test(l.name || "") : l.id === bCP.create.listId));
      if (!listCP) { res.status(404).json({ error: "No such list." }); return; }
      const cNew = { id: "c" + Math.random().toString(36).slice(2, 10), listId: listCP.id, name: String(bCP.create.name || "New card").slice(0, 140), desc: String(bCP.create.desc || ""), due: null, labels: Array.isArray(bCP.create.labels) ? bCP.create.labels : [], members: Array.isArray(bCP.create.members) ? bCP.create.members : [], attachments: [], links: [], done: false, launchMonth: bCP.create.launchMonth || null, due: bCP.create.due || null };
      bdCP.cards.push(cNew);
      await kvSet("lavalle_data", blobCP);
      res.json({ ok: true, created: { id: cNew.id, name: cNew.name, list: listCP.name } });
      return;
    }
    const cCP = bdCP && (bdCP.cards || []).find((c) => c.id === bCP.cardId);
    if (!cCP) { res.status(404).json({ error: "No such card." }); return; }
    const FIELDS_CP = ["name", "desc", "labels", "members", "cover", "due", "links", "listId", "tags", "approved", "attachments"];
    for (const k of FIELDS_CP) if (bCP.patch && Object.prototype.hasOwnProperty.call(bCP.patch, k)) cCP[k] = bCP.patch[k];
    await kvSet("lavalle_data", blobCP);
    res.json({ ok: true, card: { id: cCP.id, name: cCP.name } });
    return;
  }

  // ── Generic list patch (owner): rename a column / remove an EMPTY column ──
  if (op === "list_patch" && req.method === "POST") {
    const authLP = await getAuthEarly(req);
    if (!ownerRole(authLP)) { res.status(403).json({ error: "Owner only." }); return; }
    const bLP = req.body || {};
    const rawLP = await kvGet("lavalle_data"); const blobLP = Array.isArray(rawLP) ? rawLP[0] : rawLP;
    const bdLP = blobLP && blobLP.boards && blobLP.boards[String(bLP.board || "")];
    const lLP = bdLP && (bdLP.lists || []).find((l) => l.id === bLP.listId);
    if (!lLP) { res.status(404).json({ error: "No such list." }); return; }
    if (bLP.remove) {
      // tombstoned cards (_deleted) are already gone from the board's face, so
      // they must not keep an empty column alive (her ask Nov 24 2026).
      if ((bdLP.cards || []).some((c) => c.listId === lLP.id && !c._deleted)) { res.status(400).json({ error: "List not empty." }); return; }
      bdLP.lists = bdLP.lists.filter((l) => l.id !== lLP.id);
    } else if (bLP.patch) {
      if (bLP.patch.name) lLP.name = String(bLP.patch.name).slice(0, 80);
      if (Object.prototype.hasOwnProperty.call(bLP.patch, "month")) lLP.month = bLP.patch.month ? String(bLP.patch.month).slice(0, 12) : null;
    }
    await kvSet("lavalle_data", blobLP);
    res.json({ ok: true });
    return;
  }

  // ── Bulk card patch (owner): {board, patches:[{cardId, patch:{cover,...}}]} in one write.
  // Set fields on EXISTING columns — the month tag that drives the Sheets-style
  // sub-tab strip, or a rename. board_lists_import only ever creates columns, and
  // the client save path would need the whole board (a stale tab then reverts
  // server-side work), so month-tagging had no safe route until this.
  if (op === "board_list_patch" && req.method === "POST") {
    const authLP = await getAuthEarly(req);
    if (!ownerRole(authLP)) { res.status(403).json({ error: "Owner only." }); return; }
    const bLP = req.body || {};
    const rawLP = await kvGet("lavalle_data"); const blobLP = Array.isArray(rawLP) ? rawLP[0] : rawLP;
    const bdLP = blobLP && blobLP.boards && blobLP.boards[String(bLP.board || "")];
    if (!bdLP) { res.status(404).json({ error: "No such board." }); return; }
    const MONTHS_LP = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    let nLP = 0; const outLP = [];
    for (const P of (Array.isArray(bLP.patches) ? bLP.patches : [])) {
      const l = (bdLP.lists || []).find((x) => x.id === P.listId || (P.name && (x.name || "").trim() === String(P.name).trim()));
      if (!l || !P.patch) continue;
      if (Object.prototype.hasOwnProperty.call(P.patch, "month")) {
        const m = P.patch.month;
        // A tab label is a month, optionally followed by a part ("Nov PT II" —
        // her ask Nov 20 2026: one calendar month, two cycles, two tabs). The
        // client reads the real month back off the front of the label.
        const ABBR_LP = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sept", "sep", "oct", "nov", "dec"];
        // A label is usually a month, optionally with a part ("Nov PT II"). On a
        // board that is not organised by month it can be any short name, so the
        // sub-tab strip works there too (her ask Nov 20 2026: give the Virtual
        // Wardrobe its own tab on the TikTok Shop board).
        const okLabel = (v) => { const t = String(v).trim(); return t.length > 0 && t.length <= 18; };
        if (m === null || m === "") delete l.month;                       // "" clears the tag
        else if (okLabel(m)) l.month = String(m).trim();
        else { res.status(400).json({ error: "month must start with a month name (e.g. \"November\" or \"Nov PT II\") or be empty" }); return; }
      }
      if (typeof P.patch.rename === "string" && P.patch.rename.trim()) l.name = P.patch.rename.trim().slice(0, 80);
      outLP.push({ id: l.id, name: l.name, month: l.month || "" }); nLP++;
    }
    bdLP._rev = (bdLP._rev || 0) + 1; bdLP._stamp = Date.now();
    await kvSet("lavalle_data", blobLP);
    res.json({ ok: true, patched: nLP, lists: outLP });
    return;
  }

  // ── Per-sub-tab board background (owner): {board, label, url|null}.
  // The board has ONE `bg`; a tab needs its own so two cycles in the same
  // month don't read as one workspace (her ask Nov 20 2026).
  if (op === "board_bg_tab" && req.method === "POST") {
    const authBG = await getAuthEarly(req);
    if (!ownerRole(authBG)) { res.status(403).json({ error: "Owner only." }); return; }
    const bBG = req.body || {};
    const rawBG = await kvGet("lavalle_data"); const blobBG = Array.isArray(rawBG) ? rawBG[0] : rawBG;
    const bdBG = blobBG && blobBG.boards && blobBG.boards[String(bBG.board || "")];
    if (!bdBG) { res.status(404).json({ error: "No such board." }); return; }
    const lblBG = String(bBG.label || "").trim().slice(0, 12);
    if (!lblBG) { res.status(400).json({ error: "label required" }); return; }
    bdBG.bgTabs = bdBG.bgTabs || {};
    if (bBG.url === null || bBG.url === "") delete bdBG.bgTabs[lblBG];
    else bdBG.bgTabs[lblBG] = String(bBG.url).slice(0, 400);
    bdBG._rev = (bdBG._rev || 0) + 1; bdBG._stamp = Date.now();
    await kvSet("lavalle_data", blobBG);
    res.json({ ok: true, bgTabs: bdBG.bgTabs });
    return;
  }

  // ── Virtual Wardrobe (Kiaredza's app, embedded Nov 20 2026). It used to run
  // from a python server on her Mac; these two ops replace it so the app lives
  // in the OS app instead. The Fold's catalogue cannot be read from the browser
  // (no CORS), so it is proxied here.
  if (op === "wardrobe_fold" && req.method === "GET") {
    const authWF = await getAuthEarly(req);
    if (!authWF) { res.status(401).json({ error: "Locked." }); return; }
    const cached = await kvGet("wardrobe_fold_cache");
    if (cached && Date.now() - (cached.at || 0) < 15 * 60 * 1000 && !req.query.force) { res.json({ products: cached.products, cached: true }); return; }
    const out = [];
    try {
      for (let page = 1; page <= 5; page++) {
        const r = await fetch("https://www.thefoldlabel.com/products.json?limit=250&page=" + page, { headers: { "User-Agent": "Mozilla/5.0" } });
        if (!r.ok) break;
        const ps = (await r.json()).products || [];
        for (const p of ps) {
          const vs = p.variants && p.variants.length ? p.variants : [{}];
          out.push({ id: String(p.id), handle: p.handle, title: p.title, type: p.product_type || "",
            price: vs[0].price || "", was: vs[0].compare_at_price || "",
            available: vs.some((v) => v.available),
            sizes: vs.map((v) => v.title).filter((t) => t && t !== "Default Title"),
            images: (p.images || []).map((i) => i.src).filter(Boolean).slice(0, 4), updated: p.updated_at });
        }
        if (ps.length < 250) break;
      }
    } catch (e) { res.status(502).json({ error: String(e && e.message).slice(0, 200) }); return; }
    await kvSet("wardrobe_fold_cache", { at: Date.now(), products: out });
    res.json({ products: out });
    return;
  }
  // Shoot view (her ask Nov 20 2026): in Together, the two sisters' looks sit
  // side by side per stop of the day, with the location and time from the
  // itinerary on the LS Photoshoots board. The stops are already named the same
  // on both sisters' run-of-day columns ("2 · 1:50 · CAMINO REAL"), so the
  // number keys the pairing.
  if (op === "wardrobe_itinerary" && req.method === "GET") {
    const authWI = await getAuthEarly(req);
    if (!authWI) { res.status(401).json({ error: "Locked." }); return; }
    const rawWI = await kvGet("lavalle_data"); const blobWI = Array.isArray(rawWI) ? rawWI[0] : rawWI;
    const bdWI = blobWI && blobWI.boards && blobWI.boards["archives-lavalle-sisters"];
    if (!bdWI) { res.json({ stops: [] }); return; }
    const colOf = (l) => (/kiabeth/i.test(l.name || "") ? "k1" : /kiaredza/i.test(l.name || "") ? "k2" : null);
    const runLists = (bdWI.lists || []).filter((l) => /run of day/i.test(l.name || ""));
    const stops = new Map();
    for (const l of runLists) {
      const who = colOf(l); if (!who) continue;
      for (const c of (bdWI.cards || [])) {
        if (c.listId !== l.id || c._deleted) continue;
        const m = /^\s*(\d+)\s*[·•]\s*([^·•]*?)\s*[·•]\s*(.+)$/.exec(c.name || "");
        if (!m) continue;                       // a card that is not a numbered stop
        const n = Number(m[1]);
        const timeTxt = /\d/.test(m[2]) ? m[2].trim() : "";
        const place = (timeTxt ? m[3] : (m[2] + " " + m[3])).trim();
        const st = stops.get(n) || { n, time: timeTxt, place };
        if (!st.time && timeTxt) st.time = timeTxt;
        st[who] = { cover: c.cover || null, note: String(c.desc || "").slice(0, 600), card: c.id };
        stops.set(n, st);
      }
    }
    // The location stills live in the covers-to-capture column. Those cards are
    // named by shot, not by place ("1:50 · C11 · BOOTS ON WARM STONE"), so the
    // TIME is what ties them to a stop: every shot card that falls between this
    // stop's time and the next one's was shot at this location.
    const locList = (bdWI.lists || []).find((l) => /covers to capture/i.test(l.name || ""));
    const mins = (t) => { const m = /(\d{1,2}):(\d{2})/.exec(String(t || "")); if (!m) return null; let h = Number(m[1]); if (h < 8) h += 12; return h * 60 + Number(m[2]); };
    const shots = locList ? (bdWI.cards || []).filter((c) => c.listId === locList.id && !c._deleted && c.cover && mins(c.name) !== null)
      .map((c) => ({ name: c.name, cover: c.cover, t: mins(c.name) })).sort((a, b) => a.t - b.t) : [];
    const out = [...stops.values()].sort((a, b) => a.n - b.n);
    let cursor = 0;                          // the shots run in the same order as the stops
    for (let k = 0; k < out.length; k++) {
      let t1 = null;                         // the next stop that states a time closes this window
      for (let j = k + 1; j < out.length && t1 === null; j++) t1 = mins(out[j].time);
      const win = []; while (cursor < shots.length && (t1 === null || shots[cursor].t < t1)) win.push(shots[cursor++]);
      out[k].location = win.length ? win[0].cover : null;
      out[k].shots = win.map((sh) => ({ name: sh.name, cover: sh.cover }));
    }
        res.json({ board: "archives-lavalle-sisters", stops: out });
    return;
  }

  // ── Wardrobe: the shared piece store and handoffs between the two sisters
  // (her ask Nov 20 2026). Until now every piece lived in one browser's
  // IndexedDB, so neither sister could see the other's, let alone pass one
  // over. Pieces live here instead, keyed by owner. Images are kept as URLs,
  // never bytes — the app must not fill up (KV caps at 256MB).
  if (op === "wardrobe_pieces" && req.method === "GET") {
    const authWP = await getAuthEarly(req);
    if (!authWP) { res.status(401).json({ error: "Locked." }); return; }
    const stWP = (await kvGet("wardrobe_store")) || { items: [], transfers: [] };
    res.json({ items: stWP.items || [], transfers: (stWP.transfers || []).filter((t) => t.state === "pending").concat((stWP.transfers || []).filter((t) => t.state !== "pending").slice(-30)) });
    return;
  }

  // A sister's own sync: rows read off her TikTok orders (or cart) in her own
  // signed-in browser, filed to her. `key` is what makes a re-sync idempotent.
  if (op === "wardrobe_pieces_put" && req.method === "POST") {
    const authPP = await getAuthEarly(req);
    if (!authPP) { res.status(401).json({ error: "Locked." }); return; }
    const bPP = req.body || {};
    const who = String(bPP.person || "").toLowerCase();
    if (who !== "kiabeth" && who !== "kiaredza") { res.status(400).json({ error: "person must be kiabeth or kiaredza" }); return; }
    const rowsPP = Array.isArray(bPP.rows) ? bPP.rows.slice(0, 400) : null;
    if (!rowsPP) { res.status(400).json({ error: "rows[] required" }); return; }
    const stPP = (await kvGet("wardrobe_store")) || { items: [], transfers: [] };
    stPP.items = stPP.items || [];
    const byKey = new Map(stPP.items.map((i) => [i.key, i]));
    const clean = (v, n) => String(v == null ? "" : v).slice(0, n);
    let added = 0, updated = 0;
    for (const r of rowsPP) {
      const key = clean(r.key || r.productId || r.link, 200); if (!key) continue;
      const row = { name: clean(r.name, 200), price: clean(r.price, 24), link: clean(r.link, 500),
        image: clean(r.image, 800), category: clean(r.category, 32) || "tops",
        status: r.status === "cart" ? "cart" : r.status === "coming" ? "coming" : "owned",
        source: clean(bPP.source, 24) || "tiktok", qty: Number(r.qty) || 1, orderedAt: clean(r.orderedAt, 40) };
      const have = byKey.get(key);
      if (have) {                            // a re-sync never moves a piece someone has taken over
        const before = JSON.stringify(have);
        Object.assign(have, row, { owner: have.owner, key, syncedAt: Date.now() });
        if (JSON.stringify(have) !== before) updated++;
      } else {
        const it = { id: "w" + Math.random().toString(36).slice(2, 10), key, owner: who, ...row, addedBy: who, at: Date.now(), syncedAt: Date.now() };
        stPP.items.push(it); byKey.set(key, it); added++;
      }
    }
    stPP.items = stPP.items.slice(-1500);
    await kvSet("wardrobe_store", stPP);
    res.json({ ok: true, added, updated, total: stPP.items.length });
    return;
  }

  // Remove synced pieces (a bad read, or something she has given away).
  if (op === "wardrobe_pieces_del" && req.method === "POST") {
    const authPD = await getAuthEarly(req);
    if (!authPD) { res.status(401).json({ error: "Locked." }); return; }
    const ids = new Set((Array.isArray((req.body || {}).ids) ? req.body.ids : []).map(String));
    if (!ids.size) { res.status(400).json({ error: "ids[] required" }); return; }
    const stPD = (await kvGet("wardrobe_store")) || { items: [], transfers: [] };
    const before = (stPD.items || []).length;
    stPD.items = (stPD.items || []).filter((i) => !ids.has(i.id));
    stPD.transfers = (stPD.transfers || []).filter((t) => !ids.has(t.itemId));
    await kvSet("wardrobe_store", stPD);
    res.json({ ok: true, removed: before - stPD.items.length });
    return;
  }

  // Hand a piece to the other sister. She is not given it — she is asked: a
  // card lands in the Virtual Wardrobe column of the TikTok Shop board, and
  // the piece only changes hands when she accepts.
  if ((op === "wardrobe_handoff" || op === "wardrobe_handoff_act") && req.method === "POST") {
    const authHO = await getAuthEarly(req);
    if (!authHO) { res.status(401).json({ error: "Locked." }); return; }
    const bHO = req.body || {};
    const stHO = (await kvGet("wardrobe_store")) || { items: [], transfers: [] };
    stHO.items = stHO.items || []; stHO.transfers = stHO.transfers || [];
    const rawHO = await kvGet("lavalle_data"); const blobHO = Array.isArray(rawHO) ? rawHO[0] : rawHO;
    const bdHO = blobHO && blobHO.boards && blobHO.boards["tiktok-shop"];
    const listHO = bdHO && (bdHO.lists || []).find((l) => /virtual wardrobe/i.test(l.name || ""));
    const nameOf = (w) => (w === "kiabeth" ? "Kiabeth" : "Kiaredza");

    if (op === "wardrobe_handoff") {
      const it = stHO.items.find((x) => x.id === String(bHO.itemId || ""));
      if (!it) { res.status(404).json({ error: "No such piece." }); return; }
      const to = String(bHO.to || "").toLowerCase();
      if (to !== "kiabeth" && to !== "kiaredza" || to === it.owner) { res.status(400).json({ error: "Send it to the other sister." }); return; }
      const from = it.owner;
      if (stHO.transfers.some((t) => t.itemId === it.id && t.state === "pending")) { res.status(409).json({ error: "Already waiting on her." }); return; }
      const tr = { id: "t" + Math.random().toString(36).slice(2, 10), itemId: it.id, from, to, at: Date.now(), state: "pending", note: String(bHO.note || "").slice(0, 300) };
      if (bdHO && listHO) {
        tr.cardId = "c" + Math.random().toString(36).slice(2, 10);
        bdHO.cards = bdHO.cards || [];
        bdHO.cards.unshift({ id: tr.cardId, listId: listHO.id,
          name: `${nameOf(from)} → ${nameOf(to)} · ${it.name || "a piece"}`,
          desc: `${nameOf(from)} thinks this one is yours.\n\n${it.name || ""}${it.price ? "\n" + it.price : ""}${it.link ? "\n" + it.link : ""}${tr.note ? "\n\n" + tr.note : ""}\n\nOpen the wardrobe on this tab and take it or pass it back — it stays in ${nameOf(from)}'s closet until you take it.`,
          cover: it.image || null, labels: [{ n: "Handoff", c: "#8F8676" }], members: [], attachments: [], links: [], done: false, _touched: Date.now() });
        bdHO._rev = (bdHO._rev || 0) + 1; bdHO._stamp = Date.now();
        await kvSet("lavalle_data", blobHO);
      }
      stHO.transfers.push(tr); stHO.transfers = stHO.transfers.slice(-200);
      await kvSet("wardrobe_store", stHO);
      res.json({ ok: true, transfer: tr, carded: !!tr.cardId });
      return;
    }

    const tr = stHO.transfers.find((t) => t.id === String(bHO.id || "") && t.state === "pending");
    if (!tr) { res.status(404).json({ error: "Nothing waiting." }); return; }
    const act = bHO.action === "accept" ? "accepted" : "declined";
    tr.state = act; tr.actedAt = Date.now();
    const it = stHO.items.find((x) => x.id === tr.itemId);
    if (it && act === "accepted") it.owner = tr.to;
    if (bdHO && tr.cardId) {
      const card = (bdHO.cards || []).find((c) => c.id === tr.cardId);
      if (card) {
        card.name = `${act === "accepted" ? "✓" : "↩"} ${nameOf(tr.to)} ${act === "accepted" ? "took" : "passed back"} · ${(it && it.name) || "a piece"}`;
        card.done = true; card._touched = Date.now();
        bdHO._rev = (bdHO._rev || 0) + 1; bdHO._stamp = Date.now();
        await kvSet("lavalle_data", blobHO);
      }
    }
    await kvSet("wardrobe_store", stHO);
    res.json({ ok: true, state: act, item: it || null });
    return;
  }

  // The cart sync wrote image files and a manifest to disk on her Mac. A
  // deployed app has no writable disk, so the rows live in KV and the app
  // reads them back as its cart manifest.
  if (op === "wardrobe_cart" && req.method === "POST") {
    const authWC = await getAuthEarly(req);
    if (!authWC) { res.status(401).json({ error: "Locked." }); return; }
    const rowsWC = Array.isArray((req.body || {}).rows) ? req.body.rows.slice(0, 500) : null;
    if (!rowsWC) { res.status(400).json({ error: "rows[] required" }); return; }
    const prevWC = (await kvGet("wardrobe_cart")) || { rows: [] };
    const byId = new Map((prevWC.rows || []).map((r) => [String(r.id || r.url || ""), r]));
    let added = 0;
    for (const r of rowsWC) { const k = String(r.id || r.url || ""); if (!k) continue; if (!byId.has(k)) added++; byId.set(k, r); }
    const rows = [...byId.values()].slice(-500);
    await kvSet("wardrobe_cart", { at: Date.now(), rows });
    res.json({ added, skipped: rowsWC.length - added, total: rows.length });
    return;
  }

  // ── Wardrobe: the LIVE shared manifest (her ask Nov 21 2026 — "if you want
  // the two of you genuinely seeing the same wardrobe"). The store above shares
  // thin synced rows: pieces each sister can SEE in the other's closet but not
  // wear, and it never carried outfits at all. An outfit points at its pieces
  // by local IndexedDB id, and those ids are generated per browser, so even a
  // restored backup opened empty on the other side.
  //
  // Here every record is keyed by something stable across browsers — importKey
  // for a TikTok or Fold piece, "l<id>" for one added by hand — and an outfit
  // stores its layers by that key too, so the other closet rebuilds it against
  // its own ids. Last write wins per record; a delete leaves a tombstone so it
  // propagates instead of the piece coming back on the next pull.
  //
  // IMAGES ARE NEVER STORED HERE. A record's image is a URL: the Fold's CDN,
  // the bundled imports/ copy both browsers already ship with, or the media
  // store (op=media_put → bytes to Drive, a pointer in KV). One 140KB cutout
  // per piece would fill the 256MB KV cap in a single push, and Upstash fails
  // those writes silently — it has bitten this app twice. urlOnly() below is
  // the belt and braces: anything image-shaped that isn't a URL is dropped.
  if (op === "wardrobe_closet" && req.method === "GET") {
    const authWK = await getAuthEarly(req);
    if (!authWK) { res.status(401).json({ error: "Locked." }); return; }
    const stWK = (await kvGet("wardrobe_closet")) || {};
    res.json({ rev: stWK.rev || 0, at: stWK.at || 0,
      items: Object.values(stWK.items || {}), outfits: Object.values(stWK.outfits || {}), poses: Object.values(stWK.poses || {}) });
    return;
  }

  if (op === "wardrobe_closet_put" && req.method === "POST") {
    const authWJ = await getAuthEarly(req);
    if (!authWJ) { res.status(401).json({ error: "Locked." }); return; }
    const bWJ = req.body || {};
    const whoWJ = String(bWJ.by || "").toLowerCase();
    if (whoWJ !== "kiabeth" && whoWJ !== "kiaredza") { res.status(400).json({ error: "by must be kiabeth or kiaredza" }); return; }
    const stWJ = (await kvGet("wardrobe_closet")) || {};
    const urlOnly = (v) => (typeof v === "string" && v.length < 600 && /^(https?:\/\/|imports\/|\/api\/data\?op=media)/.test(v) ? v : "");
    const IMG_WJ = /^(image|original|tryon|photo|face|base|preview|foldImg|tryonPic)$/;
    const savedWJ = { items: 0, outfits: 0, poses: 0 };
    let droppedWJ = 0;
    for (const s of ["items", "outfits", "poses"]) {
      const rows = Array.isArray(bWJ[s]) ? bWJ[s].slice(0, 400) : [];
      if (!rows.length) continue;
      stWJ[s] = stWJ[s] || {};
      for (const r of rows) {
        const k = String((r && r.k) || "").slice(0, 200);
        if (!k) continue;
        const rec = { k };
        for (const f of Object.keys(r)) {
          if (f === "k" || f === "at" || f === "by") continue;
          const v = r[f];
          if (IMG_WJ.test(f)) { const u = urlOnly(v); if (u) rec[f] = u; else if (v) droppedWJ++; continue; }
          if (typeof v === "string") { rec[f] = v.slice(0, 1500); continue; }
          if (v && typeof v === "object") { const j = JSON.stringify(v); if (j.length < 24000 && !/data:image/.test(j)) rec[f] = v; else droppedWJ++; continue; }
          if (v !== undefined && v !== null) rec[f] = v;
        }
        rec.at = Date.now(); rec.by = whoWJ;
        stWJ[s][k] = rec; savedWJ[s]++;
      }
    }
    // Tombstones age out after 90 days; live records stay.
    const cutWJ = Date.now() - 90 * 86400000;
    for (const s of ["items", "outfits", "poses"]) {
      if (!stWJ[s]) continue;
      for (const k of Object.keys(stWJ[s])) if (stWJ[s][k].deleted && (stWJ[s][k].at || 0) < cutWJ) delete stWJ[s][k];
      const ent = Object.entries(stWJ[s]);
      if (ent.length > 1200) stWJ[s] = Object.fromEntries(ent.sort((a, b) => (b[1].at || 0) - (a[1].at || 0)).slice(0, 1200));
    }
    const sizeWJ = JSON.stringify(stWJ).length;
    if (sizeWJ > 3000000) { res.status(413).json({ error: "The shared closet is full — something is writing image data into it." }); return; }
    stWJ.rev = (stWJ.rev || 0) + 1; stWJ.at = Date.now();
    await kvSet("wardrobe_closet", stWJ);
    res.json({ ok: true, rev: stWJ.rev, saved: savedWJ, droppedImages: droppedWJ, bytes: sizeWJ,
      total: { items: Object.keys(stWJ.items || {}).length, outfits: Object.keys(stWJ.outfits || {}).length, poses: Object.keys(stWJ.poses || {}).length } });
    return;
  }

  // Explicit archive trigger — the board UI saves the whole blob rather than
  // going through board_cards_patch, so the client calls this after a tick that
  // finishes a "Schedule N-M" column. Idempotent: a column already archived is
  // gone from bd.lists, so a repeat call simply reports nothing to do.
  if (op === "grid_archive" && req.method === "POST") {
    const authGA = await getAuthEarly(req);
    if (!ownerRole(authGA)) { res.status(403).json({ error: "Owner only." }); return; }
    const bGA = req.body || {};
    const rawGA = await kvGet("lavalle_data"); const blobGA = Array.isArray(rawGA) ? rawGA[0] : rawGA;
    const bdGA = blobGA && blobGA.boards && blobGA.boards[String(bGA.board || "")];
    if (!bdGA) { res.status(404).json({ error: "No such board." }); return; }
    const LGA = (bdGA.lists || []).find((x) => x.id === String(bGA.listId || ""));
    if (!LGA) { res.json({ ok: true, archived: null, reason: "no_such_list" }); return; }
    const rGA = await archiveCompletedGrid(bdGA, LGA);
    if (!rGA) { res.json({ ok: true, archived: null, reason: "not_complete" }); return; }
    if (rGA.error) { res.status(400).json({ error: rGA.error }); return; }
    bdGA._rev = (bdGA._rev || 0) + 1; bdGA._stamp = Date.now();
    await kvSet("lavalle_data", blobGA);
    res.json({ ok: true, ...rGA });
    return;
  }

  if (op === "board_cards_patch" && req.method === "POST") {
    const authBP = await getAuthEarly(req);
    if (!ownerRole(authBP)) { res.status(403).json({ error: "Owner only." }); return; }
    const bBP = req.body || {};
    const rawBP = await kvGet("lavalle_data"); const blobBP = Array.isArray(rawBP) ? rawBP[0] : rawBP;
    const bdBP = blobBP && blobBP.boards && blobBP.boards[String(bBP.board || "")];
    if (!bdBP) { res.status(404).json({ error: "No such board." }); return; }
    const FIELDS_BP = ["name", "desc", "labels", "members", "cover", "coverUrl", "due", "links", "tags", "attachments", "done", "assetUrl", "carouselUrl", "fmt", "listId", "cliff", "hook", "approved", "_deleted", "_removedAt"];
    let n = 0; const nowBP = Date.now(); const touchedDoneBP = new Set();
    for (const P of (Array.isArray(bBP.patches) ? bBP.patches : [])) {
      const c = (bdBP.cards || []).find((x) => x.id === P.cardId); if (!c || !P.patch) continue;
      for (const k of FIELDS_BP) if (Object.prototype.hasOwnProperty.call(P.patch, k)) c[k] = P.patch[k];
      if (P.patch.done === true) touchedDoneBP.add(c.listId);
      c._touched = nowBP; n++;
    }
    // a tick that completes a "Schedule N-M" column archives that grid
    let archivedBP = null;
    if (touchedDoneBP.size) {
      for (const lid of touchedDoneBP) {
        const L = (bdBP.lists || []).find((x) => x.id === lid);
        if (!L || !/^(?:schedule|grid)\b.*\d+\s*[-\u2013]\s*\d+/i.test(String(L.name || ""))) continue;
        const r = await archiveCompletedGrid(bdBP, L);
        if (r) { archivedBP = r; break; }
      }
    }
    bdBP._rev = (bdBP._rev || 0) + 1; bdBP._stamp = nowBP;
    await kvSet("lavalle_data", blobBP);
    res.json({ ok: true, patched: n, ...(archivedBP ? { archive: archivedBP } : {}) });
    return;
  }

  // ── Bulk list import (owner): add whole columns with their cards in one
  // write — {board, position:"front"|"end", lists:[{name, cards:[{name, desc,
  // labels, members, links, cover, done, due}]}]}. Built for moving the
  // Monthly Creative Deck's subtabs onto "To Film Lavalle Sisters" (Oct 12
  // 2026). Bumps the board's _rev/_stamp so open tabs notice and reload.
  if (op === "board_lists_import" && req.method === "POST") {
    const authBI = await getAuthEarly(req);
    if (!ownerRole(authBI)) { res.status(403).json({ error: "Owner only." }); return; }
    const bBI = req.body || {};
    const rawBI = await kvGet("lavalle_data"); const blobBI = Array.isArray(rawBI) ? rawBI[0] : rawBI;
    const bdBI = blobBI && blobBI.boards && blobBI.boards[String(bBI.board || "")];
    if (!bdBI) { res.status(404).json({ error: "No such board." }); return; }
    if (!Array.isArray(bBI.lists) || !bBI.lists.length) { res.status(400).json({ error: "lists[] required." }); return; }
    const rid = (p) => p + Math.random().toString(36).slice(2, 10);
    const nowBI = Date.now();
    const newLists = [], newCards = [];
    const topCards = [];
    for (const L of bBI.lists) {
      // {listId} targets an EXISTING column (its cards go to the top when {top:true})
      const existing = L.listId && (bdBI.lists || []).find((x) => x.id === L.listId);
      const l = existing || { id: rid("l"), name: String(L.name || "New column").slice(0, 80), ...(L.month ? { month: String(L.month).slice(0, 12) } : {}) };
      if (!existing) newLists.push(l);
      for (const C of (L.cards || [])) {
        (existing && L.top ? topCards : newCards).push({
          id: rid("c"), listId: l.id, name: String(C.name || "Card").slice(0, 140), desc: String(C.desc || ""),
          due: C.due || null, labels: Array.isArray(C.labels) ? C.labels : [], members: Array.isArray(C.members) ? C.members : [],
          attachments: [], links: Array.isArray(C.links) ? C.links.map((x) => ({ id: rid("l"), n: String(x.n || "Link"), u: String(x.u || ""), a: 1 })) : [],
          cover: C.cover || null, coverUrl: C.coverUrl || null, done: !!C.done, _touched: nowBI,
          ...(Array.isArray(C.attachments) ? { attachments: C.attachments.map((a) => ({ id: rid("a"), name: String(a.name || "File"), url: String(a.url || ""), type: String(a.type || "application/octet-stream") })) } : {}),
        });
      }
    }
    bdBI.lists = bBI.position === "end" ? [...(bdBI.lists || []), ...newLists] : [...newLists, ...(bdBI.lists || [])];
    bdBI.cards = [...topCards, ...(bdBI.cards || []), ...newCards];
    bdBI._rev = (bdBI._rev || 0) + 1; bdBI._stamp = nowBI;
    await kvSet("lavalle_data", blobBI);
    res.json({ ok: true, lists: newLists.map((l) => ({ id: l.id, name: l.name, cards: newCards.filter((c) => c.listId === l.id).length })), topCards: topCards.map((c) => ({ id: c.id, name: c.name, listId: c.listId })) });
    return;
  }

  if (op === "ops_film_pr_sync" && req.method === "POST") {
    const okKeyFP = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authFP = okKeyFP ? null : await getAuthEarly(req);
    if (!okKeyFP && !ownerRole(authFP)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const rawFP = await kvGet("lavalle_data"); const blobFP = Array.isArray(rawFP) ? rawFP[0] : rawFP;
    const bdFP = blobFP && blobFP.boards && blobFP.boards["rh-operations"];
    if (!bdFP) { res.json({ ok: false }); return; }
    const filmFP = bdFP.lists.find((l) => /^to be filmed/i.test((l.name || "").trim()));
    const prFP = bdFP.lists.find((l) => /^pr$/i.test((l.name || "").trim()) || /ugc.*pr.*schedule|pr.*ugc.*schedule|^ugc\s*\/\s*pr/i.test((l.name || "").trim()));
    if (!filmFP || !prFP) { res.json({ ok: false, error: "columns missing" }); return; }
    const normFP = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const mkFP = (listId, name, desc) => ({ id: "c" + Math.random().toString(36).slice(2, 10), listId, name, desc: desc || "", due: null, labels: [], members: [], attachments: [], links: [], done: false });
    let addedFP = 0, pairedFP = 0;
    const bFP = req.body || {};
    // Seeded film cards persist in KV and are re-ensured every run, so a
    // stale-tab save can't erase them.
    const seedsFP = ((await kvGet("ops_film_seeds")) || []);
    if (bFP.add) { const nmFP = String(bFP.add).slice(0, 120); if (!seedsFP.some((x) => normFP(x) === normFP(nmFP))) seedsFP.push(nmFP); await kvSet("ops_film_seeds", seedsFP); }
    if (Array.isArray(bFP.removeSeed)) { const keep = seedsFP.filter((x) => !bFP.removeSeed.some((r) => normFP(r) === normFP(x))); await kvSet("ops_film_seeds", keep); seedsFP.length = 0; seedsFP.push(...keep); }
    for (const nmFP of seedsFP) {
      if (!bdFP.cards.some((c) => c.listId === filmFP.id && normFP(c.name) === normFP(nmFP))) { bdFP.cards.push(mkFP(filmFP.id, nmFP)); addedFP++; }
    }
    const skipFP = (c) => /^notes?$/i.test((c.name || "").trim()) || /^automations\b/i.test(c.name || "") || /^—/.test((c.name || "").trim());
    const prNamesFP = new Set(bdFP.cards.filter((c) => c.listId === prFP.id).map((c) => normFP(c.name)));
    for (const fcFP of bdFP.cards.filter((c) => c.listId === filmFP.id && !skipFP(c))) {
      if (prNamesFP.has(normFP(fcFP.name))) continue;
      bdFP.cards.push(mkFP(prFP.id, fcFP.name, "Paired automatically from To be filmed (4 per Q)."));
      prNamesFP.add(normFP(fcFP.name)); pairedFP++;
    }
    if (addedFP || pairedFP) await kvSet("lavalle_data", blobFP);
    res.json({ ok: true, added: addedFP, paired: pairedFP });
    return;
  }

  // ── Platform-sized covers (rule Aug 25 2026): when a post's IG and TikTok
  // formats need different shapes (reel 9:16 vs feed 4:5), save BOTH sizes to
  // Drive → <Month> → Cover photos as "<n>-IG.jpg" / "<n>-TT.jpg" and sync the
  // links onto the card: coverUrl = the IG file, plus a "Cover n-TT" link.
  // Staged: a few posts per tick; the pinger finishes the rest.
  if (op === "sisters_cover_sizes" && req.method === "POST") {
    // DISABLED Oct 20 2026 — THE generation-loss machine. This op re-encoded
    // (Jimp q88) and PATCHed her Drive originals every time a cover signature
    // moved; the md5 watcher then re-ingested its own output, and any id drift
    // (like the Oct 15 restore) set the two spinning: 12 cover files gained
    // 21-22 re-encode revisions in five days. Rule now: THE APP NEVER WRITES
    // IMAGE BYTES TO DRIVE. Drive numbered files are her originals of record;
    // the md5 watcher (Drive → app) stays; nothing writes the other way.
    res.json({ ok: true, disabled: "Oct 20 2026 — app no longer writes image bytes to Drive (generation-loss loop)" });
    return;
  }
  if (op === "sisters_cover_sizes_DISABLED_OCT20" && req.method === "POST") {
    const okKeyCS = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authCS = okKeyCS ? null : await getAuthEarly(req);
    if (!okKeyCS && !ownerRole(authCS)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const gtCS = await googleToken(); if (!gtCS) { res.json({ ok: false, error: "google_not_connected" }); return; }
    const lsCS = async (fid) => (await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "' in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtCS } })).json()).files || [];
    const monthCS = String((await kvGet(SBOARD.monthDefaultKv)) || "September");
    const topCS = await lsCS(SBOARD.driveRootId);
    const mFCS = topCS.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === monthCS.toLowerCase());
    const cpCS = mFCS && (await lsCS(mFCS.id)).find((f) => f.mimeType === "application/vnd.google-apps.folder" && /^cover photos$/i.test((f.name || "").trim()));
    if (!cpCS) { res.json({ ok: false, error: "cover photos folder missing" }); return; }
    const existCS = await lsCS(cpCS.id);
    const g1CS = (await kvGet("sisters_grid_tiles_1" + SBOARD.kvSuffix)) || { tiles: [] };
    const g2CS = (await kvGet("sisters_grid_tiles_2" + SBOARD.kvSuffix)) || { tiles: [] };
    const tilesCS = [...(g1CS.tiles || []), ...(g2CS.tiles || [])];
    const rawCS = await kvGet("lavalle_data"); const blobCS = Array.isArray(rawCS) ? rawCS[0] : rawCS;
    const bdCS = blobCS && blobCS.boards && blobCS.boards[SBOARD.key];
    if (!bdCS) { res.json({ ok: false }); return; }
    const schedCS = bdCS.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
    const cardCS = (n) => bdCS.cards.find((c) => schedCS.includes(c.listId) && new RegExp("^post\\s*" + n + "\\b", "i").test(c.name || ""));
    const lbOf = (c, pre) => ((c.labels || []).map((lb) => (typeof lb === "string" ? lb : (lb && lb.n) || "")).find((x) => x.toUpperCase().startsWith(pre)) || "");
    const shapeOf = (lab) => /reel|ftc|b-?roll/i.test(lab) ? "V" : /carousel|static/i.test(lab) ? "F" : null; // V = 1080x1920, F = 1080x1350
    const stCS = (await kvGet("sisters_cover_sizes_state")) || { done: {} };
    const md5MapCS = (await kvGet("sisters_cover_drive_md5" + SBOARD.kvSuffix)) || {};
    for (const nRe of (Array.isArray((req.body || {}).redo) ? req.body.redo : [])) { delete stCS.done[Number(nRe)]; if (stCS.classic) delete stCS.classic[Number(nRe)]; }
    const JimpCS = (await import("jimp")).default;
    let madeCS = 0, budgetCS = 6;
    const patchesCS = []; // field-level patches applied to the FRESH blob at the end
    for (let n = 1; n <= tilesCS.length && budgetCS > 0; n++) {
      const t = tilesCS[n - 1]; const c = cardCS(n); if (!t || !c) continue;
      const ig = shapeOf(lbOf(c, "IG")); const tt = shapeOf(lbOf(c, "TT"));
      if (!ig || !tt || ig === tt) continue; // one shape fits both → classic single cover
      const sigN = String(t.cover) + "|" + ig + tt;
      if (stCS.done[n] === sigN && (c.coverUrl || "").trim()) continue;
      try {
        const uCS = /^https?:/.test(t.cover) ? t.cover : APP_ORIGIN + t.cover;
        const rb = await fetch(uCS); if (!rb.ok) continue;
        const srcCS = await JimpCS.read(Buffer.from(await rb.arrayBuffer()));
        const outs = [["IG", ig], ["TT", tt]];
        const linksCS = {};
        for (const [plat, shp] of outs) {
          const im = srcCS.clone().cover(1080, shp === "V" ? 1920 : 1350); im.quality(88);
          const buf = await im.getBufferAsync(JimpCS.MIME_JPEG);
          const nm = n + "-" + plat + ".jpg";
          const prev = existCS.find((f) => (f.name || "").trim().toLowerCase() === nm.toLowerCase());
          let fidCS;
          if (prev) {
            await fetch(`https://www.googleapis.com/upload/drive/v3/files/${prev.id}?uploadType=media&supportsAllDrives=true`, { method: "PATCH", headers: { Authorization: "Bearer " + gtCS, "Content-Type": "image/jpeg" }, body: buf });
            fidCS = prev.id;
          } else {
            const meta = JSON.stringify({ name: nm, parents: [cpCS.id] });
            const bnd = "lhb" + Math.random().toString(36).slice(2, 10);
            const body = Buffer.concat([Buffer.from(`--${bnd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bnd}\r\nContent-Type: image/jpeg\r\n\r\n`), buf, Buffer.from(`\r\n--${bnd}--`)]);
            const cr = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name", { method: "POST", headers: { Authorization: "Bearer " + gtCS, "Content-Type": `multipart/related; boundary=${bnd}` }, body })).json();
            fidCS = cr.id; if (fidCS) existCS.push({ id: fidCS, name: nm });
          }
          if (fidCS) linksCS[plat] = "https://drive.google.com/file/d/" + fidCS + "/view";
        }
        // BOTH platform covers ride the card as clearly labeled links (her ask
        // Aug 26 — the IG file was only the invisible coverUrl before, so the
        // card showed a single cover link). File ids are stable (updated in
        // place), so these links stay correct as the grid photo changes.
        if (linksCS.IG || linksCS.TT) {
          const coverRx = new RegExp("^cover\\s*" + n + "\\s*([—–-]\\s*(ig|tt))?$", "i");
          const keepL = (c.links || []).filter((L) => !coverRx.test((L.n || "").trim()));
          const addL = [];
          if (linksCS.IG) { c.coverUrl = linksCS.IG; addL.push({ id: "l" + Math.random().toString(36).slice(2, 8), n: "Cover " + n + " — IG", u: linksCS.IG }); }
          if (linksCS.TT) addL.push({ id: "l" + Math.random().toString(36).slice(2, 8), n: "Cover " + n + " — TT", u: linksCS.TT });
          c.links = [...keepL, ...addL];
          { const cu = linksCS.IG, add2 = addL, rx2 = coverRx; patchesCS.push({ id: c.id, apply: (fc) => { if (cu) fc.coverUrl = cu; fc.links = [...(fc.links || []).filter((L) => !rx2.test((L.n || "").trim())), ...add2]; } }); }
        }
        stCS.done[n] = sigN; madeCS++; budgetCS--;
      } catch (eCS) {}
    }
    // Non-split posts: the classic numbered file in Cover photos is the card's
    // cover photo link — and when the GRID photo is replaced, the Drive file
    // itself is refreshed in place (same file id, links never break).
    let linkedCS = 0;
    stCS.classic = stCS.classic || {};
    const uploadToCS = async (fidU, nmU, buf) => {
      if (fidU) {
        await fetch(`https://www.googleapis.com/upload/drive/v3/files/${fidU}?uploadType=media&supportsAllDrives=true`, { method: "PATCH", headers: { Authorization: "Bearer " + gtCS, "Content-Type": "image/jpeg" }, body: buf });
        return fidU;
      }
      const meta = JSON.stringify({ name: nmU, parents: [cpCS.id] });
      const bnd = "lhc" + Math.random().toString(36).slice(2, 10);
      const body = Buffer.concat([Buffer.from(`--${bnd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${bnd}\r\nContent-Type: image/jpeg\r\n\r\n`), buf, Buffer.from(`\r\n--${bnd}--`)]);
      const cr = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name", { method: "POST", headers: { Authorization: "Bearer " + gtCS, "Content-Type": `multipart/related; boundary=${bnd}` }, body })).json();
      if (cr.id) existCS.push({ id: cr.id, name: nmU });
      return cr.id || null;
    };
    for (let n = 1; n <= tilesCS.length && budgetCS > 0; n++) {
      const t = tilesCS[n - 1]; const c = cardCS(n); if (!t || !c) continue;
      const igC = shapeOf(lbOf(c, "IG")); const ttC = shapeOf(lbOf(c, "TT"));
      if (igC && ttC && igC !== ttC) continue; // split posts handled above
      const shpC = igC || ttC || "F";
      const sig2 = createHash("sha256").update(String(t.cover) + "|classic|" + shpC).digest("hex").slice(0, 10);
      const hasUrl = !!(c.coverUrl || "").trim();
      if (stCS.classic[n] === sig2 && hasUrl) continue;
      // loop breaker (Oct 12 2026): if this tile's media was minted by the
      // Drive-ingest watcher from THIS card's own Drive original, tile and
      // Drive already hold the same content — mark done, write nothing.
      {
        const fidL = (String(c.coverUrl || "").match(/\/file\/d\/([A-Za-z0-9_-]+)/) || [])[1];
        const midL = (String(t.cover || "").match(/\/cover\/([A-Za-z0-9]+)\.jpg/) || [])[1];
        const entL = fidL && md5MapCS[fidL];
        if (entL && typeof entL === "object" && entL.mid && entL.mid === midL && hasUrl) { stCS.classic[n] = sig2; continue; }
      }
      let fC = existCS.find((f) => new RegExp("^" + n + "\\.(jpe?g|png|heic|webp)$", "i").test((f.name || "").trim()));
      try {
        const photoChanged = (stCS.classic[n] && stCS.classic[n] !== sig2) || (!hasUrl && !stCS.classic[n] && fC);
        if (photoChanged || !fC) {
          // grid photo replaced (or file missing) → write the current grid
          // image into Drive at the post's shape
          const uC2 = /^https?:/.test(t.cover) ? t.cover : APP_ORIGIN + t.cover;
          const rb2 = await fetch(uC2); if (!rb2.ok) continue;
          const im2 = (await JimpCS.read(Buffer.from(await rb2.arrayBuffer()))).cover(1080, shpC === "V" ? 1920 : 1350); im2.quality(88);
          const fid2 = await uploadToCS(fC && fC.id, n + ".jpg", await im2.getBufferAsync(JimpCS.MIME_JPEG));
          if (!fC && fid2) fC = { id: fid2, name: n + ".jpg" };
          budgetCS--;
        }
        if (fC) {
          c.coverUrl = "https://drive.google.com/file/d/" + fC.id + "/view";
          // one visible, labeled cover link on the card too (stale IG/TT split
          // links from a former split format get cleared here)
          const coverRx2 = new RegExp("^cover\\s*" + n + "\\s*([—–-]\\s*(ig|tt))?$", "i");
          const newLink = { id: "l" + Math.random().toString(36).slice(2, 8), n: "Cover " + n, u: c.coverUrl };
          c.links = [...(c.links || []).filter((L) => !coverRx2.test((L.n || "").trim())), newLink];
          { const cu2 = c.coverUrl; patchesCS.push({ id: c.id, apply: (fc) => { fc.coverUrl = cu2; fc.links = [...(fc.links || []).filter((L) => !coverRx2.test((L.n || "").trim())), newLink]; } }); }
          stCS.classic[n] = sig2; linkedCS++; madeCS++;
        }
      } catch (eC2) {}
    }
    if (madeCS) await patchBoardCards(SBOARD.key, patchesCS);
    await kvSet("sisters_cover_sizes_state", stCS);
    res.json({ ok: true, made: madeCS, linked: linkedCS, month: monthCS });
    return;
  }

  // ── Card concepts (rule Aug 25 2026): every post title carries a short
  // "point of the post" — "Post n <date> — TF: linen set styling" — read from
  // the cover photo (vision recognizes The Fold vs Lavalle Haus product) and
  // the auto-generated caption. Courtney's cards and hand-written concepts are
  // never overwritten (we only re-touch concepts this op set itself).
  if (op === "sisters_card_concepts" && req.method === "POST") {
    const okKeyCC = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authCC = okKeyCC ? null : await getAuthEarly(req);
    if (!okKeyCC && !ownerRole(authCC)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const akeyCC = process.env.ANTHROPIC_API_KEY;
    if (!akeyCC) { res.json({ ok: false, error: "ANTHROPIC_API_KEY not set" }); return; }
    const g1CC = (await kvGet("sisters_grid_tiles_1" + SBOARD.kvSuffix)) || { tiles: [] };
    const g2CC = (await kvGet("sisters_grid_tiles_2" + SBOARD.kvSuffix)) || { tiles: [] };
    const tilesCC = [...(g1CC.tiles || []), ...(g2CC.tiles || [])];
    const rawCC = await kvGet("lavalle_data"); const blobCC = Array.isArray(rawCC) ? rawCC[0] : rawCC;
    const bdCC = blobCC && blobCC.boards && blobCC.boards[SBOARD.key];
    if (!bdCC || !tilesCC.length) { res.json({ ok: false }); return; }
    const schedCC = bdCC.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
    const RX_CC = /^(post\s*\d+(?:\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))?(?:\s+[A-Za-z]+\s+\d+)?)(?:\s*[—–-]\s*(.+))?$/i;
    const cardCC = (n) => bdCC.cards.find((c) => schedCC.includes(c.listId) && new RegExp("^post\\s*" + n + "\\b", "i").test(c.name || ""));
    const hashCC = (x) => createHash("sha256").update(String(x)).digest("hex").slice(0, 10);
    const stCC = (await kvGet("sisters_card_concepts_state")) || { done: {}, set: {} };
    const todo = [];
    for (let n = 1; n <= tilesCC.length; n++) {
      const t = tilesCC[n - 1]; const c = cardCC(n); if (!t || !c) continue;
      if (t.tag === "C") continue; // Courtney's concepts are hers
      const m = RX_CC.exec(c.name || ""); if (!m) continue;
      const curCon = (m[2] || "").trim();
      if (curCon && curCon !== (stCC.set[n] || "")) continue; // human-written — leave it
      const sigN = hashCC(t.cover + "|" + (c.desc || "").slice(0, 300));
      if (curCon && stCC.done[n] === sigN) continue;
      todo.push({ n, cover: t.cover, caption: (c.desc || "").slice(0, 240), sig: sigN });
      if (todo.length >= 14) break; // staged — the pinger finishes the rest
    }
    if (!todo.length) { res.json({ ok: true, made: 0 }); return; }
    const JimpCC = (await import("jimp")).default;
    const contentCC = [];
    const okN = [];
    for (const it of todo) {
      try {
        const u = /^https?:/.test(it.cover) ? it.cover : APP_ORIGIN + it.cover;
        const rb = await fetch(u); if (!rb.ok) continue;
        const im = await JimpCC.read(Buffer.from(await rb.arrayBuffer())); im.resize(240, JimpCC.AUTO); im.quality(66);
        contentCC.push({ type: "text", text: "Post " + it.n + (it.caption ? " — caption: " + it.caption : " — no caption yet") });
        contentCC.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: (await im.getBufferAsync(JimpCC.MIME_JPEG)).toString("base64") } });
        okN.push(it.n);
      } catch (e1) {}
    }
    if (!okN.length) { res.json({ ok: true, made: 0, error: "no thumbs" }); return; }
    contentCC.push({ type: "text", text: 'These are Instagram posts for the Lavalle Sisters (two sister founders running two brands: THE FOLD = fashion/garments, LAVALLE HAUS = body care, candles, home). For EACH post, from the photo and caption, write a SHORT point-of-the-post: start with "TF:" if the photo is a Fold fashion/garment product, "LH:" if a Lavalle Haus body/home product, or no prefix if neither brand is the subject (BTS, founders, lifestyle). Then 3-5 plain words for what the post is doing (e.g. "TF: linen set styling", "LH: body scrub ritual", "brand shoot BTS"). No hashtags, no em dashes, no quotes. Return ONLY JSON: {"posts":[{"n":1,"concept":"…"}]} covering every post shown.' });
    const rCC = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": akeyCC, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 800, messages: [{ role: "user", content: contentCC }] }) });
    const dCC = await rCC.json(); if (dCC && dCC.error) { res.json({ ok: false, error: dCC.error.message }); return; }
    const tCC = (dCC.content || []).map((c) => c.text || "").join("");
    let parsedCC = {}; try { parsedCC = JSON.parse(tCC.slice(tCC.indexOf("{"), tCC.lastIndexOf("}") + 1)); } catch (e2) { res.json({ ok: false, error: "parse" }); return; }
    let madeCC = 0;
    const patchesCC = [];
    for (const pcc of (parsedCC.posts || [])) {
      const it = todo.find((x) => x.n === Number(pcc.n)); if (!it) continue;
      const c = cardCC(it.n); if (!c) continue;
      const con = String(pcc.concept || "").replace(/[—–]/g, "-").replace(/["“”]/g, "").trim().slice(0, 60);
      if (!con) continue;
      const m = RX_CC.exec(c.name || ""); if (!m) continue;
      c.name = m[1].trim() + " — " + con;
      patchesCC.push({ id: c.id, apply: (fc) => { const m2 = RX_CC.exec(fc.name || ""); if (m2) fc.name = m2[1].trim() + " — " + con; } });
      stCC.done[it.n] = it.sig; stCC.set[it.n] = con; madeCC++;
    }
    if (madeCC) await patchBoardCards(SBOARD.key, patchesCC);
    await kvSet("sisters_card_concepts_state", stCC);
    res.json({ ok: true, made: madeCC, checked: todo.length });
    return;
  }

  // ── Pre-order guard (from the incident note, Aug 25 2026) ─────────────────
  // Every 15 min: pull all preorder-tagged products and their storefront pages.
  // Alarms when (a) a pre-order product with no available stock renders
  // "Add to Cart" (inventory or tags were overwritten), or (b) its policy is
  // CONTINUE while available ≤ 0 (allocation uncapped — DENY is the only cap).
  // Findings land as an ⚠ card at the top of the Inventory column; the card is
  // removed automatically when everything is clean again. Read-only by design:
  // this op NEVER writes to Shopify (rules 1-3).
  // ── Product stats for the hover panel (owner-only; carries financials) ─────
  // POST (pinger/owner) refreshes a 30-day per-SKU picture via ShopifyQL:
  // velocity + WoW, net sales, page visits, true page conversion vs store,
  // weeks of cover, Amazon FBA — and computes THE lever to pull next week.
  // GET serves the cached blob to owners for the Inventory hover cards.
  if (op === "ops_product_stats") {
    const authPS = await getAuthEarly(req);
    const okKeyPS = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    if (req.method === "GET") {
      if (!ownerRole(authPS)) { res.status(403).json({ error: "Owner only." }); return; }
      res.json((await kvGet("ops_product_stats")) || { byKey: {}, at: 0 });
      return;
    }
    if (!okKeyPS && !ownerRole(authPS)) { res.status(403).json({ error: "Owner or key only." }); return; }
    // {injectAnalytics:{pages:[[path,sessions,checkouts]...], store:[sessions,checkouts]}}
    // persists session/conversion data delivered from a connection that HAS the
    // analytics scope; merged into every rebuild until the app token gets
    // read_reports and ShopifyQL takes over natively.
    if ((req.body || {}).injectAnalytics) {
      const prevInj = (await kvGet("ops_injected_analytics")) || {};
      await kvSet("ops_injected_analytics", { ...prevInj, ...req.body.injectAnalytics, at: Date.now() });
    }
    const stPS = (await kvGet("ops_product_stats")) || {};
    if (!(req.body || {}).force && stPS.at && Date.now() - stPS.at < 6 * 3600 * 1000) { res.json({ ok: true, skipped: true }); return; }
    const soPS = (await kvGet("shopify_oauth")) || {};
    const stokPS = soPS.accessToken || soPS.token;
    if (!stokPS || !soPS.shop) { res.json({ ok: false, error: "shopify_not_connected" }); return; }
    const gqlPS = async (q) => { const r = await fetch(`https://${soPS.shop}/admin/api/2025-10/graphql.json`, { method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": stokPS }, body: JSON.stringify({ query: q }) }); return (await r.json()).data; };
    const ql = async (q) => {
      const d = await gqlPS(`query { shopifyqlQuery(query: ${JSON.stringify(q)}) { parseErrors tableData { columns { name } rows } } }`);
      const t = d && d.shopifyqlQuery && d.shopifyqlQuery.tableData;
      return t && Array.isArray(t.rows) ? t.rows : []; // rows: objects keyed by column name
    };
    const toMap = (rows, keyCol, cols) => { const m = {}; for (const r of rows) { if (!r || r[keyCol] == null) continue; m[String(r[keyCol]).toLowerCase()] = cols.map((c) => Number(r[c]) || 0); } return m; };
    let s30 = toMap(await ql("FROM sales SHOW net_items_sold, net_sales GROUP BY product_title SINCE -30d UNTIL today"), "product_title", ["net_items_sold", "net_sales"]);
    let s7 = toMap(await ql("FROM sales SHOW net_items_sold GROUP BY product_title SINCE -7d UNTIL today"), "product_title", ["net_items_sold"]);
    let sPrev = toMap(await ql("FROM sales SHOW net_items_sold GROUP BY product_title SINCE -14d UNTIL -7d"), "product_title", ["net_items_sold"]);
    const pages = await ql("FROM sessions SHOW sessions, sessions_that_completed_checkout GROUP BY landing_page_path SINCE -30d UNTIL today ORDER BY sessions DESC LIMIT 100");
    const store = await ql("FROM sessions SHOW sessions, sessions_that_completed_checkout SINCE -30d UNTIL today");
    let storeCvr = store.length && Number(store[0].sessions) > 0 ? Math.round((Number(store[0].sessions_that_completed_checkout) / Number(store[0].sessions)) * 1000) / 10 : null;
    let byPath = {}; for (const r of pages) byPath[String(r.landing_page_path || "")] = { sess: Number(r.sessions) || 0, chk: Number(r.sessions_that_completed_checkout) || 0 };
    let storeCvrInj = null;
    if (!Object.keys(byPath).length) {
      const inj = (await kvGet("ops_injected_analytics")) || null;
      if (inj && Array.isArray(inj.pages)) {
        for (const r of inj.pages) byPath[String(r[0] || "")] = { sess: Number(r[1]) || 0, chk: Number(r[2]) || 0 };
        if (Array.isArray(inj.store) && Number(inj.store[0]) > 0) storeCvrInj = Math.round((Number(inj.store[1]) / Number(inj.store[0])) * 1000) / 10;
      }
    }
    // Injected NET sales (from an analytics-scoped connection) are the
    // authoritative dollars — HER RULE: net, never gross; the orders-based
    // fallback reads line totals BEFORE order-level discount codes, which
    // inflates gifted PR/UGC units (Bath Salts: 76 units, $0 net).
    const injM = (await kvGet("ops_injected_analytics")) || null;
    if (!Object.keys(s30).length && injM && injM.sales30) {
      s30 = {}; s7 = {}; sPrev = {};
      for (const [t, v] of Object.entries(injM.sales30)) s30[t.toLowerCase()] = [Number(v[0]) || 0, Number(v[1]) || 0];
      for (const [t, v] of Object.entries(injM.sales7 || {})) s7[t.toLowerCase()] = [Number(v) || 0];
      for (const [t, v] of Object.entries(injM.salesPrev || {})) sPrev[t.toLowerCase()] = [Number(v) || 0];
    }
    if (!Object.keys(s30).length) {
      const isoPS = new Date(Date.now() - 30 * 86400000).toISOString();
      const oD = await gqlPS(`query { orders(first: 250, query: "created_at:>='${isoPS}'") { edges { node { createdAt lineItems(first: 25) { edges { node { title quantity discountedTotalSet { shopMoney { amount } } } } } } } } }`);
      const edsPS = (((oD || {}).orders || {}).edges || []);
      const accPS = {};
      for (const oE of edsPS) {
        const ageD = (Date.now() - new Date(oE.node.createdAt).getTime()) / 86400000;
        for (const liE of ((oE.node.lineItems || {}).edges || [])) {
          const li = liE.node; const k = String(li.title || "").toLowerCase(); if (!k) continue;
          const a = (accPS[k] = accPS[k] || { u30: 0, sales30: 0, u7: 0, uPrev: 0 });
          a.u30 += li.quantity || 0; a.sales30 += Number(((li.discountedTotalSet || {}).shopMoney || {}).amount) || 0;
          if (ageD <= 7) a.u7 += li.quantity || 0; else if (ageD <= 14) a.uPrev += li.quantity || 0;
        }
      }
      s30 = {}; s7 = {}; sPrev = {};
      for (const [k, a] of Object.entries(accPS)) { s30[k] = [a.u30, a.sales30]; s7[k] = [a.u7]; sPrev[k] = [a.uPrev]; }
    }
    if (storeCvr == null && storeCvrInj != null) storeCvr = storeCvrInj;
    // PAID buyers per product — only orders with a nonzero total count (gifted
    // PR/UGC orders ride 100%-off codes and land at $0; her net-not-gross rule
    // says those are not sales). Counted as ORDERS, not units, so a 3-pack
    // buyer is one buyer. Also reused by the bundle-credit pass below.
    let ordersPS = [];
    try {
      const isoOP = new Date(Date.now() - 30 * 86400000).toISOString();
      const oAll = await gqlPS(`query { orders(first: 250, query: "created_at:>='${isoOP}'") { edges { node { createdAt totalPriceSet { shopMoney { amount } } lineItems(first: 25) { edges { node { title quantity discountedTotalSet { shopMoney { amount } } } } } } } } }`);
      ordersPS = (((oAll || {}).orders || {}).edges || []);
    } catch (eOP) {}
    const paidOrders30 = {};
    for (const oE of ordersPS) {
      if (!(Number((((oE.node || {}).totalPriceSet || {}).shopMoney || {}).amount) > 0)) continue;
      const seenT = new Set();
      // The product's own line must carry revenue too — a free-gift line (the
      // $50+ body-care promo adds Bath Salts at $0) rides inside a PAID order
      // and would otherwise read as a purchase of the gift.
      for (const liE of (((oE.node || {}).lineItems || {}).edges || [])) { const li2 = liE.node || {}; if (!(Number(((li2.discountedTotalSet || {}).shopMoney || {}).amount) > 0)) continue; const k2 = String(li2.title || "").toLowerCase(); if (k2 && !seenT.has(k2)) { seenT.add(k2); paidOrders30[k2] = (paidOrders30[k2] || 0) + 1; } }
    }
    const prodsD = await gqlPS(`query { products(first: 100, query: "status:active") { edges { node { title handle createdAt totalInventory tags variants(first: 3) { edges { node { inventoryItem { tracked } inventoryQuantity } } } } } } }`);
    const amzItems = Object.values((((await kvGet("lavalle_data")) || [])[0] || (await kvGet("lavalle_data")) || {}).amazonRestock ? ((Array.isArray(await kvGet("lavalle_data")) ? (await kvGet("lavalle_data"))[0] : await kvGet("lavalle_data")).amazonRestock.items || {}) : {});
    const AMZ_RX = [[/candle sand|sand ?wax refill/i, "sandwax refill pouch"], [/small apple|mini.*apple/i, "mini spiced apple botanical candle"], [/large apple/i, "large spiced apple botanical candle"], [/bath salt/i, "bath salts"], [/dough bowl/i, "dark dough bowl"]];
    const normPS = (x) => String(x || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const byKey = {};
    for (const e of (((prodsD || {}).products || {}).edges || [])) {
      const n = e.node; const tKey = String(n.title || "").toLowerCase();
      const key = normPS(n.title);
      const units30 = (s30[tKey] || [])[0] || 0;
      const sales30 = Math.round(((s30[tKey] || [])[1] || 0));
      const u7 = (s7[tKey] || [])[0] || 0;
      const uPrev = (sPrev[tKey] || [])[0] || 0;
      const wow = uPrev > 0 ? Math.round(((u7 - uPrev) / uPrev) * 100) : (u7 > 0 ? 100 : null);
      const pg = byPath["/products/" + n.handle] || null;
      const sess30 = pg ? pg.sess : null;
      // Shopify's only per-page session dimension is LANDING page, so a buyer
      // who arrived via a collection or the homepage never lands in pg.chk —
      // and pg.chk itself counts sessions that landed here then bought ANYTHING.
      // Neither is product conversion. Numerator = paid orders whose own line
      // for this product carried revenue, capped at sessions (rate ≤ 100%).
      // Line totals sit BEFORE order-level codes, so a 100%-off gifted order
      // that charged shipping still slips through both checks — the backstop is
      // her net-not-gross rule: $0 net over 30 days means zero credit.
      const buyers30 = pg && sales30 > 0 ? Math.min(paidOrders30[tKey] || 0, pg.sess) : 0;
      const cvr = pg && pg.sess > 0 ? Math.round((buyers30 / pg.sess) * 1000) / 10 : null;
      const cvrCredited = !!(pg && pg.sess > 0 && buyers30 > pg.chk);
      const tracked = (n.variants.edges || []).some((v) => ((v.node.inventoryItem || {}).tracked) !== false);
      const onHand = tracked ? n.totalInventory : (n.variants.edges || []).reduce((a, v) => a + (Number(v.node.inventoryQuantity) || 0), 0);
      const weekly = u7 > 0 ? u7 : units30 / 4.3;
      const cover = onHand > 0 && weekly > 0 ? Math.round((onHand / weekly) * 10) / 10 : null;
      const amzHit = amzItems.filter((it) => { const m = AMZ_RX.find(([rx]) => rx.test(it.name || "")); return m && m[1] === key; });
      const amz = amzHit.length ? { sold30: amzHit.reduce((a, x) => a + (Number(x.sold30) || 0), 0), avail: amzHit.reduce((a, x) => a + (Number(x.available) || 0), 0), inbound: amzHit.reduce((a, x) => a + (Number(x.inbound) || 0), 0) } : null;
      let lever = "Hold — steady; keep the cadence.";
      const isPre = (n.tags || []).some((t) => /preorder/i.test(t));
      const ageDays = n.createdAt ? Math.round((Date.now() - new Date(n.createdAt).getTime()) / 86400000) : null;
      // Zero PAID sales outranks every other lever — cover, WoW, and conversion
      // are all meaningless without a sale, so without this branch a dead SKU
      // falls through the whole chain and reads "Hold — steady." sales30 <= 0
      // catches gifted-only SKUs whose units are all $0 PR/UGC sends.
      if (units30 === 0 || sales30 <= 0) {
        if (amz && amz.sold30 > 0) lever = "Channel — Amazon moves " + amz.sold30 + "/30d but the site sold zero; the demand is real, so fix site visibility (homepage, collections, email).";
        else if (isPre) lever = "Pre-order — zero orders in 30 days; push the pre-order story in email and a Sisters post, or revisit the offer.";
        else if (ageDays != null && ageDays <= 14) lever = "Launch — " + ageDays + " days old with no sales yet; seed it now with a Sisters post, homepage slot, and email feature.";
        else if (sess30 != null && sess30 >= 40) lever = "Page — " + sess30 + " visits in 30 days and not one sale; the page is the blocker — rework imagery, price framing, or add reviews.";
        else lever = "Dormant — zero sales and only " + (sess30 || 0) + " visits in 30 days; it will not sell unseen — feature it (Sisters post, PR gifting, homepage) or decide to retire it.";
      }
      else if (cover != null && cover <= 2 && !isPre) lever = "Stock — about " + cover + " weeks of cover left; reorder or produce this week.";
      else if (sess30 != null && sess30 >= 40 && cvr != null && storeCvr != null && cvr < storeCvr * 0.6) lever = "Page — traffic is there (" + sess30 + " visits) but conversion lags (" + cvr + "% vs store " + storeCvr + "%); rework imagery, price framing, or add reviews.";
      else if (cvr != null && storeCvr != null && cvr >= storeCvr && (sess30 || 0) < 40) lever = "Traffic — the page converts (" + cvr + "%) but only " + (sess30 || 0) + " visits in 30 days; feature it in a Sisters post, PR gifting, or a homepage slot.";
      else if (wow != null && wow <= -25) lever = "Momentum — units fell " + Math.abs(wow) + "% week over week; refresh the content angle or pair it into a set.";
      else if (amz && amz.avail === 0 && amz.sold30 > 0) lever = "Amazon stock — it sells (" + amz.sold30 + "/30d) but FBA is empty; ship the recommended replenishment.";
      byKey[key] = { u7, wow, sales30, sess30, cvr, cvrCredited, storeCvr, cover, amz, lever };
    }
    // Bundles sell as their EXPANDED COMPONENTS (no parent line item on the
    // order — e.g. The Essentials Pair lands as candle + scrub), so the bundle
    // SKU is credited by finding orders that contain its full component set.
    try {
      const BUNDLE_MAP = { "the essentials pair": ["mini spiced apple botanical candle", "vanilla cashmere body scrub"] };
      try {
        const bd2 = await gqlPS(`query { products(first: 20, query: "status:active") { edges { node { title variants(first: 3) { edges { node { requiresComponents productVariantComponents(first: 8) { nodes { productVariant { product { title } } } } } } } } } } }`);
        for (const e2 of (((bd2 || {}).products || {}).edges || [])) {
          const comps = [];
          for (const vE of (e2.node.variants.edges || [])) for (const cN of (((vE.node || {}).productVariantComponents || {}).nodes || [])) { const t2 = normPS((((cN || {}).productVariant || {}).product || {}).title); if (t2) comps.push(t2); }
          if (comps.length >= 2) BUNDLE_MAP[normPS(e2.node.title)] = [...new Set(comps)];
        }
      } catch (eBm) {}
      for (const [bk, comps] of Object.entries(BUNDLE_MAP)) {
        if (!byKey[bk]) continue;
        let u30 = 0, u7 = 0, uPrev = 0, sales30 = 0;
        for (const oE of ordersPS) {
          // Paid orders only — gifted PR packages ship the same component set
          // at $0 and would read as "pairs sold" (her net-not-gross rule).
          if (!(Number((((oE.node || {}).totalPriceSet || {}).shopMoney || {}).amount) > 0)) continue;
          const titles = ((oE.node.lineItems || {}).edges || []).map((x) => normPS(x.node.title));
          if (!comps.every((c2) => titles.includes(c2))) continue;
          const ageD = (Date.now() - new Date(oE.node.createdAt).getTime()) / 86400000;
          u30 += 1; if (ageD <= 7) u7 += 1; else if (ageD <= 14) uPrev += 1;
          for (const liE of ((oE.node.lineItems || {}).edges || [])) if (comps.includes(normPS(liE.node.title))) sales30 += Number(((liE.node.discountedTotalSet || {}).shopMoney || {}).amount) || 0;
        }
        if (u30 > 0) {
          const b = byKey[bk];
          b.u7 = u7; b.sales30 = Math.round(sales30); b.wow = uPrev > 0 ? Math.round(((u7 - uPrev) / uPrev) * 100) : (u7 > 0 ? 100 : null);
          // The bundle has no line item of its own, so the per-product pass left
          // its conversion at 0 — credit its paid component-set orders here.
          if (b.sess30 > 0 && b.sales30 > 0) { b.cvr = Math.round((Math.min(u30, b.sess30) / b.sess30) * 1000) / 10; b.cvrCredited = b.cvr > 0; }
          b.lever = (u30 === 1 ? "1 pair sold this month" : u30 + " pairs sold this month") + " — the bundle sells as its components on orders, so these are credited from paired purchases. " + (b.lever || "");
        }
      }
    } catch (eBd) {}
    await kvSet("ops_product_stats", { byKey, storeCvr, at: Date.now() });
    res.json({ ok: true, products: Object.keys(byKey).length, storeCvr });
    return;
  }

  if (op === "ops_preorder_guard" && req.method === "POST") {
    // Pre-order guard v3 — model corrected Aug 26 by the theme session's reply:
    // the "preorder" TAG pins the pre-order button (custom Liquid gate), and the
    // ALLOCATION is available>0 + DENY on the three capped products. available 0
    // under DENY = OFF SALE (the Calcatta incident). Onyx Arched deliberately
    // stays CONTINUE while allocation-less. Read-only toward Shopify, always.
    const okKeyPG = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authPG = okKeyPG ? null : await getAuthEarly(req);
    if (!okKeyPG && !ownerRole(authPG)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const soPG = (await kvGet("shopify_oauth")) || {};
    const stokPG = soPG.accessToken || soPG.token;
    if (!stokPG || !soPG.shop) { res.json({ ok: false, error: "shopify_not_connected" }); return; }
    const CAPPED_PG = { "gid://shopify/Product/8758400090279": "Italian Viola Calcatta Refillable Candle Set", "gid://shopify/Product/11110537592999": "Rosso Levanto Diffuser", "gid://shopify/Product/11147205050535": "Onyx Diffuser" };
    const qPG = `query { products(first: 20, query: "tag:preorder") { edges { node { id title onlineStoreUrl tags variants(first: 5) { edges { node { inventoryPolicy inventoryQuantity } } } } } } }`;
    const rPG = await fetch(`https://${soPG.shop}/admin/api/2025-10/graphql.json`, { method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": stokPG }, body: JSON.stringify({ query: qPG }) });
    const dPG = await rPG.json().catch(() => ({}));
    const prodsPG = (((dPG.data || {}).products || {}).edges || []).map((e) => e.node);
    const alerts = [];
    const stPG = (await kvGet("ops_preorder_guard_state")) || { avail: {}, tags: {} };
    const seenIds = new Set(prodsPG.map((pp) => pp.id));
    for (const [pid, ttl] of Object.entries(CAPPED_PG)) {
      if (!seenIds.has(pid)) alerts.push("• " + ttl + " — the preorder TAG is GONE (product no longer matches tag:preorder): the pre-order button is off. Someone replaced the tag list.");
    }
    if ((stPG.known || []).length) { for (const ttl of stPG.known) { if (!prodsPG.some((pp) => pp.title === ttl) && !Object.values(CAPPED_PG).includes(ttl)) alerts.push("• " + ttl + " — dropped out of the preorder set (tag removed?)."); } }
    for (const pp of prodsPG) {
      const avail = (pp.variants.edges || []).reduce((a, v) => a + (Number(v.node.inventoryQuantity) || 0), 0);
      const isCapped = !!CAPPED_PG[pp.id];
      if (isCapped) {
        const anyNotDeny = (pp.variants.edges || []).some((v) => v.node.inventoryPolicy !== "DENY");
        if (anyNotDeny) alerts.push("• " + pp.title + " — policy is not DENY: the pre-order allocation is uncapped.");
        if (avail <= 0) alerts.push("• " + pp.title + " — available is " + avail + ": under DENY this takes the product OFF SALE (allocation zeroed). It should hold the deliberate allocation (> 0).");
        else if (pp.onlineStoreUrl) {
          try {
            const pj = await (await fetch(pp.onlineStoreUrl.replace(/\?.*$/, "") + ".js", { headers: { "User-Agent": "Mozilla/5.0" } })).json();
            if (pj && pj.available === false) alerts.push("• " + pp.title + " — storefront reports NOT purchasable despite allocation " + avail + " (stale cache or inventory overwrite).");
          } catch (ePg) {}
        }
      }
      const key = pp.title;
      // sales draw the allocation DOWN — that is normal and stays quiet.
      // an INCREASE on a protected product means someone wrote stock to it.
      if (key in stPG.avail && avail > stPG.avail[key]) alerts.push("• " + pp.title + " — available INCREASED " + stPG.avail[key] + " → " + avail + ". Nobody should be writing stock to a pre-order product — check who did.");
      const tagsNow = (pp.tags || []).slice().sort().join(", ");
      if (key in stPG.tags && stPG.tags[key] !== tagsNow) alerts.push("• " + pp.title + " — TAGS CHANGED: [" + stPG.tags[key] + "] → [" + tagsNow + "].");
      stPG.avail[key] = avail; stPG.tags[key] = tagsNow;
    }
    stPG.known = prodsPG.map((pp) => pp.title);
    await kvSet("ops_preorder_guard_state", stPG);
    const rawPG = await kvGet("lavalle_data"); const blobPG = Array.isArray(rawPG) ? rawPG[0] : rawPG;
    const bdPG = blobPG && blobPG.boards && blobPG.boards["rh-operations"];
    if (bdPG) {
      const invPG = bdPG.lists.find((l) => /^inventory$/i.test((l.name || "").trim()));
      let guardCard = bdPG.cards.find((cg) => /^⚠ pre-order guard/i.test(cg.name || ""));
      if (alerts.length && invPG) {
        if (!guardCard) { guardCard = { id: "c" + Math.random().toString(36).slice(2, 10), listId: invPG.id, name: "", labels: [{ n: "Priority", c: "#1A1A1A" }], members: [], attachments: [], links: [], done: false }; const ix = bdPG.cards.findIndex((cg) => cg.listId === invPG.id); if (ix >= 0) bdPG.cards.splice(ix, 0, guardCard); else bdPG.cards.push(guardCard); }
        guardCard.name = "⚠ Pre-order guard — " + alerts.length + " issue" + (alerts.length === 1 ? "" : "s");
        guardCard.desc = "Checked every 15 minutes. Pre-order model: the preorder TAG pins the button; allocation = available (> 0) + DENY on the capped three; Onyx Arched stays CONTINUE while allocation-less.\n\n" + alerts.join("\n") + "\n\n(This card clears itself when everything is healthy.)";
        await kvSet("lavalle_data", blobPG);
      } else if (guardCard) {
        bdPG.cards = bdPG.cards.filter((cg) => cg !== guardCard);
        await kvSet("lavalle_data", blobPG);
      }
    }
    res.json({ ok: true, protected: prodsPG.length, alerts });
    return;
  }

  // ── The Fold strategy brain (her rules, Oct 5 2026) ───────────────────────
  // One unit of work per pinger tick, in this order:
  //  1. THEMES — one per cycle (posts 5-21 = October, 22-42 = November…), 1-2
  //     sentences drawn from the live site's products, the channel audit and
  //     current quiet-luxury direction. Regenerates when the audit changes, so
  //     late-October findings reshape November before its posts run.
  //  2. CAPTIONS — every dated post with a cover gets a 1-2 sentence caption +
  //     exactly 2 hashtags from the Hashtags card. Hand-written captions are
  //     never touched: only empty ones, or ones still exactly as this op wrote
  //     them, refresh when the audit moves.
  //  3. BUILDS — a cycle whose theme or captions changed gets its Strategy
  //     Outline rebuilt (upcoming cycle first, current cycle last so it tops
  //     the column). Both outlines sit in Strategy Outline, one card each.
  // ── Cadence card (her rule, Nov 12 2026) ─────────────────────────────────
  // "somewhere under the strategy outline column the schedule so that we know
  // how many posts per month, how many Courtney and how many Kiabeth and what
  // days of the week." Reads the board's own dated cards, so it can never
  // disagree with the schedule the way a hand-written note would — and a
  // re-date is reflected on the next tick. The card's NAME carries no month,
  // so the date-driven month tabs show it on every tab.
  if (op === "fold_cadence_card" && req.method === "POST") {
    const okKeyCD = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authCD = okKeyCD ? null : await getAuthEarly(req);
    if (!okKeyCD && !ownerRole(authCD)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const rawCD = await kvGet("lavalle_data"); const blobCD = Array.isArray(rawCD) ? rawCD[0] : rawCD;
    const bdCD = blobCD && blobCD.boards && blobCD.boards["the-fold"];
    if (!bdCD) { res.json({ ok: false }); return; }
    const MO_CD = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const DW_CD = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const parseCD = (nm) => {
      const m = /^post\s*(\d+)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+([A-Za-z]+)\s+(\d+)/i.exec(nm || "");
      if (!m) return null;
      const mo = MO_CD.findIndex((x) => x.toLowerCase() === m[3].toLowerCase());
      if (mo < 0) return null;
      return { n: +m[1], dw: m[2].toLowerCase(), mo, day: +m[4], yr: mo >= 6 ? 2026 : 2027 };
    };
    const whoCD = (c) => {
      const L = (c.labels || []).map((l) => (typeof l === "string" ? l : (l && l.n)) || "");
      if (L.some((x) => /^courtney$/i.test(x))) return "C";
      if (L.some((x) => /^kiabeth$/i.test(x))) return "K";
      return "?";
    };
    const rows = [];
    for (const c of (bdCD.cards || [])) {
      if (c._deleted) continue;
      const d = parseCD(c.name); if (!d) continue;
      rows.push({ ...d, who: whoCD(c), done: !!c.done });
    }
    rows.sort((a, b) => a.n - b.n);
    const months = new Map();
    for (const r of rows) {
      const k = r.yr + "-" + String(r.mo).padStart(2, "0");
      if (!months.has(k)) months.set(k, { yr: r.yr, mo: r.mo, n: 0, C: 0, K: 0, u: 0, dw: {}, first: r, last: r, done: 0 });
      const M = months.get(k);
      M.n++; M[r.who === "?" ? "u" : r.who]++; M.dw[r.dw] = (M.dw[r.dw] || 0) + 1;
      if (r.done) M.done++;
      if (r.n < M.first.n) M.first = r; if (r.n > M.last.n) M.last = r;
    }
    const DWORD = ["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"];
    const cap = (w) => w[0].toUpperCase() + w.slice(1, 3);
    let body = "THE RULE\n"
      + "Tuesday and Thursday are Courtney's. Friday is Kiabeth's: she cuts the reel, Courtney posts it.\n"
      + "Courtney edits six a month, so the Tuesdays and Thursdays past her six stay dark.\n"
      + "Agreed volume: 21 posts per 2 months, about 10.5 a month, 6 Courtney edits a month.\n\n";
    let tC = 0, tK = 0, tN = 0;
    for (const [, M] of [...months.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      tC += M.C; tK += M.K; tN += M.n;
      const days = DWORD.filter((w) => M.dw[w]).map((w) => cap(w) + " " + M.dw[w]).join(" \u00b7 ");
      body += MO_CD[M.mo] + " " + M.yr + " \u2014 " + M.n + " posts \u00b7 Courtney " + M.C + " \u00b7 Kiabeth " + M.K
        + (M.u ? " \u00b7 unassigned " + M.u : "") + "\n"
        + "   " + days + "\n"
        + "   Post " + M.first.n + " " + MO_CD[M.first.mo].slice(0, 3) + " " + M.first.day
        + " to Post " + M.last.n + " " + MO_CD[M.last.mo].slice(0, 3) + " " + M.last.day
        + (M.done ? " \u00b7 " + M.done + " posted" : "") + "\n\n";
    }
    body += "Across the run: " + tN + " posts \u00b7 Courtney " + tC + " \u00b7 Kiabeth " + tK + "\n"
      + "Dark by design: Thanksgiving, Christmas Eve, Christmas Day, New Year's Day.\n\n"
      + "Built from the dated cards on this board, so it follows every re-date. Rebuilt "
      + new Date().toISOString().slice(0, 10) + ".";
    // ⚠️ An "Approved" / "Ready for review" tag on a post with NO REEL attached
    // reads as "this one is done" when the post asset is still a static .jpg
    // (hers, Nov 12 2026: "you put approved for some of my posts and theres no
    // reel connected its just a static photo"). The checkbox is only ever
    // "Approve caption + hashtags", so the tag was never a claim about the
    // video — but it looks like one. Strip it whenever the post asset is not a
    // Drive video. Mime lookups are cached by file id, so a steady state costs
    // no Drive calls at all.
    const mimeCD = (await kvGet("fold_asset_mime")) || {};
    let mimeDirtyCD = false;
    const tokCD = await googleToken();
    const unflagged = [];
    const patchesCD = [];
    for (const c of (bdCD.cards || [])) {
      if (c._deleted || !parseCD(c.name)) continue;
      const flags = (c.labels || []).filter((l) => /^(approved|ready for review)$/i.test((typeof l === "string" ? l : (l && l.n)) || ""));
      if (!flags.length) continue;
      const aid = (String(c.assetUrl || "").match(/\/file\/d\/([A-Za-z0-9_-]+)/) || [])[1];
      let mime = aid ? mimeCD[aid] : "";
      if (aid && mime === undefined && tokCD) {
        try {
          const mr = await fetch("https://www.googleapis.com/drive/v3/files/" + aid + "?fields=mimeType&supportsAllDrives=true", { headers: { Authorization: "Bearer " + tokCD } });
          mime = mr.ok ? ((await mr.json()).mimeType || "") : "";
          mimeCD[aid] = mime; mimeDirtyCD = true;
        } catch (eM) { mime = ""; }
      }
      if (/^video\//.test(mime || "")) continue; // a real reel is attached — the tag stands
      const keep = (c.labels || []).filter((l) => !/^(approved|ready for review)$/i.test((typeof l === "string" ? l : (l && l.n)) || ""));
      patchesCD.push({ id: c.id, apply: (fc) => { fc.labels = keep; } });
      unflagged.push(parseCD(c.name).n);
    }
    if (mimeDirtyCD) await kvSet("fold_asset_mime", mimeCD);
    if (patchesCD.length) await patchBoardCards("the-fold", patchesCD);

    const sigCD = createHash("sha256").update(body.replace(/Rebuilt \d{4}-\d\d-\d\d\.$/, "")).digest("hex").slice(0, 12);
    const prevCD = (await kvGet("fold_cadence_card_sig")) || null;
    const soCD = (bdCD.lists || []).find((l) => /strategy outline/i.test(l.name || ""));
    if (!soCD) { res.json({ ok: false, error: "no Strategy Outline column" }); return; }
    const NAME_CD = "Cadence \u2014 who posts, how many, which days";
    const existCD = (bdCD.cards || []).find((c) => !c._deleted && c.listId === soCD.id && c.name === NAME_CD);
    if (prevCD === sigCD && existCD) { res.json({ ok: true, did: "idle", unflagged }); return; }
    await patchBoardCards("the-fold",
      existCD ? [{ id: existCD.id, apply: (fc) => { fc.desc = body; fc.listId = soCD.id; } }]
              : (() => { const idCD = "c" + randomBytes(5).toString("hex"); // patchBoardCards keys on p.id FIRST, so an append needs it at top level too
                  return [{ id: idCD, append: { id: idCD, listId: soCD.id, name: NAME_CD, desc: body, labels: [], members: [], attachments: [], links: [], done: false } }]; })());
    await kvSet("fold_cadence_card_sig", sigCD);
    res.json({ ok: true, did: existCD ? "updated" : "created", months: months.size, posts: tN, C: tC, K: tK, unflagged });
    return;
  }

  if (op === "fold_strategy_auto" && req.method === "POST") {
    const okKeyFA = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authFA = okKeyFA ? null : await getAuthEarly(req);
    if (!okKeyFA && !ownerRole(authFA)) { res.status(403).json({ error: "Owner or key only." }); return; }
    if (SBOARD.key !== "the-fold") { res.json({ ok: false, error: "fold only" }); return; }
    const keyFA = process.env.ANTHROPIC_API_KEY;
    if (!keyFA) { res.json({ ok: false, error: "ANTHROPIC_API_KEY not set" }); return; }
    const noDashF = (x) => String(x || "").replace(/\s*[—–]\s*/g, (m, off, str) => (/^[A-Z]/.test(str.slice(off + m.length)) ? ". " : ", ")).replace(/\.\s*\./g, ".").trim();
    const auditFA = (await kvGet("sisters_audit_findings" + SBOARD.kvSuffix)) || null;
    const auditSig = (auditFA && auditFA.sig) || "none";
    const rawFA = await kvGet("lavalle_data"); const blobFA = Array.isArray(rawFA) ? rawFA[0] : rawFA;
    const bdFA = blobFA && blobFA.boards && blobFA.boards["the-fold"];
    if (!bdFA) { res.json({ ok: false }); return; }
    const MONTHS_FA = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const parseFA = (nm) => { const m = /^post\s*(\d+)\s+(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+([A-Za-z]+)\s+(\d+)/i.exec(nm || ""); if (!m) return null; const mo = MONTHS_FA.findIndex((x) => x.toLowerCase() === m[3].toLowerCase()); if (mo < 0) return null; return { n: +m[1], mo, day: +m[4], yr: mo >= 6 ? 2026 : 2027 }; };
    const cycles = [];
    for (const l of bdFA.lists.filter((l) => /^schedule\s*(1\s*[-–]\s*21|22\s*[-–]\s*42)$/i.test((l.name || "").trim()))) {
      const ps = bdFA.cards.filter((c) => !c._deleted && c.listId === l.id).map((c) => ({ card: c, d: parseFA(c.name) })).filter((x) => x.d);
      if (!ps.length) continue;
      ps.sort((a, b) => a.d.n - b.d.n);
      // Title spans the cycle's months (her rule Oct 5: "October – November"),
      // anchored on the first still-undone post — a post that already went out
      // (Post 5's Sep 2) is history and must not drag the span back.
      const first = (ps.find((x) => !x.card.done) || ps[0]).d; const last = ps[ps.length - 1].d;
      const MON3_FA = MONTHS_FA.map((m) => m.slice(0, 3));
      const titleFA = MONTHS_FA[first.mo] + (last.mo !== first.mo ? "-" + MONTHS_FA[last.mo] : "") + " " + last.yr; // plain hyphen: the title survives the no-dash caption sanitiser
      cycles.push({ title: titleFA, dates: MON3_FA[first.mo] + " " + first.day + " – " + MON3_FA[last.mo] + " " + last.day, range: [ps[0].d.n, ps[ps.length - 1].d.n], posts: ps });
    }
    if (!cycles.length) { res.json({ ok: false, error: "no dated cycles" }); return; }
    // live products (cached a day) — the captions and themes speak to what is
    // actually purchasable on thefoldlabel.com
    let prodsFA = (await kvGet("fold_products_cache")) || null;
    if (!prodsFA || Date.now() - (prodsFA.at || 0) > 86400000) {
      try {
        const pj = await (await fetch("https://thefoldlabel.com/products.json?limit=250")).json();
        prodsFA = { at: Date.now(), items: (pj.products || []).map((p) => ({ title: p.title, type: p.product_type || "" })).slice(0, 80) };
        await kvSet("fold_products_cache", prodsFA);
      } catch (ePJ) { prodsFA = prodsFA || { items: [] }; }
    }
    const prodLine = (prodsFA.items || []).map((p) => p.title).join(", ");
    const auditLine = auditFA ? (auditFA.headline ? auditFA.headline + " " : "") + (auditFA.carry || []).join(" ") : "No audit yet.";
    // 1 · themes
    const themesFA = (await kvGet("fold_cycle_themes")) || {};
    for (const cy of cycles) {
      const th = themesFA[cy.title];
      if (th && th.auditSig === auditSig && th.body) continue;
      const promptT = "You set the monthly theme for The Fold (thefoldlabel.com), a quiet-luxury womenswear label. Live products: " + (prodLine || "(catalog unavailable)") + ". Last channel audit: " + auditLine + " Current quiet-luxury direction you know of for " + cy.title + " (textures, palettes, silhouettes trending upward). Write the " + cy.title + " strategy theme: ONE statement, maximum 2 sentences, calm and specific to what we sell. Plain punctuation, never an em dash, no hashtags. Return ONLY JSON: {\"body\":\"the 1-2 sentence theme\"}";
      try {
        const rT = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": keyFA, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 300, messages: [{ role: "user", content: promptT }] }) });
        const jT = await rT.json(); const tT = (jT.content || []).map((c) => c.text || "").join("");
        const mT = tT.match(/\{[\s\S]*\}/);
        if (mT) { themesFA[cy.title] = { body: noDashF(JSON.parse(mT[0]).body).slice(0, 400), auditSig, at: Date.now() }; await kvSet("fold_cycle_themes", themesFA); res.json({ ok: true, did: "theme", cycle: cy.title, body: themesFA[cy.title].body }); return; }
      } catch (eTh) {}
      res.json({ ok: false, did: "theme", cycle: cy.title, error: "theme generation failed, will retry" }); return;
    }
    // 2 · captions
    // Hashtags retired on the Fold account (her call Nov 19 2026) - bank no longer fed to the caption writer.
    const capsFA = (await kvGet("fold_auto_caps")) || { byN: {}, sigByN: {}, seeded: {} };
    capsFA.seeded = capsFA.seeded || {};
    const needsCap = [];
    for (const cy of cycles) for (const p of cy.posts) {
      const c = p.card;
      if (!c.cover || c.done) continue;
      const cur = String(c.desc || "").trim();
      const mine = capsFA.byN[p.d.n];
      // 22-42 were rearranged Oct 5 2026: captions written against the old
      // grid describe the wrong photos, so each gets ONE reseed; after that
      // only empty or still-ours captions ever refresh (hand edits are final).
      const seedCap = cy.range[0] >= 22 && !mine && !capsFA.seeded[p.d.n];
      if (!cur || seedCap || (mine && cur === mine && capsFA.sigByN[p.d.n] !== auditSig)) needsCap.push({ n: p.d.n, cy, card: c, seed: seedCap });
    }
    if (needsCap.length) {
      const batch = needsCap.slice(0, 6);
      const JimpF = (await import("jimp")).default;
      const contentFA = [];
      for (const b of batch) {
        try {
          const u = /^https?:/.test(b.card.cover) ? b.card.cover : APP_ORIGIN + b.card.cover;
          const rb = await fetch(u); if (!rb.ok) continue;
          const im = await JimpF.read(Buffer.from(await rb.arrayBuffer()));
          im.resize(280, JimpF.AUTO); im.quality(70);
          contentFA.push({ type: "text", text: "Post " + b.n + " (" + (b.card.name || "") + "):" });
          contentFA.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: (await im.getBufferAsync(JimpF.MIME_JPEG)).toString("base64") } });
        } catch (eIm) {}
      }
      if (contentFA.length) {
        contentFA.push({ type: "text", text: "You write Instagram captions for The Fold (thefoldlabel.com), quiet-luxury womenswear. Live products: " + (prodLine || "(catalog unavailable)") + ". This cycle's theme: " + ((themesFA[batch[0].cy.title] || {}).body || "") + ". Audit notes: " + auditLine + "\n\nFor each post photo above: a caption of MAXIMUM 2 short sentences in the brand's calm register, naming the live product when the photo clearly shows one; plain punctuation, never an em dash, no emojis, no hashtags anywhere, no tags. Hashtags are not used on this account. Return ONLY JSON: {\"posts\":[{\"n\":22,\"caption\":\"…\"}]}" });
        try {
          const rC = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": keyFA, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1200, messages: [{ role: "user", content: contentFA }] }) });
          const jC = await rC.json(); const tC = (jC.content || []).map((c) => c.text || "").join("");
          const mC = tC.match(/\{[\s\S]*\}/);
          if (mC) {
            const outC = JSON.parse(mC[0]);
            const patchesFA = [];
            for (const pc of (outC.posts || [])) {
              const hit = batch.find((b) => b.n === Number(pc.n)); if (!hit || !pc.caption || isCourtneyCard(hit.card)) continue;
              const cap = noDashF(pc.caption).slice(0, 300);
              capsFA.byN[hit.n] = cap; capsFA.sigByN[hit.n] = auditSig; capsFA.seeded[hit.n] = 1;
              patchesFA.push({ id: hit.card.id, apply: (fc) => { fc.desc = cap; } });
            }
            // guard: only write onto cards whose desc is still empty or still ours
            const freshRaw = await kvGet("lavalle_data"); const freshBlob = Array.isArray(freshRaw) ? freshRaw[0] : freshRaw;
            const freshBd = freshBlob && freshBlob.boards && freshBlob.boards["the-fold"];
            const writable = new Set();
            for (const b of batch) { const fcd = freshBd && freshBd.cards.find((c) => c.id === b.card.id); const cur = String((fcd && fcd.desc) || "").trim(); if (!cur || cur === String(b.card.desc || "").trim() || b.seed) writable.add(b.card.id); }
            await patchBoardCards("the-fold", patchesFA.filter((p) => writable.has(p.id)));
            await kvSet("fold_auto_caps", capsFA);
            res.json({ ok: true, did: "captions", wrote: patchesFA.filter((p) => writable.has(p.id)).length, remaining: needsCap.length - batch.length });
            return;
          }
        } catch (eCp) {}
        res.json({ ok: false, did: "captions", error: "caption pass failed, will retry" }); return;
      }
    }
    // 3 · builds — upcoming cycles first, current last so it tops the column
    const stFA = (await kvGet("fold_strategy_auto_state")) || { builds: {} };
    const todayFA = new Date(); const todayUTC = Date.UTC(todayFA.getUTCFullYear(), todayFA.getUTCMonth(), todayFA.getUTCDate());
    const curIdx = cycles.findIndex((cy) => cy.posts.some((p) => !p.card.done && Date.UTC(p.d.yr, p.d.mo, p.d.day) >= todayUTC));
    const ordered = [...cycles.filter((_, i) => i !== curIdx), ...(curIdx >= 0 ? [cycles[curIdx]] : [])];
    for (const cy of ordered) {
      const capsOf = cy.posts.map((p) => String(p.card.name || "") + "|" + String(p.card.desc || "") + "|" + String(p.card.tags || "")).join("~");
      const bSig = createHash("sha256").update(JSON.stringify([themesFA[cy.title] && themesFA[cy.title].body, capsOf, cy.range])).digest("hex").slice(0, 12);
      const haveCardFA = bdFA.cards.some((c) => !c._deleted && (c.name || "").startsWith("Strategy Outline — " + cy.title));
      if (stFA.builds[cy.title] === bSig && haveCardFA) continue; // state says built AND the card is really there
      await kvSet("sisters_strategy_theme_tf", { title: cy.title, body: (themesFA[cy.title] || {}).body || "", range: cy.range, dates: cy.dates, at: Date.now() });
      try { const acFA = new AbortController(); setTimeout(() => acFA.abort(), 25000); await fetch(APP_ORIGIN + "/api/data?op=sisters_strategy_pdf&board=the-fold", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ force: true }), signal: acFA.signal }).catch(() => {}); } catch (eBd) {}
      stFA.builds[cy.title] = bSig;
      await kvSet("fold_strategy_auto_state", stFA);
      res.json({ ok: true, did: "build", cycle: cy.title }); return;
    }
    // 4 · once an auto outline exists the old hand card retires
    const autoCard = bdFA.cards.find((c) => !c._deleted && /^strategy outline — /i.test(c.name || ""));
    const mayCard = bdFA.cards.find((c) => !c._deleted && /^may strategy outline$/i.test((c.name || "").trim()));
    if (autoCard && mayCard) {
      await patchBoardCards("the-fold", [{ id: mayCard.id, apply: (fc) => { fc._deleted = true; fc._removedAt = Date.now(); } }]);
      res.json({ ok: true, did: "retired May Strategy Outline" }); return;
    }
    res.json({ ok: true, did: "idle", cycles: cycles.map((c) => c.title + " [" + c.range + "]") });
    return;
  }
  // ── Channel audit card (her rule, Oct 5 2026) ─────────────────────────────
  // The "Audit" card under Strategy Outline refreshes itself with the brand's
  // channel findings over the trailing 30 days — Instagram now, TikTok too the
  // moment that account is connected — so next month's Strategy Outline is
  // drawn from real performance, not memory. Board-generic; the pinger runs it
  // for The Fold (@thefoldlabel).
  if (op === "sisters_audit_card" && req.method === "POST") {
    const okKeyAU = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authAU = okKeyAU ? null : await getAuthEarly(req);
    if (!okKeyAU && !ownerRole(authAU)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const stAU = (await kvGet("sisters_audit_state" + SBOARD.kvSuffix)) || {};
    if (!(req.body || {}).force && Date.now() - (stAU.at || 0) < 3 * 86400000) { res.json({ ok: true, skipped: true, nextIn: Math.round((3 * 86400000 - (Date.now() - stAU.at)) / 3600000) + "h" }); return; }
    // window: the trailing month, stretched back to the 1st of the PREVIOUS
    // calendar month when the feed has gone quiet — "September findings for
    // the October outline" works even when nothing posted in 30 days.
    const nowAUd = new Date();
    const prevMoStartAU = Date.UTC(nowAUd.getUTCFullYear(), nowAUd.getUTCMonth() - 1, 1);
    const sinceAU = Math.min(Date.now() - 32 * 86400000, prevMoStartAU);
    const rowsAU = []; let igNote = null, sawIg = false;
    const baseAU = "https://graph.instagram.com/v23.0";
    let followersAU = null;
    for (const t of Object.values(igAccounts(await kvGet("instagram_oauth")))) {
      if (!SBOARD.igMatch.test(t.username || "")) continue;
      sawIg = true;
      try {
        try { const profAU = await (await fetch(`${baseAU}/me?fields=followers_count&access_token=${encodeURIComponent(t.access_token)}`)).json(); if (profAU && profAU.followers_count != null) followersAU = profAU.followers_count; } catch (ePF) {}
        const media = await (await fetch(`${baseAU}/me/media?fields=id,caption,media_type,media_product_type,like_count,comments_count,timestamp,permalink&limit=40&access_token=${encodeURIComponent(t.access_token)}`)).json();
        if (media.error) igNote = "Instagram connection for @" + (t.username || "this account") + " needs reconnecting (Settings → Instagram): " + String(media.error.message || media.error.type || "token error").slice(0, 120);
        for (const m of (media.data || [])) {
          if (m.timestamp && Date.parse(m.timestamp) < sinceAU) continue;
          let saved = null, reach = null;
          try { const d = await (await fetch(`${baseAU}/${m.id}/insights?metric=saved,reach&access_token=${encodeURIComponent(t.access_token)}`)).json(); (d.data || []).forEach((x) => { if (x.name === "saved") saved = x.values?.[0]?.value ?? null; if (x.name === "reach") reach = x.values?.[0]?.value ?? null; }); } catch (e0) {}
          rowsAU.push({ ch: "IG", kind: m.media_product_type === "REELS" || m.media_type === "VIDEO" ? "Reel" : m.media_type === "CAROUSEL_ALBUM" ? "Carousel" : "Static", caption: (m.caption || "").replace(/#[\wÀ-ɏ]+/g, "").slice(0, 140), likes: m.like_count || 0, comments: m.comments_count || 0, saved, reach, url: m.permalink || null, at: m.timestamp });
        }
      } catch (eIG) { igNote = igNote || "Instagram read failed — will retry."; }
    }
    if (!sawIg) igNote = "No Instagram account matching this board is connected yet (Settings → Instagram).";
    // TikTok: read-only video list — works as soon as the brand account is
    // connected (posting stays a Studio hand-off; the read scope is separate).
    let ttNote = null;
    const ttAcct = Object.values(tiktokAccounts(await kvGet("tiktok_oauth"))).find((t) => SBOARD.igMatch.test(t.display_name || ""));
    if (ttAcct) {
      try {
        const vr = await (await fetch("https://open.tiktokapis.com/v2/video/list/?fields=id,title,create_time,like_count,comment_count,share_count,view_count", { method: "POST", headers: { Authorization: "Bearer " + ttAcct.access_token, "Content-Type": "application/json" }, body: JSON.stringify({ max_count: 20 }) })).json();
        const vids = ((vr.data || {}).videos || []).filter((v) => !v.create_time || v.create_time * 1000 >= sinceAU);
        for (const v of vids) rowsAU.push({ ch: "TT", kind: "TikTok", caption: (v.title || "").replace(/#[\wÀ-ɏ]+/g, "").slice(0, 140), likes: v.like_count || 0, comments: v.comment_count || 0, saved: v.share_count || null, reach: v.view_count || null, url: null, at: v.create_time ? new Date(v.create_time * 1000).toISOString() : null });
        if (!vids.length && vr.error && vr.error.code && vr.error.code !== "ok") ttNote = "TikTok connected but the video read was refused (" + vr.error.code + ").";
      } catch (eTT) { ttNote = "TikTok read failed — will retry."; }
    } else ttNote = "TikTok not connected for this account yet. Connect it under Settings → TikTok and these numbers fold in on the next pass.";
    const scoreAU = (r) => (r.saved || 0) * 3 + r.likes + r.comments * 2;
    rowsAU.sort((a, b) => scoreAU(b) - scoreAU(a));
    let findingsAU = null;
    const keyAU = process.env.ANTHROPIC_API_KEY;
    if (keyAU && rowsAU.length) {
      try {
        const promptAU = "You are auditing last month's social performance for " + SBOARD.themeLabelBrand + ". Posts from the trailing 30 days, best first (score = saves*3 + likes + comments*2):\n" + rowsAU.slice(0, 30).map((r, i) => `${i + 1}) [${r.ch} ${r.kind}] likes ${r.likes}, comments ${r.comments}, ${r.ch === "TT" ? "shares" : "saved"} ${r.saved ?? "?"}, ${r.ch === "TT" ? "views" : "reach"} ${r.reach ?? "?"}: ${r.caption || "(no caption)"}`).join("\n") + "\n\nWrite the month's audit. SHORT lines, nothing over ~15 words, plain punctuation, never an em dash. Return ONLY JSON: {\"headline\":\"one line on the month\",\"findings\":[\"4-6 short findings with numbers\"],\"carry\":[\"3-4 short directives to carry into next month's content\"],\"formatMix\":\"one line on reels vs carousels vs statics\"}";
        const rA = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": keyAU, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 700, messages: [{ role: "user", content: promptAU }] }) });
        const jA = await rA.json(); const tA = (jA.content || []).map((c) => c.text || "").join("");
        const mA = tA.match(/\{[\s\S]*\}/); if (mA) findingsAU = JSON.parse(mA[0]);
      } catch (eAN) {}
    }
    const sigAU = createHash("sha256").update(JSON.stringify(findingsAU || rowsAU.slice(0, 10))).digest("hex").slice(0, 12);
    const fmtD = (d) => d.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    const windowAU = fmtD(new Date(sinceAU)) + " – " + fmtD(new Date());
    const igCount = rowsAU.filter((r) => r.ch === "IG").length, ttCount = rowsAU.filter((r) => r.ch === "TT").length;
    const top3 = rowsAU.slice(0, 3).filter((r) => r.url).map((r, i) => (i + 1) + ". " + (r.caption || r.kind).slice(0, 60) + " — " + r.url);
    const descAU = "Findings · " + windowAU + " (refreshes every 3 days; next month's Strategy Outline is drawn from this)\n" +
      "Read: " + igCount + " Instagram posts" + (ttCount ? " + " + ttCount + " TikToks" : "") + "." + (igNote ? " ⚠ " + igNote : "") + (ttNote ? " " + ttNote : "") + "\n\n" +
      (findingsAU ? (findingsAU.headline ? findingsAU.headline + "\n\n" : "") +
        (findingsAU.findings || []).map((x) => "• " + x).join("\n") +
        ((findingsAU.carry || []).length ? "\n\nCarry into next month:\n" + findingsAU.carry.map((x) => "• " + x).join("\n") : "") +
        (findingsAU.formatMix ? "\n\nFormat mix: " + findingsAU.formatMix : "")
        : "No findings could be drawn yet" + (rowsAU.length ? " (analysis unavailable this pass)." : " — no posts returned for the window.")) +
      (top3.length ? "\n\nTop posts:\n" + top3.join("\n") : "");
    await kvSet("sisters_audit_findings" + SBOARD.kvSuffix, { at: Date.now(), sig: sigAU, window: windowAU, headline: findingsAU && findingsAU.headline, findings: (findingsAU && findingsAU.findings) || [], carry: (findingsAU && findingsAU.carry) || [], formatMix: findingsAU && findingsAU.formatMix, top: rowsAU.slice(0, 8).map((r) => ({ ch: r.ch, kind: r.kind, caption: r.caption, likes: r.likes, comments: r.comments })) });
    await patchBoardCards(SBOARD.key, [], (blobAU, bdAU) => {
      const soAU = bdAU.lists.find((l) => /strategy outline/i.test(l.name || "")) || bdAU.lists[0];
      let ac = bdAU.cards.find((c) => !c._deleted && /audit/i.test(c.name || "") && !/^post\b/i.test(c.name || ""));
      if (!ac) { ac = { id: "c" + Math.random().toString(36).slice(2, 10), listId: soAU.id, name: "", labels: [], members: [], attachments: [], links: [], done: false }; bdAU.cards.push(ac); }
      ac.name = "Audit — channels (auto)";
      ac.desc = descAU;
    });
    // Analytics feed (her ask Oct 5 2026): a growth point per audit day and a
    // per-month pack (findings + top reels/carousels/TikToks) — the Analytics
    // tab reads these, and next month's Strategy Outline is drawn from them.
    try {
      const dayAU = new Date().toISOString().slice(0, 10);
      const gKeyAU = "sisters_growth" + SBOARD.kvSuffix;
      const gSerAU = (await kvGet(gKeyAU)) || [];
      const avgEngAU = rowsAU.length ? Math.round(rowsAU.reduce((a, r) => a + scoreAU(r), 0) / rowsAU.length) : null;
      if (!gSerAU.some((p) => p.d === dayAU)) { gSerAU.push({ d: dayAU, followers: followersAU, avgEng: avgEngAU, posts: rowsAU.length }); await kvSet(gKeyAU, gSerAU.slice(-240)); }
      const moKeyAU = new Date().toISOString().slice(0, 7);
      const hKeyAU = "sisters_audit_history" + SBOARD.kvSuffix;
      const histAU = (await kvGet(hKeyAU)) || {};
      const packAU = (r) => ({ kind: r.kind, caption: r.caption, likes: r.likes, comments: r.comments, saved: r.saved, reach: r.reach, url: r.url, at: r.at });
      histAU[moKeyAU] = {
        at: Date.now(), window: windowAU, followers: followersAU,
        headline: (findingsAU && findingsAU.headline) || null, findings: (findingsAU && findingsAU.findings) || [], carry: (findingsAU && findingsAU.carry) || [], formatMix: (findingsAU && findingsAU.formatMix) || null,
        topReels: rowsAU.filter((r) => r.ch === "IG" && r.kind === "Reel").slice(0, 5).map(packAU),
        topCarousels: rowsAU.filter((r) => r.ch === "IG" && r.kind === "Carousel").slice(0, 5).map(packAU),
        topStatics: rowsAU.filter((r) => r.ch === "IG" && r.kind === "Static").slice(0, 5).map(packAU),
        topTikTok: rowsAU.filter((r) => r.ch === "TT").slice(0, 5).map(packAU),
      };
      await kvSet(hKeyAU, histAU);
    } catch (eHX) {}
    await kvSet("sisters_audit_state" + SBOARD.kvSuffix, { at: Date.now(), sig: sigAU });
    res.json({ ok: true, ig: igCount, tiktok: ttCount, igNote, ttNote, followers: followersAU, sig: sigAU });
    return;
  }
  // ── Analytics dive (her ask, Oct 5 2026) — one GET for the Analytics tab:
  // month packs from the audit history, the growth series, live connection
  // notes. TikTok renders on top, Instagram below; all of it feeds the next
  // Strategy Outline.
  if (op === "sisters_analytics" && req.method === "GET") {
    const authAN = await getAuthEarly(req);
    if (!ownerRole(authAN)) { res.status(403).json({ error: "Analytics are only available to the owner." }); return; }
    const histAN = (await kvGet("sisters_audit_history" + SBOARD.kvSuffix)) || {};
    const growthAN = (await kvGet("sisters_growth" + SBOARD.kvSuffix)) || [];
    const monthsAN = Object.keys(histAN).sort();
    const qMo = String(req.query.month || "");
    const mSelAN = histAN[qMo] ? qMo : monthsAN[monthsAN.length - 1] || null;
    let igNoteAN = null, handleAN = null;
    const igAN = Object.values(igAccounts(await kvGet("instagram_oauth"))).find((t) => SBOARD.igMatch.test(t.username || ""));
    if (!igAN) igNoteAN = "No Instagram account is connected for this brand yet (Settings → Instagram).";
    else {
      handleAN = igAN.username || null;
      try { const pAN = await (await fetch(`https://graph.instagram.com/v23.0/me?fields=username,followers_count&access_token=${encodeURIComponent(igAN.access_token)}`)).json(); if (pAN && pAN.error) igNoteAN = "Instagram needs reconnecting (Settings → Instagram) — " + String(pAN.error.message || pAN.error.type || "token error").slice(0, 140); } catch (eAN) { igNoteAN = "Instagram is unreachable right now — numbers below are from the last audit."; }
    }
    const ttAN = Object.values(tiktokAccounts(await kvGet("tiktok_oauth"))).find((t) => SBOARD.igMatch.test(t.display_name || ""));
    const ttNoteAN = ttAN ? null : "TikTok isn't connected for this brand yet. Connect it under Settings → TikTok and this section fills in on the next audit pass (posting stays a TikTok Studio hand-off).";
    res.json({ months: monthsAN, month: mSelAN, data: mSelAN ? histAN[mSelAN] : null, growth: growthAN, igNote: igNoteAN, ttNote: ttNoteAN, handle: handleAN });
    return;
  }
  // ── Monthly strategy trigger (her ask, Oct 21 2026) ───────────────────────
  // The moment a month's grid exists — a month-tagged "Schedule 1-21 · <Mon>
  // (proposal)" list whose 21 posts all carry covers — the channel audit runs
  // (the market research: Instagram + TikTok), the month's brand strategy
  // writes itself from those findings, Sarah is tagged on the card and pinged
  // in Slack, and from then on every comment she leaves on the card is
  // implemented into the strategy and answered with a "Completed" comment.
  if (op === "sisters_strategy_trigger" && req.method === "POST") {
    const okKeyST = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authST = okKeyST ? null : await getAuthEarly(req);
    if (!okKeyST && !ownerRole(authST)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const rawST = await kvGet("lavalle_data");
    const blobST = Array.isArray(rawST) ? rawST[0] : rawST;
    const bdST = blobST && blobST.boards && blobST.boards["lavalle-sisters"];
    if (!bdST) { res.json({ ok: false, error: "no board" }); return; }
    const stST = (await kvGet("sisters_strategy_trigger_state")) || {};
    const MONST = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    let firedST = false, monthST = null, adoptedST = false;
    const propST = bdST.lists.find((l) => /^schedule\s*1\s*[-–]\s*21\b\s*\S/i.test((l.name || "").trim()));
    if (propST && propST.month) {
      const postsST = bdST.cards.filter((c) => !c._deleted && c.listId === propST.id && /^post\s*\d+/i.test(c.name || ""));
      const readyST = postsST.length >= 21 && postsST.every((c) => c.cover);
      const nowST = new Date();
      const miST = MONST.indexOf(propST.month);
      const yrST = miST >= 0 && miST < nowST.getMonth() - 1 ? nowST.getFullYear() + 1 : nowST.getFullYear();
      monthST = propST.month + " " + yrST;
      const sigST = propST.id + "|" + monthST;
      if (readyST && stST.sig !== sigST) {
        const cardNameRx = new RegExp("^" + propST.month + " Strategy\\b", "i");
        const haveST = bdST.cards.find((c) => !c._deleted && cardNameRx.test(c.name || ""));
        if (haveST) {
          // the month's strategy was already written by hand — adopt it:
          // make sure Sarah is on it and the comment-loop footer is there,
          // but never overwrite the text and never re-ping Slack.
          await patchBoardCards("lavalle-sisters", [], (blb, bd2) => {
            const c2 = bd2.cards.find((x) => !x._deleted && cardNameRx.test(x.name || ""));
            if (!c2) return;
          });
          adoptedST = true;
        } else {
          // 1) market research — run the channel audit now (3-day throttle bypassed)
          try { const acST = new AbortController(); setTimeout(() => acST.abort(), 50000); await fetch(APP_ORIGIN + "/api/data?op=sisters_audit_card", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ force: true }), signal: acST.signal }).catch(() => {}); } catch (e1) {}
          const audST = (await kvGet("sisters_audit_findings")) || {};
          // 2) strategy from the findings
          const nFtc = postsST.filter((c) => (c.labels || []).some((l) => /ftc/i.test(typeof l === "string" ? l : (l && l.n) || ""))).length;
          const nCourt = postsST.filter((c) => (c.labels || []).some((l) => /courtney/i.test(typeof l === "string" ? l : (l && l.n) || ""))).length;
          let themeST = null, playsST = null, focusST = null, cliffST = null;
          const keyST = process.env.ANTHROPIC_API_KEY;
          if (keyST) {
            try {
              // Her note Nov 20 2026: the strategy "never clearly outlines what we
              // should focus on for coming month and actionable steps really.. it
              // just gives negatives". So: one focus, then concrete actions, and
              // the evidence LAST. Plus cliff notes a teammate can read at a glance.
              const pST = "You are writing the coming cycle's social strategy for the Lavalle Sisters page (Instagram + TikTok, two sisters behind The Fold and Lavalle Haus). Channel audit of the trailing month:\nHeadline: " + (audST.headline || "") + "\nFindings:\n" + (audST.findings || []).map((x) => "- " + x).join("\n") + "\nCarry:\n" + (audST.carry || []).map((x) => "- " + x).join("\n") + "\nFormat mix: " + (audST.formatMix || "") + "\n\nThe cycle's grid is locked: 21 posts, " + nFtc + " face-to-camera reels, " + nCourt + " Courtney fashion reels, the rest b-roll reels.\n\nWrite it FORWARD, not as a post-mortem. Name the one thing to focus on and the steps that get there. Do not open with what went wrong; the evidence is the reason for an action, never the point. Every action must be something a person can actually do to one of these 21 posts this cycle, specific enough to act on without asking a question, and must carry the number from the findings that justifies it. Plain punctuation, no em dashes.\n\nReturn ONLY JSON: {\"focus\":\"one sentence, the single thing this cycle is for\",\"theme\":\"1-2 sentences, the creative read of that focus\",\"plays\":[\"5-6 actions, each starting with a verb, each naming its number\"],\"cliff\":[{\"n\":\"the instruction, max 12 words, plain words\",\"w\":\"one sentence under it: WHY this, or a concrete example of what would convert. Name the real product, caption or number where you can. Never restate the line above.\"}]}";
              const rST = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": keyST, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 700, messages: [{ role: "user", content: pST }] }) });
              const jST = await rST.json(); const tST = (jST.content || []).map((c) => c.text || "").join("");
              const mST = tST.match(/\{[\s\S]*\}/); if (mST) { const o = JSON.parse(mST[0]); themeST = o.theme; playsST = o.plays; focusST = o.focus; cliffST = Array.isArray(o.cliff) ? o.cliff.slice(0, 6).map((x) => (typeof x === "string" ? { n: x.slice(0, 120), w: "" } : { n: String((x && x.n) || "").slice(0, 120), w: String((x && x.w) || "").slice(0, 260) })) : null; }
            } catch (e2) {}
          }
          if (!themeST) themeST = "Carry what worked: " + ((audST.carry || []).slice(0, 2).join(" ") || "reels first, sister story forward.");
          // staged, not live (Oct 21 2026): the live theme titles the CURRENT
          // cycle's Strategy Outline — it flips at promotion, not before.
          await kvSet("sisters_strategy_theme_next", { title: monthST, body: themeST, at: Date.now() });
          const descST = [
            focusST ? "FOCUS THIS CYCLE\n" + focusST : "",
            (playsST || []).length ? "\nDO THIS\n" + playsST.map((x, i) => (i + 1) + ". " + x).join("\n") : ((audST.carry || []).length ? "\nDO THIS\n" + audST.carry.map((x, i) => (i + 1) + ". " + x).join("\n") : ""),
            "\nTHE READ\n" + themeST,
            (audST.findings || []).length ? "\nWHY, FROM THE NUMBERS\n" + audST.findings.map((x) => "• " + x).join("\n") : "",
            "\nBuilt from the " + (audST.window || "trailing 30 day") + " channel audit the moment the " + propST.month + " grid was completed.",
          ].filter(Boolean).join("\n");
          await patchBoardCards("lavalle-sisters", [], (blb, bd2) => {
            // the strategy card lives under ITS month's tab (her note Oct 21 2026):
            // the month-tagged Grid and Contributions list first, any list tagged
            // with that month next, Strategy Outline only as a last resort.
            const soST = bd2.lists.find((l) => l.month === propST.month && /grid and contributions/i.test(l.name || ""))
              || bd2.lists.find((l) => l.month === propST.month && !/schedule/i.test(l.name || ""))
              || bd2.lists.find((l) => /strategy outline/i.test(l.name || "")) || bd2.lists[0];
            bd2.cards.unshift({ id: "c" + Math.random().toString(36).slice(2, 10), listId: soST.id, name: propST.month + " Strategy", desc: descST, cliff: cliffST || null, labels: [], members: [], attachments: [], links: [], comments: [], done: false });
          });
          // Slack ping to Sarah retired Nov 19 2026 — she is off this board.
        }
        stST.sig = sigST; stST.firedAt = Date.now();
        firedST = true;
      }
      // HER RULE (Oct 24 2026): "the second the grid is locked in, the strategy
      // deck for that month should also be updated". The month's own Strategy
      // Outline deck (pages + PDF + Drive) builds as soon as all 21 covers are
      // in, and rebuilds whenever a cover or caption changes after that — the
      // PDF op is idempotent against its own signature, so this stays cheap.
      if (readyST && process.env.PUBLISH_KEY) {
        try {
          const acND = new AbortController(); setTimeout(() => acND.abort(), 25000);
          await fetch(APP_ORIGIN + "/api/data?op=sisters_strategy_pdf", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ next: true }), signal: acND.signal }).catch(() => {});
        } catch (eND) {}
      }
    }
    // Comment loop: every pass, implement any new Sarah comment on a strategy
    // card and answer it with a Completed comment (capped at 3 per pass).
    const doneCm = stST.comments || {};
    let processedCm = 0;
    // Sarah came off this board Nov 19 2026 — no card carries her any more, so
    // the comment-implementation loop below has nothing to read.
    const stratCards = [];
    for (const cST of stratCards) {
      for (const cm of (cST.comments || [])) {
        if (processedCm >= 3) break;
        if (cm.sys || !cm.id || doneCm[cm.id]) continue;
        if (!/sarah/i.test(cm.by || "")) continue;
        const keyCm = process.env.ANTHROPIC_API_KEY;
        if (!keyCm) break;
        try {
          const pCm = "This is a social strategy card. Current text:\n---\n" + (cST.desc || "") + "\n---\nSarah (the social manager) commented: \"" + String(cm.text || "").slice(0, 600) + "\"\nRewrite the card text implementing her feedback. Keep the structure and short lines, plain punctuation, never an em dash, keep the final Sarah comment-loop note. Return ONLY JSON: {\"desc\":\"full revised card text\",\"summary\":\"one short line saying what changed\"}";
          const rCm = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": keyCm, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1400, messages: [{ role: "user", content: pCm }] }) });
          const jCm = await rCm.json(); const tCm = (jCm.content || []).map((c) => c.text || "").join("");
          const mCm = tCm.match(/\{[\s\S]*\}/);
          if (mCm) {
            const oCm = JSON.parse(mCm[0]);
            if (oCm.desc) {
              await patchBoardCards("lavalle-sisters", [], (blb, bd2) => {
                const c2 = bd2.cards.find((x) => x.id === cST.id);
                if (!c2) return;
                c2.desc = String(oCm.desc);
                c2.comments = [...(c2.comments || []), { id: "c" + Math.random().toString(36).slice(2, 10), by: "Lavalle Haus OS", text: "Completed: " + String(oCm.summary || "your feedback is in"), at: new Date().toISOString(), sys: true }];
              });
              doneCm[cm.id] = true;
              processedCm++;
            }
          }
        } catch (e4) {}
      }
    }
    stST.comments = doneCm;
    await kvSet("sisters_strategy_trigger_state", stST);
    res.json({ ok: true, fired: firedST, adopted: adoptedST, month: monthST, commentsProcessed: processedCm });
    return;
  }
  // ── The bank, served to the card sheet (her ask Nov 21 2026) ──────────────
  // The card sheet's hashtag picker reads this: niche groups parsed off the
  // board's own "Hashtags" card, with the measured numbers attached to any tag
  // we have them for. Nothing here writes — she curates the card.
  if (op === "hashtag_bank" && req.method === "GET") {
    const authHB = await getAuthEarly(req);
    if (!authHB) { res.status(401).json({ error: "Locked." }); return; }
    const rawHB = await kvGet("lavalle_data"); const blobHB = Array.isArray(rawHB) ? rawHB[0] : rawHB;
    const bdHB = blobHB && blobHB.boards && blobHB.boards[SBOARD.key];
    const cardHB = hashBankCards(bdHB)[0];
    if (!cardHB) { res.json({ board: SBOARD.key, groups: [], cardId: null }); return; }
    const statsHB = (await kvGet("sisters_hashtag_stats" + SBOARD.kvSuffix)) || {};
    const groupsHB = hashBankParse(cardHB.desc).map((g) => ({
      ...g,
      tags: g.tags.map((t) => { const s = statsHB[t.toLowerCase()]; return s ? { t, reach: s.reach || null, saves: s.saves || null } : { t }; }),
    }));
    res.json({ board: SBOARD.key, cardId: cardHB.id, groups: groupsHB, measuredAt: (statsHB._at || null) });
    return;
  }
  // ── Performance screen → the bank (her rule Nov 21 2026) ──────────────────
  // Supersedes the old blanket absorption, which put EVERY tag we ever typed
  // into the bank. Now a tag only earns its place: it has to have been on a
  // post that beat this account's own median. One post is one data point, so
  // this never claims the tag caused the reach — it just stops us re-using the
  // tags that rode along on our quiet posts. Needs 6 measured posts before it
  // promotes anything, so a thin window promotes nothing instead of noise.
  // Also keeps a rolling line of what Courtney has used lately, read off her
  // own post cards (her captions are her words — this only reads them).
  if (op === "sisters_hashtag_perf" && req.method === "POST") {
    const okKeyHP = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authHP = okKeyHP ? null : await getAuthEarly(req);
    if (!okKeyHP && !ownerRole(authHP)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const forceHP = !!(req.body || {}).force;
    const stHP = (await kvGet("sisters_hashtag_perf_state" + SBOARD.kvSuffix)) || {};
    if (!forceHP && Date.now() - (stHP.at || 0) < 86400000) { res.json({ ok: true, skipped: true, nextIn: Math.round((86400000 - (Date.now() - stHP.at)) / 3600000) + "h" }); return; }
    const sinceHP = Date.now() - 60 * 86400000;
    const baseHP = "https://graph.instagram.com/v23.0";
    const postsHP = []; let noteHP = null, sawHP = false;
    for (const t of Object.values(igAccounts(await kvGet("instagram_oauth")))) {
      if (!SBOARD.igMatch.test(t.username || "")) continue;
      sawHP = true;
      try {
        const media = await (await fetch(`${baseHP}/me/media?fields=id,caption,media_type,media_product_type,like_count,comments_count,timestamp,permalink&limit=40&access_token=${encodeURIComponent(t.access_token)}`)).json();
        if (media.error) { noteHP = "Instagram for @" + (t.username || "this account") + " needs reconnecting: " + String(media.error.message || media.error.type || "token error").slice(0, 110); continue; }
        for (const m of (media.data || [])) {
          if (m.timestamp && Date.parse(m.timestamp) < sinceHP) continue;
          const tagsHP = (String(m.caption || "").match(/#[A-Za-z0-9_]+/g) || []);
          if (!tagsHP.length) continue; // a post with no tags tells us nothing about tags
          let saved = null, reach = null, views = null;
          const insHP = async (metrics) => {
            const d = await (await fetch(`${baseHP}/${m.id}/insights?metric=${metrics.join(",")}&access_token=${encodeURIComponent(t.access_token)}`)).json();
            if (d.error) throw new Error(d.error.message || "insights");
            const o = {}; (d.data || []).forEach((x) => { o[x.name] = x.values && x.values[0] ? x.values[0].value : null; });
            return o;
          };
          try {
            let o = null;
            try { o = await insHP(["saved", "reach", "views"]); } catch (e1) { o = await insHP(["saved", "reach"]); } // older accounts have no unified views
            saved = o.saved ?? null; reach = o.reach ?? null; views = o.views ?? null;
          } catch (e0) {}
          postsHP.push({ tags: tagsHP, saved: saved || 0, pull: reach != null ? reach : views, likes: m.like_count || 0, url: m.permalink || null, at: m.timestamp || null });
        }
      } catch (eHP) { noteHP = noteHP || "Instagram read failed — will retry."; }
    }
    if (!sawHP) noteHP = "No Instagram account matching this board is connected yet (Settings → Instagram).";
    const measuredHP = postsHP.filter((p) => p.pull != null);
    const medHP = (arr) => { if (!arr.length) return 0; const s = [...arr].sort((a, b) => a - b); const i = Math.floor(s.length / 2); return s.length % 2 ? s[i] : (s[i - 1] + s[i]) / 2; };
    const medPull = medHP(measuredHP.map((p) => p.pull));
    const medSaves = medHP(measuredHP.map((p) => p.saved));
    const enoughHP = measuredHP.length >= 6 && medPull > 0;
    const winnersHP = enoughHP ? measuredHP.filter((p) => p.pull >= 2 * medPull || p.saved >= Math.max(3, 3 * medSaves)) : [];
    // the numbers behind each promoted tag, best post wins (shown in the picker)
    const statsHP = (await kvGet("sisters_hashtag_stats" + SBOARD.kvSuffix)) || {};
    for (const p of winnersHP) for (const tg of p.tags) {
      const lo = tg.toLowerCase();
      if (/thefold|lavallehaus|lavallesisters|refillery/i.test(lo)) continue; // a brand name is not a discovery tag
      const prev = statsHP[lo];
      if (!prev || (p.pull || 0) > (prev.reach || 0)) statsHP[lo] = { tag: tg, reach: p.pull || 0, saves: p.saved || 0, url: p.url, at: p.at };
    }
    statsHP._at = Date.now();
    await kvSet("sisters_hashtag_stats" + SBOARD.kvSuffix, statsHP);
    // write the two auto lines onto the bank card
    const rawHP2 = await kvGet("lavalle_data"); const blobHP2 = Array.isArray(rawHP2) ? rawHP2[0] : rawHP2;
    const bdHP = blobHP2 && blobHP2.boards && blobHP2.boards[SBOARD.key];
    const cardsHP = hashBankCards(bdHP);
    const cardHP = cardsHP[0];
    if (!cardHP) { await kvSet("sisters_hashtag_perf_state" + SBOARD.kvSuffix, { at: Date.now(), note: "no hashtags card" }); res.json({ ok: false, error: "no hashtags card on " + SBOARD.key }); return; }
    const groupsHP = hashBankParse(cardHP.desc);
    const knownHP = new Set(groupsHP.filter((g) => !/^top performers$/i.test(g.niche)).flatMap((g) => g.tags).map((x) => x.toLowerCase()));
    const topLine = (groupsHP.find((g) => /^top performers$/i.test(g.niche)) || { tags: [] }).tags;
    const freshHP = [];
    for (const p of winnersHP.sort((a, b) => (b.pull || 0) - (a.pull || 0))) for (const tg of p.tags) {
      const lo = tg.toLowerCase();
      if (/thefold|lavallehaus|lavallesisters|refillery/i.test(lo)) continue;
      if (knownHP.has(lo) || topLine.some((x) => x.toLowerCase() === lo) || freshHP.some((x) => x.toLowerCase() === lo)) continue;
      freshHP.push(tg);
    }
    const topTags = [...freshHP, ...topLine].slice(0, 24); // newest earners first, bank capped
    // Courtney's recent tags: read off her own post cards, newest first, replaced
    // every run so the line is "lately", not a growing pile. Read-only — her
    // captions are hers (house rule).
    const recentCT = [];
    if (SBOARD.hasCourtney) {
      const isCHP = (c) => (c.labels || []).some((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() === "courtney");
      const numHP = (c) => { const m = /^post\s*(\d+)/i.exec(c.name || ""); return m ? Number(m[1]) : 0; };
      const herCards = (bdHP.cards || []).filter((c) => c && !c._deleted && /^post\s*\d+/i.test(c.name || "") && isCHP(c))
        .sort((a, b) => (Date.parse(b.due || 0) || 0) - (Date.parse(a.due || 0) || 0) || numHP(b) - numHP(a))
        .slice(0, 10);
      for (const c of herCards) for (const tg of (String((c.desc || "") + " " + (c.tags || "")).match(/#[A-Za-z0-9_]+/g) || [])) {
        if (recentCT.length >= 14) break;
        if (!recentCT.some((x) => x.toLowerCase() === tg.toLowerCase())) recentCT.push(tg);
      }
    }
    const setLineHP = (desc, labelHP, tags) => {
      const body = labelHP + ": " + tags.join(" ");
      const rx = new RegExp("^" + labelHP.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ":[^\\n]*$", "mi");
      if (!tags.length) return rx.test(desc) ? desc.replace(rx, "").replace(/\n{3,}/g, "\n\n") : desc;
      return rx.test(desc) ? desc.replace(rx, body) : desc.replace(/\s*$/, "") + "\n\n" + body;
    };
    // same two lines onto every copy of the bank card, each on its own text
    const patchesHP = [];
    for (const cHP of cardsHP) {
      let dd = cHP.desc || "";
      dd = setLineHP(dd, "TOP PERFORMERS (auto)", topTags);
      if (SBOARD.hasCourtney) dd = setLineHP(dd, "COURTNEY RECENT (auto)", recentCT);
      if (dd !== (cHP.desc || "")) patchesHP.push({ id: cHP.id, apply: ((t) => (fc) => { fc.desc = t; })(dd) });
    }
    if (patchesHP.length) await patchBoardCards(SBOARD.key, patchesHP);
    await kvSet("sisters_hashtag_perf_state" + SBOARD.kvSuffix, { at: Date.now(), promoted: freshHP, measured: measuredHP.length, medPull, note: noteHP });
    res.json({
      ok: true, board: SBOARD.key, read: postsHP.length, measured: measuredHP.length,
      medianReach: medPull, medianSaves: medSaves, winners: winnersHP.length,
      promoted: freshHP, bank: topTags.length, courtneyRecent: recentCT, note: noteHP,
      enough: enoughHP || "fewer than 6 measured posts with tags — nothing promoted",
    });
    return;
  }
  // ── Post housekeeping: Live chip + format tag (her rule, Oct 5 2026) ──────
  // The blanket hashtag absorption that used to live here is RETIRED (her
  // call Nov 21 2026): "I'd rather not do it that way now that we have a fair
  // amount stored." Tags now reach the bank only by earning it, through
  // sisters_hashtag_perf above. Two reasons it had stopped working anyway:
  // it read card.tags, and that field has been merged into the caption since
  // Sep 26; and the pinger only ever ran it for The Fold, where hashtags are
  // retired outright.
  if (op === "sisters_hashtags_sync" && req.method === "POST") {
    const okKeyHS = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authHS = okKeyHS ? null : await getAuthEarly(req);
    if (!okKeyHS && !ownerRole(authHS)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const rawHS = await kvGet("lavalle_data"); const blobHS = Array.isArray(rawHS) ? rawHS[0] : rawHS;
    const bdHS = blobHS && blobHS.boards && blobHS.boards[SBOARD.key];
    if (!bdHS) { res.json({ ok: false }); return; }
    const schedHS = bdHS.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
    // Live tag follows the checkbox (her rule, Oct 5 2026): a checked post
    // carries the Live chip on its own; unchecking takes it back off.
    let liveFlips = 0;
    for (const c of bdHS.cards.filter((c) => !c._deleted && schedHS.includes(c.listId) && /^post\s*\d+\b/i.test(c.name || ""))) {
      const hasLive = (c.labels || []).some((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() === "live");
      if (c.done && !hasLive) { c.labels = [{ n: "Live", c: "#DCE3DC" }, ...(c.labels || [])]; liveFlips++; }
      else if (!c.done && hasLive) { c.labels = (c.labels || []).filter((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() !== "live"); liveFlips++; }
      // format lives in the TAG, never the title (her rule): any [reel]/[carousel]/
      // [IG static] marker that sneaks back into a name is stripped and tagged
      const mkHS = /\s*\[\s*(reel|carousel|ig\s*static)\s*\]/i.exec(c.name || "");
      if (mkHS) {
        c.name = c.name.replace(/\s*\[[^\]]*\]/g, "").replace(/\s+$/, "");
        const wantHS = /reel/i.test(mkHS[1]) ? "Reel" : /carousel/i.test(mkHS[1]) ? "Carousel" : null;
        if (wantHS && !(c.labels || []).some((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() === wantHS.toLowerCase())) c.labels = [...(c.labels || []), { n: wantHS, c: "#E9E6DF" }];
        liveFlips++;
      }
    }
    if (liveFlips) await kvSet("lavalle_data", blobHS);
    res.json({ ok: true, liveFlips, bankFeed: "sisters_hashtag_perf" });
    return;
  }
  // ── Outlook calendar → Comms meetings (her ask Oct 5 2026) ────────────────
  // The published ICS feed of the Lavalle Haus Outlook calendar (titles +
  // locations only) keeps the Comms calendar stocked with real meetings —
  // the weekly Sarah coaching call above all. Feed URL lives in KV; POST
  // {ics} once to set it. Outlook-sourced items (id ol_*) are replaced
  // wholesale each run inside the sync window; hand-added and Fathom
  // meetings are never touched.
  if (op === "outlook_cal_sync" && req.method === "POST") {
    const okKeyO = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authO = okKeyO ? null : await getAuthEarly(req);
    if (!okKeyO && !ownerRole(authO)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const bodyO = req.body || {};
    if (bodyO.ics) {
      if (!/^https:\/\/outlook\.(office365|live)\.com\/owa\/calendar\/.+\.ics$/.test(String(bodyO.ics))) { res.status(400).json({ error: "Not an Outlook published .ics link." }); return; }
      await kvSet("outlook_ics_url", { url: String(bodyO.ics), setAt: new Date().toISOString() });
    }
    const icsRec = (await kvGet("outlook_ics_url")) || null;
    if (!icsRec || !icsRec.url) { res.json({ ok: false, error: "No ICS url stored — POST {ics} once." }); return; }
    let text = "";
    try {
      const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 20000);
      const r = await fetch(icsRec.url, { signal: ctl.signal }); clearTimeout(tm);
      if (!r.ok) throw new Error("HTTP " + r.status);
      text = await r.text();
    } catch (e) { res.json({ ok: false, error: "ICS fetch failed: " + String(e && e.message).slice(0, 120) }); return; }
    // unfold wrapped lines, then split into VEVENT blocks
    const lines = text.replace(/\r\n[ \t]/g, "").replace(/\n[ \t]/g, "").split(/\r?\n/);
    const events = []; let cur = null;
    for (const ln of lines) {
      if (ln === "BEGIN:VEVENT") { cur = {}; continue; }
      if (ln === "END:VEVENT") { if (cur) events.push(cur); cur = null; continue; }
      if (!cur) continue;
      const ci = ln.indexOf(":"); if (ci < 0) continue;
      const left = ln.slice(0, ci), val = ln.slice(ci + 1);
      const [prop, ...params] = left.split(";");
      const tzP = params.find((p) => p.startsWith("TZID="));
      const rec = { v: val, tz: tzP ? tzP.slice(5) : null };
      if (prop === "EXDATE") (cur.EXDATE = cur.EXDATE || []).push(rec);
      else cur[prop] = rec;
    }
    // Windows-timezone → IANA (the few Outlook actually emits for her)
    const TZMAP = { "Pacific Standard Time": "America/Los_Angeles", "Mountain Standard Time": "America/Denver", "Central Standard Time": "America/Chicago", "Eastern Standard Time": "America/New_York", "W. Europe Standard Time": "Europe/Berlin", "GMT Standard Time": "Europe/London", "UTC": "UTC" };
    const tzOffMin = (iana, utcMs) => { try { const dtf = new Intl.DateTimeFormat("en-US", { timeZone: iana, hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }); const pp = {}; for (const q of dtf.formatToParts(new Date(utcMs))) pp[q.type] = q.value; return (Date.UTC(+pp.year, +pp.month - 1, +pp.day, +pp.hour % 24, +pp.minute) - utcMs) / 60000; } catch { return 0; } };
    const parseDt = (rec) => {
      if (!rec || !rec.v) return null;
      const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(rec.v.trim());
      if (!m) return null;
      const [y, mo, d, h, mi] = [+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0)];
      if (m[7] || !rec.tz) return Date.UTC(y, mo - 1, d, h, mi);
      const iana = TZMAP[rec.tz] || "America/Los_Angeles";
      const guess = Date.UTC(y, mo - 1, d, h, mi);
      return guess - tzOffMin(iana, guess) * 60000; // local wall time → UTC
    };
    const now = Date.now(); const w0 = now - 21 * 86400000, w1 = now + 90 * 86400000;
    const occs = {}; // "uid|startMs" → {uid,ms,title,loc}
    const overrides = events.filter((e) => e["RECURRENCE-ID"]);
    for (const e of events) {
      if (e["RECURRENCE-ID"]) continue;
      const uid = (e.UID && e.UID.v) || ""; const title = ((e.SUMMARY && e.SUMMARY.v) || "Meeting").replace(/\\,/g, ",").replace(/\\;/g, ";");
      const loc = ((e.LOCATION && e.LOCATION.v) || "").replace(/\\,/g, ",");
      if (/^(appointment cancell?ed|cancell?ed( event)?\b)/i.test(title)) continue; // cancellation notices aren't meetings
      const st = parseDt(e.DTSTART); if (st == null) continue;
      const ex = new Set((e.EXDATE || []).map((x) => parseDt(x)).filter(Boolean));
      const push = (ms) => { if (ms >= w0 && ms <= w1 && !ex.has(ms)) occs[uid + "|" + ms] = { uid, ms, title, loc }; };
      const rr = e.RRULE && e.RRULE.v;
      if (!rr) { push(st); continue; }
      const parts = Object.fromEntries(rr.split(";").map((kv) => kv.split("=")));
      const until = parts.UNTIL ? parseDt({ v: parts.UNTIL }) : w1;
      const iv = Math.max(1, +(parts.INTERVAL || 1)); const cnt = parts.COUNT ? +parts.COUNT : Infinity;
      if (parts.FREQ === "WEEKLY") {
        const DOW = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };
        const byday = (parts.BYDAY ? parts.BYDAY.split(",") : []).map((d2) => DOW[d2]).filter((x) => x != null);
        const stDay = new Date(st).getUTCDay(); const days = byday.length ? byday : [stDay];
        let n = 0;
        for (let wk = 0; wk < 80 && n < cnt; wk += iv) {
          for (const dow of days) {
            const ms = st + (wk * 7 + ((dow - stDay + 7) % 7)) * 86400000;
            if (ms > until || ms > w1 || n >= cnt) continue;
            n++; if (ms >= st) push(ms);
          }
        }
      } else if (parts.FREQ === "DAILY") {
        let n = 0; for (let ms = st; ms <= Math.min(until, w1) && n < cnt; ms += iv * 86400000) { n++; push(ms); }
      } else { push(st); } // monthly/yearly: at least the anchor shows
    }
    for (const o of overrides) {
      const uid = (o.UID && o.UID.v) || ""; const orig = parseDt(o["RECURRENCE-ID"]);
      if (orig != null) delete occs[uid + "|" + orig];
      const st = parseDt(o.DTSTART); if (st == null || st < w0 || st > w1) continue;
      const st2 = (o.STATUS && /CANCELLED/i.test(o.STATUS.v)) ? null : st;
      if (st2 != null) occs[uid + "|" + st2] = { uid, ms: st2, title: ((o.SUMMARY && o.SUMMARY.v) || "Meeting").replace(/\\,/g, ","), loc: ((o.LOCATION && o.LOCATION.v) || "").replace(/\\,/g, ",") };
    }
    const fresh = Object.values(occs).sort((a, b) => a.ms - b.ms).map((x) => ({
      id: "ol" + createHash("sha256").update(x.uid + "|" + x.ms).digest("hex").slice(0, 10),
      title: x.title, date: new Date(x.ms).toISOString(), src: "outlook",
      ...( /^https?:\/\//.test(x.loc) ? { url: x.loc } : {}),
    }));
    const rawO = await kvGet("lavalle_data"); const blobO = Array.isArray(rawO) ? rawO[0] : rawO;
    if (!blobO) { res.json({ ok: false, error: "no data blob" }); return; }
    const tmO = blobO.teamMeetings || { recipients: [], items: [] };
    const kept = (tmO.items || []).filter((it) => !/^ol[0-9a-f]{10}$/.test(String(it.id || "")));
    blobO.teamMeetings = { ...tmO, items: [...fresh, ...kept] };
    await kvSet("lavalle_data", blobO);
    res.json({ ok: true, outlook: fresh.length, kept: kept.length, window: [new Date(w0).toISOString().slice(0, 10), new Date(w1).toISOString().slice(0, 10)] });
    return;
  }
  if (op === "automations_card" && req.method === "POST") {
    const okKeyA = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authA = okKeyA ? null : await getAuthEarly(req);
    if (!okKeyA && !ownerRole(authA)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const rawA = await kvGet("lavalle_data"); const blobA = Array.isArray(rawA) ? rawA[0] : rawA;
    const bdA = blobA && blobA.boards && blobA.boards[SBOARD.key];
    if (!bdA) { res.json({ ok: false }); return; }
    const listA = bdA.lists.find((l) => /strategy outline/i.test(l.name || "")) || bdA.lists[0];
    let cardA = bdA.cards.find((c) => /^automations\b/i.test(c.name || ""));
    if (!cardA) { cardA = { id: "c" + Math.random().toString(36).slice(2, 10), listId: listA.id, name: "Automations — what runs on its own", labels: [], members: [], attachments: [], links: [], done: false }; bdA.cards.unshift(cardA); }
    cardA.name = "Automations — what runs on its own";
    const rowsA = AUTOMATIONS.filter((r) => !r[3] || r[3].includes(SBOARD.key));
    cardA.desc = "Plain-English map of everything automated on this board. Each line: WHAT · WHEN it triggers · what it does.\n\n" + rowsA.map(([w, t, d]) => "• " + w + "\n  Trigger: " + t + "\n  " + d).join("\n\n") + "\n\n(Updated automatically whenever an automation is added or changed.)";
    await kvSet("lavalle_data", blobA);
    res.json({ ok: true, automations: AUTOMATIONS.length });
    return;
  }
  // ── Editorial cover pick (vision) ──────────────────────────────────────────
  // Her rule: the Strategy Outline card's cover is always the most editorial
  // product photo of the CURRENT grid; the category alternates as grids switch
  // (first grid = its majority category, e.g. fashion if 12 of 21 lean fashion;
  // the next grid = the other category; and so on). Also ranks the grid's photos
  // for the collage on the Strategy page. Cached per grid + tiles hash.
  if (op === "sisters_cover_pick" && req.method === "POST") {
    const okKeyP = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authP = okKeyP ? null : await getAuthEarly(req);
    if (!okKeyP && !ownerRole(authP)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const akeyP = process.env.ANTHROPIC_API_KEY;
    if (!akeyP) { res.json({ ok: false, error: "ANTHROPIC_API_KEY not set" }); return; }
    const startP = Date.UTC(2026, 7, 26); // posting cycle starts Wed Aug 26 (her call, Aug 25)
    const dayP = Math.max(0, Math.floor((Date.now() - startP) / 86400000));
    let postNP = 0; let dP = new Date(startP); for (let i = 0; i <= dayP && postNP < 42; i++) { postNP++; if ([1, 3, 5].includes(dP.getUTCDay())) postNP++; dP = new Date(dP.getTime() + 86400000); }
    const themePre = (await kvGet("sisters_strategy_theme" + SBOARD.kvSuffix)) || {};
    // a theme with a post range (Oct 2026 on: 21-post cycles) names its grid outright;
    // the date walk above only decides for the original Aug-Sep 42-post cycle
    const gridNum = Array.isArray(themePre.range) ? (themePre.range[0] <= 21 ? "1" : "2") : (postNP <= 21 ? "1" : "2");
    const recP = (await kvGet("sisters_grid_tiles_" + gridNum + SBOARD.kvSuffix)) || { tiles: [] };
    const tilesP = (recP.tiles || []).slice(0, 21);
    if (tilesP.length < 9) { res.json({ ok: false, error: "grid " + gridNum + " not seeded" }); return; }
    const hashP = createHash("sha256").update(JSON.stringify(tilesP.map((t) => t.cover + t.tag))).digest("hex").slice(0, 12);
    const theme = (await kvGet("sisters_strategy_theme" + SBOARD.kvSuffix)) || { title: "September 2026" };
    const keyP = theme.title + ":" + gridNum;
    const stateP = (await kvGet("sisters_cover_pick" + SBOARD.kvSuffix)) || null;
    if (stateP && stateP.key === keyP && stateP.hash === hashP && !(req.body || {}).force) { res.json({ ok: true, cached: true, ...stateP }); return; }
    // thumbnails (base64) — small enough to send 21 at once
    const Jimp = (await import("jimp")).default;
    const content = [];
    for (let i = 0; i < tilesP.length; i++) {
      try { const u = /^https?:/.test(tilesP[i].cover) ? tilesP[i].cover : APP_ORIGIN + tilesP[i].cover; const r = await fetch(u); if (!r.ok) continue; const im = await Jimp.read(Buffer.from(await r.arrayBuffer())); im.resize(300, Jimp.AUTO); im.quality(70); const b = await im.getBufferAsync(Jimp.MIME_JPEG); content.push({ type: "text", text: "Tile " + (i + 1) + ":" }); content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b.toString("base64") } }); } catch (e) {}
    }
    content.push({ type: "text", text: "These are the " + tilesP.length + " photos of this month's Instagram grid for " + SBOARD.themeLabelBrand + ". For EACH tile give: category = \"fashion\" (clothing, outfits, garments, styling) | \"beauty\" (body care, candles, skincare, home ritual) | \"lifestyle\" (the founders, behind the scenes, places), and an editorial score 1-10 for how much it reads like a quiet-luxury campaign image (composition, light, restraint; the PRODUCT or GARMENT is the subject: still lifes, styled details, hands at most). Any photo where a person, face or founder is prominent scores 3 or less, no matter how beautiful; the same for any photo showing bare feet, toes or tattoos, and for any photo where a BOTANICAL CANDLE is the subject (house rule: botanical candles are never background material — not main movers); phone snaps, busy BTS shots, screens and visible text also score low. Return ONLY JSON: {\"tiles\":[{\"i\":1,\"category\":\"fashion\",\"editorial\":8}, …]}" });
    let parsedP = null;
    try {
      const rP = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": akeyP, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1500, messages: [{ role: "user", content }] }) });
      const dP2 = await rP.json(); const txt = (dP2.content || []).map((c) => c.text || "").join("");
      parsedP = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
    } catch (e) { res.json({ ok: false, error: "vision failed: " + String(e && e.message).slice(0, 200) }); return; }
    const rows = (parsedP.tiles || []).map((t) => ({ i: Number(t.i), cat: String(t.category || "lifestyle").toLowerCase(), score: Number(t.editorial) || 0 })).filter((t) => t.i >= 1 && t.i <= tilesP.length);
    const count = (c) => rows.filter((t) => t.cat === c).length;
    const majority = count("fashion") >= count("beauty") ? "fashion" : "beauty";
    const opposite = (c) => (c === "fashion" ? "beauty" : "fashion");
    // alternate as grids switch: a different grid than last time flips the category
    const cat = stateP && stateP.key && stateP.key !== keyP && stateP.cat ? opposite(stateP.cat) : majority;
    const byScore = [...rows].sort((a, b) => b.score - a.score);
    let best = byScore.find((t) => t.cat === cat && t.score >= 5) || byScore.find((t) => t.cat === cat) || byScore[0];
    const pick = best ? tilesP[best.i - 1].cover : null;
    const ranked = byScore.filter((t) => t.cat !== "lifestyle" || t.score >= 8).map((t) => tilesP[t.i - 1].cover).filter((u, k, arr) => arr.indexOf(u) === k);
    const out = { key: keyP, hash: hashP, grid: gridNum, cat, majority, pick, pickTile: best ? best.i : null, ranked: ranked.slice(0, 8), at: Date.now() };
    await kvSet("sisters_cover_pick" + SBOARD.kvSuffix, out);
    // the BOARD BACKGROUND wears it (her rule): the board is dressed in the
    // current grid's most editorial product shot, alternating fashion/beauty
    // as the grids switch. The Strategy Outline card keeps its cover page.
    try {
      const rawPk = await kvGet("lavalle_data"); const blobPk = Array.isArray(rawPk) ? rawPk[0] : rawPk; const bdPk = blobPk && blobPk.boards && blobPk.boards[SBOARD.key];
      if (bdPk && pick && bdPk.bg !== pick) { bdPk.bg = pick; await patchBoardCards(SBOARD.key, [], (blob9, bd9) => { bd9.bg = pick; }); }
    } catch (e) {}
    res.json({ ok: true, ...out });
    return;
  }
  // ── Strategy Outline PDF (pdf-lib) + page images (Jimp) ────────────────────
  // The grid is the sequence of record: Courtney's posts are the C-dotted tiles,
  // the grid windows come from the Grid card's cache, captions + 2 TikTok tags
  // from the cards. Rebuilds whenever any of that changes (after the first build).
  // Pages are ALSO rendered as images so the card carousel / present mode (⤢)
  // can show the outline in-app without a PDF viewer. House rule: no em dashes
  // in captions (sanitised here as a safety net; the caption bank is written without them).
  if (op === "sisters_strategy_pdf" && req.method === "POST") {
    const okKeyS2 = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authS2 = okKeyS2 ? null : await getAuthEarly(req);
    if (!okKeyS2 && !ownerRole(authS2)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const bS2 = req.body || {};
    // NEXT-MONTH DECK (her rule Oct 24 2026: "the second the grid is locked in,
    // the strategy deck for that month should also be updated"). The next
    // cycle's grid is finished long before its posts are approved, so this mode
    // builds that month's outline from the proposal list + the staged theme,
    // gated on all 21 covers being in place rather than on approvals. The LIVE
    // theme is never touched — that mislabels the current month's deck.
    const nextS2 = !!bS2.next;
    if (bS2.setTheme && (bS2.setTheme.title || bS2.setTheme.body || bS2.setTheme.range)) {
      const curT = (await kvGet("sisters_strategy_theme" + SBOARD.kvSuffix)) || {};
      await kvSet("sisters_strategy_theme" + SBOARD.kvSuffix, { ...curT, ...bS2.setTheme, at: Date.now() });
    }
    if (bS2 && bS2.setThemeNext) {
      await kvSet("sisters_strategy_theme_next", { ...bS2.setThemeNext, at: Date.now() });
    }
    const rawS2 = await kvGet("lavalle_data"); const blobS2 = Array.isArray(rawS2) ? rawS2[0] : rawS2;
    const bdS2 = blobS2 && blobS2.boards && blobS2.boards[SBOARD.key];
    if (!bdS2) { res.json({ ok: false, error: "no board" }); return; }
    const g1S = (await kvGet("sisters_grid_tiles_1" + SBOARD.kvSuffix)) || { tiles: [] };
    const g2S = (await kvGet("sisters_grid_tiles_2" + SBOARD.kvSuffix)) || { tiles: [] };
    const tilesS = [...(g1S.tiles || []), ...(g2S.tiles || [])];
    const tagAt = (n) => (tilesS[n - 1 + tileOff] ? tilesS[n - 1 + tileOff].tag : null);
    const noDash = (s) => String(s || "").replace(/\s*[—–]\s*/g, (m, off, str) => (/^[A-Z]/.test(str.slice(off + m.length)) ? ". " : ", ")).replace(/\.\s*\./g, ".").replace(/,\s*,/g, ",").trim();
    const propListS2 = bdS2.lists.find((l) => /^schedule\s*1\s*[-–]\s*21\b\s*\S/i.test((l.name || "").trim()));
    if (nextS2 && !propListS2) { res.json({ ok: false, error: "no next-cycle schedule list" }); return; }
    const schedLists = nextS2 ? [propListS2.id]
      : bdS2.lists.filter((l) => /^schedule\s*(1\s*[-–]\s*21|22\s*[-–]\s*42)$/i.test((l.name || "").trim())).map((l) => l.id);
    // a proposal post numbered 1-21 rides combined slots 22-42 in the tile store
    const tileOff = nextS2 ? 21 : 0;
    let postCards = bdS2.cards.filter((c) => schedLists.includes(c.listId) && /^Post \d+\b/.test(c.name || ""))
      .map((c) => { const n = Number(/^Post (\d+)/.exec(c.name)[1]); const tg = tagAt(n); const m = /^Post\s*\d+(?:\s+[A-Za-z]+\s+\d+)?(?:\s*[—–-]\s*(.+))?$/.exec(c.name || "") || []; return { n, name: c.name, date: "", concept: (m[1] || "").trim(), desc: noDash(c.desc || ""), tags: String(c.tags || "").trim(), cover: c.cover, approved: !!c.approved, isC: tg ? tg === "C" : (SBOARD.hasCourtney && /Courtney/i.test(c.desc || "")), courtney: (c.labels || []).some((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() === "courtney") }; })
      .sort((a, b) => a.n - b.n);
    if (postCards.length < 21) { res.json({ ok: false, error: "schedule incomplete" }); return; }
    // From Oct 2026 the outline covers ONE cycle (theme.range, e.g. [1,21]) while the
    // other Schedule column still holds the previous cycle for Courtney to finish.
    const themeR = nextS2 ? ((await kvGet("sisters_strategy_theme_next")) || {}) : ((await kvGet("sisters_strategy_theme" + SBOARD.kvSuffix)) || {});
    if (nextS2 && !themeR.title) { res.json({ ok: false, waiting: "no staged theme for the next cycle yet" }); return; }
    const rangeS = nextS2 ? [1, 21] : (Array.isArray(themeR.range) && themeR.range.length === 2 ? themeR.range : null);
    // The Fold builds per cycle and only from a real theme — fold_strategy_auto
    // writes {title, body, range} per cycle; until then there is nothing to build.
    if (SBOARD.key === "the-fold" && !(themeR.title && rangeS)) { res.json({ ok: false, waiting: "no cycle theme set yet (fold_strategy_auto writes it)" }); return; }
    if (rangeS) postCards = postCards.filter((p) => p.n >= rangeS[0] && p.n <= rangeS[1]);
    const ours = postCards.filter((p) => !p.isC);
    const allApproved = ours.length > 0 && ours.every((p) => p.approved);
    const tilesHashS = "w5" + createHash("sha256").update(JSON.stringify(tilesS.map((t) => t.cover + t.tag))).digest("hex").slice(0, 12); // matches sisters_grid_card's covers-only key (cacheW.coverHash)
    const cacheS = (await kvGet("sisters_grid_card_views" + SBOARD.kvSuffix)) || {};
    const views = (cacheS.views || {});
    const winRanges = [[1, 9], [10, 21], [22, 30], [31, 42]];
    const winNeeded = nextS2 ? [2, 3] : [0, 1, 2, 3].filter((i) => !rangeS || (winRanges[i][0] <= rangeS[1] && winRanges[i][1] >= rangeS[0]));
    const activeS = Array.isArray(cacheS.active) ? cacheS.active : [0, 1, 2, 3]; // completed windows never render (they left the Grid card)
    const viewsReady = tilesS.length < 21 || ((cacheS.coverHash || cacheS.hash) === tilesHashS && winNeeded.every((i) => views[i] || !activeS.includes(i)));
    if (!viewsReady) { res.json({ ok: true, skipped: true, waiting: "grid windows still rendering for this arrangement" }); return; }
    const theme = nextS2 ? { ...themeR } : (await kvGet("sisters_strategy_theme" + SBOARD.kvSuffix)) || { title: "September 2026", body: "First chill. Transitional layering (cashmere cardigans, linen sets, eyelet) meets the refillable evening ritual: black soap, lavender oil, candle sand. The two of us behind both brands; quiet, warm, one palette." };
    theme.body = noDash(theme.body);
    const pickSig = (await kvGet("sisters_cover_pick" + SBOARD.kvSuffix)) || {};
    const sig = createHash("sha256").update(JSON.stringify([postCards.map((p) => [p.n, p.name, p.desc, p.tags, p.cover, p.isC]), tilesHashS, views[0], views[1], views[2], views[3], theme.title, theme.body, pickSig.pick, pickSig.ranked])).digest("hex").slice(0, 12);
    const stateKeyS = "sisters_strategy_pdf_state" + SBOARD.kvSuffix + (nextS2 ? "_next" : "") + (SBOARD.key === "the-fold" ? "_" + String(themeR.title).replace(/\W+/g, "_") : "");
    const prev = (await kvGet(stateKeyS)) || {};
    const staleRebuild = prev.sig && prev.sig !== sig; // already built once → keep fresh on caption/cover/grid/theme edits
    // her rule Oct 5 2026: the Fold outline builds once the full grid is complete.
    // Oct 24 2026: a NEXT-month deck builds on the same signal — grid locked (all
    // 21 covers), since those posts are approved only as the month runs.
    const gateS = (SBOARD.key === "the-fold" || nextS2) ? (postCards.length > 0 && postCards.every((p) => p.cover)) : allApproved;
    if (!bS2.force && !staleRebuild && (!gateS || prev.sig === sig)) { res.json({ ok: true, skipped: true, allApproved, gate: gateS, approvedCount: ours.filter((p) => p.approved).length, ofOurs: ours.length, alreadyBuilt: prev.sig === sig }); return; }
    // shared renderer (lib/strategy-pages.mjs): Cormorant + Inter, cream pages,
    // tracked cover, Loft-style in-feed pages with the numbered 3x3 grid crop.
    // Same ops drive the page JPEGs (resvg-wasm) and the PDF (pdf-lib + fontkit).
    const getBuf = async (u) => { if (!u) return null; try { const r = await fetch(/^https?:/.test(u) ? u : APP_ORIGIN + u); if (!r.ok) return null; return Buffer.from(await r.arrayBuffer()); } catch (e) { return null; } };
    const MONTHS_S2 = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const ABBR_S2 = { jan: "January", feb: "February", mar: "March", apr: "April", may: "May", jun: "June", jul: "July", aug: "August", sep: "September", sept: "September", oct: "October", nov: "November", dec: "December" };
    const pageUrls = []; let pageErr = null; let pdfBuf = null;
    {
      const { renderStrategyPages } = await import("../lib/strategy-pages.mjs");
      let logoS = null;
      if (SBOARD.key === "the-fold") { try { const fsL = await import("node:fs"); const pathL = await import("node:path"); logoS = fsL.readFileSync(pathL.join(process.cwd(), "assets", "fold-logo.png")); } catch (eLg) {} }
      const pickS = (await kvGet("sisters_cover_pick" + SBOARD.kvSuffix)) || null;
      const tilesInRange = rangeS ? tilesS.slice(rangeS[0] - 1 + tileOff, rangeS[1] + tileOff) : tilesS;
      let collage = [], monthGridS = null;
      {
        // The strategy page ALWAYS shows the whole cycle grid at a glance (her
        // rule Oct 5 2026, restated Nov 20 2026 for the Sisters board: "the
        // second page of pdf should always show the full 21 grid on that page").
        // This used to be the Fold's only; Sisters got a six-photo collage.
        // 21 sequential fetch+resize blew the 60s function budget once this
        // ran for Sisters too (Nov 20 2026). Six at a time keeps it well inside.
        monthGridS = [];
        const JimpG = (await import("jimp")).default;
        const withCover = postCards.filter((p) => p.cover);
        const oneG = async (p) => {
          try {
            const bG = await getBuf(p.cover + (String(p.cover).includes("?") ? "&" : "?") + "fit=400");
            if (!bG) return null;
            const imG = (await JimpG.read(bG)).cover(176, 236); imG.quality(84);
            return { n: p.n, jpg: await imG.getBufferAsync(JimpG.MIME_JPEG) };
          } catch (eG) { return null; }
        };
        for (let i = 0; i < withCover.length; i += 6) {
          const got = await Promise.all(withCover.slice(i, i + 6).map(oneG));
          for (const g of got) if (g) monthGridS.push(g);
        }
        monthGridS.sort((a, b) => a.n - b.n);
      }
      if (!monthGridS.length) {                       // no covers yet -> the old collage still fills the page
        monthGridS = null;
        const collageUrls = (!nextS2 && pickS && pickS.ranked && pickS.ranked.length ? pickS.ranked : tilesInRange.filter((t) => t.tag === "K").map((t) => t.cover)).slice(0, 6);
        collage = (await Promise.all(collageUrls.map(getBuf))).filter(Boolean);
      }
      const out = await renderStrategyPages({ brand: SBOARD.label, title: theme.title, body: theme.body, posts: postCards, collage, logoPng: logoS, monthGrid: monthGridS, dates: theme.dates || null, windows: nextS2 ? { w19: await getBuf(views[2]), w1021: await getBuf(views[3]), w2230: null, w3142: null } : { w19: await getBuf(views[0]), w1021: await getBuf(views[1]), w2230: await getBuf(views[2]), w3142: await getBuf(views[3]) } });
      pdfBuf = out.pdf;
      for (const b of out.jpgs) { const mid = "sp" + createHash("sha256").update(b).digest("hex").slice(0, 14); await mediaStore(mid, "image/jpeg", b); pageUrls.push("/cover/" + mid + ".jpg"); }
    }
    // Drive: <board root> / <Month> / Strategy outline / <title> Strategy Outline.pdf
    const gtS2 = await googleToken(); let driveId = null;
    if (gtS2) {
      const lsS = async (fid) => (await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "' in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtS2 } })).json()).files || [];
      const mkS = async (name, parent) => { const hit = (await lsS(parent)).find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim() === name); if (hit) return hit.id; return (await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true", { method: "POST", headers: { Authorization: "Bearer " + gtS2, "Content-Type": "application/json" }, body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parent] }) })).json()).id; };
      const SIS2 = SBOARD.driveRootId;
      // A cycle title can be a tab LABEL ("Nov PT II 2026"), not a month, so the
      // first word is an abbreviation and filed the PDF under a folder called
      // "Nov" (Nov 20 2026). Resolve the real month name off the front.
      const w0S2 = String(theme.title || "").trim().split(/[\s+]+/)[0] || "";
      const monthName = MONTHS_S2.find((m) => m.toLowerCase() === w0S2.toLowerCase()) || ABBR_S2[w0S2.toLowerCase().replace(/\.$/, "")] || w0S2 || "September";
      const mF = await mkS(monthName, SIS2); const soF = await mkS("Strategy outline", mF);
      const fname = theme.title + " Strategy Outline.pdf";
      for (const f of await lsS(soF)) if (f.name === fname) await fetch("https://www.googleapis.com/drive/v3/files/" + f.id, { method: "PATCH", headers: { Authorization: "Bearer " + gtS2, "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) });
      const bd9 = "lhs" + pdfBuf.length.toString(36);
      const meta9 = JSON.stringify({ name: fname, parents: [soF] });
      const pre9 = `--${bd9}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta9}\r\n--${bd9}\r\nContent-Type: application/pdf\r\n\r\n`;
      const up9 = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name", { method: "POST", headers: { Authorization: "Bearer " + gtS2, "Content-Type": `multipart/related; boundary=${bd9}` }, body: Buffer.concat([Buffer.from(pre9, "utf8"), pdfBuf, Buffer.from(`\r\n--${bd9}--`, "utf8")]) })).json();
      driveId = up9.id || null;
    }
    const pdfUrl = driveId ? "https://drive.google.com/file/d/" + driveId + "/view" : (prev.pdfUrl || null);
    // attach pages + PDF to the Strategy Outline column card (current month on top); PDF link on the Grid card too
    const pageAtt = pageUrls.map((u, i) => ({ id: "sop" + i, name: "Page " + (i + 1), url: u, type: "image/jpeg" }));
    const pdfAtt = pdfUrl ? [{ id: "sopdf", name: theme.title + " Strategy Outline (PDF)", url: pdfUrl, type: "application/pdf" }] : [];
    // attach on a FRESH blob — the render above takes ~40s and writing the
    // stale snapshot wiped concurrent human saves (Courtney's edits, Aug 31)
    await patchBoardCards(SBOARD.key, [], (blob9, bd9) => {
      // Match the column's tab LABEL against the cycle title, not just the first
      // word: "Nov PT II 2026" belongs to the column labelled "Nov PT II", and a
      // plain-prefix test would also hit "Nov PT I", which is its prefix.
      // The column's label may be abbreviated while the title spells the month
      // out, so expand the leading month on both sides before comparing.
      const expand9 = (v) => { const w = String(v || "").trim(); const f = w.split(/\s+/)[0] || ""; const full = MONTHS_S2.find((m) => m.toLowerCase() === f.toLowerCase()); if (full) return w; const ab = ABBR_S2[f.toLowerCase().replace(/\.$/, "")]; return ab ? ab + w.slice(f.length) : w; };
      const ttl9 = expand9(theme.title).toLowerCase();
      const pfx9 = (a, b) => !!b && (a === b || (a.startsWith(b) && a[b.length] === " "));
      const moLists9 = new Set(bd9.lists.filter((l) => { const lm = expand9(l.month).toLowerCase(); return !!lm && (pfx9(ttl9, lm) || pfx9(lm, ttl9)); }).map((l) => l.id));
      // On a next-cycle build, attaching to SOME other Grid card is worse than
      // attaching to none: Nov PT II's PDF landed on a Nov PT I card this way.
      const gridCard9 = nextS2
        ? bd9.cards.find((c) => /^grid\b/i.test(c.name || "") && moLists9.has(c.listId))
        : (bd9.cards.find((c) => /^grid\b/i.test(c.name || "") && moLists9.has(c.listId)) || bd9.cards.find((c) => /^grid\b/i.test(c.name || "")));
      if (gridCard9 && pdfUrl) { gridCard9.attachments = (gridCard9.attachments || []).filter((a) => !/Strategy Outline/i.test(a.name || "")); gridCard9.attachments.push({ id: "a" + Math.random().toString(36).slice(2, 9), name: theme.title + " Strategy Outline (PDF)", url: pdfUrl, type: "application/pdf" }); }
      const soList9 = bd9.lists.find((l) => /strategy outline/i.test(l.name || ""));
      if (!soList9) return;
      // ONE outline card per CYCLE, not per title. The Fold's title spans the
      // cycle's months and therefore MOVES — as posts are ticked off the first
      // undone post slides into the next month, and a re-date moves the last
      // one. Matching on the title alone minted a brand new card every time it
      // shifted and never retired the old one (Nov 12 2026: five cards and five
      // Drive PDFs for two cycles — hers: "why are there two brand strategy
      // docs???"). `cyc` is the stable key: which grid the cycle is, not what
      // it is called this week. Renaming in place keeps one card per cycle.
      const cyc9 = (Array.isArray(theme.range) && Number(theme.range[1]) > 21) ? "22-42" : "1-21";
      const titleRx9 = new RegExp("^Strategy Outline — " + theme.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      let sc9 = bd9.cards.find((c) => !c._deleted && c.listId === soList9.id && c.cyc === cyc9)
        || bd9.cards.find((c) => !c._deleted && c.listId === soList9.id && titleRx9.test(c.name || ""));
      if (!sc9) { sc9 = { id: "c" + Math.random().toString(36).slice(2, 10), listId: soList9.id, name: "Strategy Outline — " + theme.title, labels: [], members: [], attachments: [], links: [], done: false }; }
      sc9.cyc = cyc9;
      sc9.name = "Strategy Outline — " + theme.title; // the span moved → rename, never duplicate
      // any OTHER card already stamped with this cycle retires now. Only
      // stamped ones — an unstamped card may belong to the other cycle, and
      // the legacy strays were cleared by hand on Nov 12 2026.
      for (const c of bd9.cards) if (c !== sc9 && !c._deleted && c.listId === soList9.id && c.cyc === cyc9) { c._deleted = true; c._removedAt = Date.now(); }
      bd9.cards = bd9.cards.filter((c) => c !== sc9); bd9.cards.unshift(sc9); // current month always tops the column
      sc9.cover = pageUrls[0] || sc9.cover; sc9.desc = theme.body + (pdfUrl ? "\n\nPDF: " + pdfUrl : "") + "\n\nOpen the card and tap Present (or ⤢ on the tile) to read the outline full screen.";
      sc9.attachments = pageAtt.length ? [...pageAtt, ...pdfAtt] : [...(sc9.attachments || []).filter((a) => /^image\//.test(a.type || "")), ...pdfAtt];
    });
    await kvSet(stateKeyS, { sig, at: Date.now(), pdfUrl, pages: pageUrls });
    // captions changed → refresh the Google Doc backup too (her rule after the
    // Aug 26 caption loss: the doc is the standing off-app copy)
    if (process.env.PUBLISH_KEY) { try { const acCD = new AbortController(); setTimeout(() => acCD.abort(), 20000); await fetch(APP_ORIGIN + "/api/data?op=sisters_captions_doc", { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY }, signal: acCD.signal }).catch(() => {}); } catch (eCD) {} }
    res.json({ ok: true, built: true, pdfUrl, pages: pageUrls.length, pageErr, posts: postCards.length, allApproved });
    return;
  }
  // ── Guard-log reader (owner) — who tripped a shell/replay guard ──────────
  if (op === "guard_log" && req.method === "GET") {
    const authGL = await getAuthEarly(req);
    if (!ownerRole(authGL)) { res.status(403).json({ error: "Owner only." }); return; }
    res.json({ log: (await kvGet("sisters_guard_log")) || [] });
    return;
  }
  // ── Doc-snapshot ring reader (owner) — the raw doc texts the sync captured ─
  if (op === "captions_doc_snaps" && req.method === "GET") {
    const authSN = await getAuthEarly(req);
    if (!ownerRole(authSN)) { res.status(403).json({ error: "Owner only." }); return; }
    const snaps = (await kvGet("sisters_captions_doc_snaps")) || [];
    res.json({ snaps: snaps.map((s) => ({ at: s.at, atIso: new Date(s.at).toISOString(), len: (s.text || "").length, text: s.text })) });
    return;
  }
  // ── Captions + hashtags doc — ONE-WAY sync (doc → cards; push manual-only) ─
  // Her protocol (Aug 26, after Courtney's captions were lost): the shared
  // Google Doc is both the standing backup AND an editing surface — Courtney
  // writes captions/hashtags in the doc and they flow onto the matching Post
  // card; card edits flow back out. Merge is 3-way against the last-synced
  // base (state.base): a doc entry that changed since last sync wins its post,
  // otherwise the card is authoritative. Runs on every publish_due sweep
  // (~15 min) and after each strategy-PDF rebuild; callable directly.
  if (op === "sisters_captions_doc" && req.method === "POST") {
    const okKeyCB = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authCB = okKeyCB ? null : await getAuthEarly(req);
    if (!okKeyCB && !ownerRole(authCB)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const gtCB = await googleToken(); if (!gtCB) { res.json({ ok: false, error: "google_not_connected" }); return; }
    const DOC_CB = "1Do98h-x2dl4Wj8suLLHTXrm_2GSOmfN9nyUQhFRXLrI";
    const rawCB = await kvGet("lavalle_data"); const blobCB = Array.isArray(rawCB) ? rawCB[0] : rawCB;
    const bdCB = blobCB && blobCB.boards && blobCB.boards["lavalle-sisters"];
    if (!bdCB) { res.json({ ok: false }); return; }
    const schedCB = bdCB.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
    const postsCB = bdCB.cards.filter((c) => schedCB.includes(c.listId) && /^post\s*\d+/i.test(c.name || ""))
      .sort((a, b) => Number((/^post\s*(\d+)/i.exec(a.name) || [])[1] || 0) - Number((/^post\s*(\d+)/i.exec(b.name) || [])[1] || 0));
    const numCB = (c) => Number((/^post\s*(\d+)/i.exec(c.name) || [])[1] || 0);
    const stCB = (await kvGet("sisters_captions_doc_state")) || {};
    // 1. read the doc and parse Post blocks (captions may span lines)
    const rEx = await fetch("https://www.googleapis.com/drive/v3/files/" + DOC_CB + "/export?mimeType=text/plain&supportsAllDrives=true", { headers: { Authorization: "Bearer " + gtCB } });
    const docText = rEx.ok ? (await rEx.text()).replace(/^﻿/, "").replace(/\r/g, "") : "";
    const parsed = {};
    for (const m of docText.matchAll(/^Post\s+(\d+)[^\n]*\n(?:Caption:\s?([\s\S]*?))?\nHashtags:\s?([^\n]*)/gim)) {
      // \n{3,} collapse: Docs INFLATES newline runs on every push→export round
      // trip (a caption with stacked blank lines never compared equal again and
      // the sync ping-ponged on it — Post 10, Sep 2)
      const clean = (s) => String(s || "").trim().replace(/^\(none yet\)$/i, "").replace(/\s*—\s*/g, ", ").replace(/\n{3,}/g, "\n\n"); // captions never carry em dashes (house rule)
      parsed[Number(m[1])] = { c: clean(m[2]), h: String(m[3] || "").trim().replace(/^\(none yet\)$/i, "") };
    }
    // 2. pull: doc entries that changed since last sync win their post
    const base = stCB.base || null;
    let pulled = 0;
    const patchesCB = [];
    // keep the last few raw doc reads in KV (small ring) — the doc is her
    // command surface, so whatever was typed there must always be recoverable
    // even after Drive consolidates revisions
    try {
      if (docText) {
        const snaps = (await kvGet("sisters_captions_doc_snaps")) || [];
        if (!snaps.length || snaps[0].text !== docText) await kvSet("sisters_captions_doc_snaps", [{ at: Date.now(), text: docText }, ...snaps].slice(0, 6));
      }
    } catch (eSN) {}
    if (base && docText) {
      // compare both sides through the same normalizer so cleaning (em dashes,
      // trims) never reads as a phantom doc edit
      const nrm = (s) => String(s || "").trim().replace(/\s*—\s*/g, ", ").replace(/\n{3,}/g, "\n\n");
      for (const c of postsCB) {
        const n = numCB(c); const p = parsed[n]; const b0 = base[n];
        if (!p || !b0) continue;
        let dc = null, dh = null;
        // a BLANK doc entry never blanks a written caption — an empty parse is
        // far more likely a doc mishap (partial edit, broken block) than an
        // intentional erase; clearing is done in the app
        if (isCourtneyCard(c)) continue; // her words only (see isCourtneyCard)
        if (p.c !== nrm(b0.c) && p.c !== nrm(c.desc) && (p.c || !(c.desc || "").trim())) { c.desc = p.c; dc = p.c; pulled++; }
        if (p.h !== nrm(b0.h) && p.h !== nrm(c.tags) && (p.h || !(c.tags || "").trim())) { c.tags = p.h; dh = p.h; pulled++; }
        if (dc !== null || dh !== null) patchesCB.push({ id: c.id, apply: (fc) => { if (dc !== null) fc.desc = dc; if (dh !== null) fc.tags = dh; } });
      }
    }
    // Courtney's new hashtags get NOTED on the board's "Hashtags" card (her
    // ask, Aug 26): any tag on her 12 posts the card doesn't list yet is
    // appended under a "Courtney's additions" line — once ever (kv seen-set,
    // so Kiabeth can curate the card without tags re-appearing); #thefold
    // never (house rule).
    const notedCT = [];
    try {
      const hcCB = bdCB.cards.find((c) => /^hashtags\b/i.test((c.name || "").trim()));
      if (hcCB) {
        const isCcb = (c) => (c.labels || []).some((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() === "courtney");
        const seenCT = new Set(((await kvGet("sisters_courtney_tags_seen")) || []).map((t) => String(t).toLowerCase()));
        const inCard = new Set(((hcCB.desc || "").match(/#[a-z0-9_]+/gi) || []).map((t) => t.toLowerCase()));
        for (const c of postsCB) {
          if (!isCcb(c)) continue;
          for (const t of ((c.tags || "").match(/#[a-z0-9_]+/gi) || [])) {
            const tl = t.toLowerCase();
            if (tl === "#thefold" || inCard.has(tl) || seenCT.has(tl)) continue;
            notedCT.push(t); inCard.add(tl); seenCT.add(tl);
          }
        }
        if (notedCT.length) {
          if (/courtney's additions:/i.test(hcCB.desc || "")) hcCB.desc = hcCB.desc.replace(/(courtney's additions:[^\n]*)/i, (m0) => m0 + " " + notedCT.join(" "));
          else hcCB.desc = (hcCB.desc || "") + "\n\nCourtney's additions: " + notedCT.join(" ");
          await kvSet("sisters_courtney_tags_seen", [...seenCT]);
        }
      }
    } catch (eCT) {}
    if (pulled || notedCT.length) await patchBoardCards("lavalle-sisters", patchesCB, (blob9, bd9) => {
      if (!notedCT.length) return;
      const hc9 = bd9.cards.find((c) => /^hashtags\b/i.test((c.name || "").trim())); if (!hc9) return;
      const missing = notedCT.filter((t) => !((hc9.desc || "").toLowerCase().includes(t.toLowerCase())));
      if (!missing.length) return;
      if (/courtney's additions:/i.test(hc9.desc || "")) hc9.desc = hc9.desc.replace(/(courtney's additions:[^\n]*)/i, (m0) => m0 + " " + missing.join(" "));
      else hc9.desc = (hc9.desc || "") + "\n\nCourtney's additions: " + missing.join(" ");
    });
    // 2.5 Courtney to-do flags (her ask: BLUE titles for posts she still has to
    // update). KV sisters_captions_todo holds {n: {c,h}} — the values as of
    // flagging; when a post's caption/hashtags CHANGE from that snapshot the
    // flag self-clears and the title returns to black. Seed/replace the set by
    // POSTing {todo:[2,5,...]}.
    let todoCB = (await kvGet("sisters_captions_todo")) || {};
    if (Array.isArray((req.body || {}).todo)) {
      todoCB = {};
      for (const n0 of req.body.todo) { const c0 = postsCB.find((x) => numCB(x) === Number(n0)); if (c0) todoCB[Number(n0)] = { c: (c0.desc || "").trim(), h: (c0.tags || "").trim() }; }
      await kvSet("sisters_captions_todo", todoCB);
    }
    let todoChanged = false;
    for (const [nT, snap] of Object.entries(todoCB)) { const cT = postsCB.find((x) => numCB(x) === Number(nT)); if (!cT) continue; if ((cT.desc || "").trim() !== snap.c || (cT.tags || "").trim() !== snap.h) { delete todoCB[nT]; todoChanged = true; } }
    if (todoChanged) await kvSet("sisters_captions_todo", todoCB);
    // 3. push: rebuild the doc from the (possibly updated) cards — as HTML so
    // the blue to-do titles survive every rebuild (text export for the pull is
    // unaffected by color)
    const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    const lines = ["LAVALLE SISTERS — CAPTIONS + HASHTAGS", "Edit captions or hashtags right here (or on the card) — the app and this doc sync both ways every few minutes. Keep each post's Caption:/Hashtags: lines.", "Blue titles are still waiting on Courtney; they turn black on their own once the caption changes.", "Last synced: " + new Date().toISOString().slice(0, 16).replace("T", " ") + " UTC", ""];
    const htmlParts = lines.map((l) => l ? "<p>" + esc(l) + "</p>" : "<p>&nbsp;</p>");
    for (const c of postsCB) {
      const descOut = (c.desc || "").trim().replace(/\n{3,}/g, "\n\n"); // collapsed on the way out too, so push/export/pull agree
      lines.push(c.name);
      lines.push("Caption: " + (descOut || "(none yet)"));
      lines.push("Hashtags: " + ((c.tags || "").trim() || "(none yet)"));
      lines.push("");
      const isTodo = !!todoCB[numCB(c)];
      htmlParts.push("<p>" + (isTodo ? '<span style="color:#1155cc">' + esc(c.name) + "</span>" : esc(c.name)) + "</p>");
      htmlParts.push("<p>Caption: " + (esc(descOut || "(none yet)")).replace(/\n/g, "<br>") + "</p>");
      htmlParts.push("<p>Hashtags: " + esc((c.tags || "").trim() || "(none yet)") + "</p>");
      htmlParts.push("<p>&nbsp;</p>");
    }
    const nextText = lines.join("\n");
    // ONE-WAY SYNC (her rule, Sep 7: the doc is the source of truth and is
    // NEVER auto-written — the Sep 7 card wipe leaked into the doc through the
    // old two-way push and ate Courtney's captions). The app only PULLS from
    // the doc; the rewrite below runs ONLY on an explicit owner {push:true}
    // (used for deliberate rebuilds — e.g. after a restore, at her ask).
    const sigCB = createHash("sha256").update(lines.filter((l) => !/^Last synced:/.test(l)).join("\n") + "|todo:" + Object.keys(todoCB).sort().join(",")).digest("hex").slice(0, 12);
    let pushedCB = false;
    if ((req.body || {}).push === true && !okKeyCB) {
      const rUp = await fetch("https://www.googleapis.com/upload/drive/v3/files/" + DOC_CB + "?uploadType=media&supportsAllDrives=true", {
        method: "PATCH", headers: { Authorization: "Bearer " + gtCB, "Content-Type": "text/html; charset=utf-8" }, body: "<html><body>" + htmlParts.join("") + "</body></html>",
      });
      if (!rUp.ok) { const dUp = await rUp.json().catch(() => ({})); res.status(400).json({ error: "doc update failed: " + ((dUp.error && dUp.error.message) || rUp.status) }); return; }
      pushedCB = true;
    }
    // base tracks the DOC (what we last saw there), not the cards — with
    // one-way sync a card edited in-app must not read as a phantom doc change
    const nextBase = {}; for (const c of postsCB) { const nB = numCB(c); const pB = parsed[nB]; nextBase[nB] = pB ? { c: pB.c, h: pB.h } : { c: (c.desc || "").trim(), h: (c.tags || "").trim() }; }
    await kvSet("sisters_captions_doc_state", { sig: sigCB, base: nextBase, at: Date.now() });
    res.json({ ok: true, posts: postsCB.length, pulled, pushed: pushedCB, noted: notedCT });
    return;
  }
  // ── Post formats: face to camera / b-roll / carousel / static ─────────────
  // Recurring (pinger): watches the month's Reels + Carousels folders and the
  // root "Blerina Videos To Edit" / "Courtney videos to edit" folders; when
  // anything changes it re-reads every post's content (numbered final files
  // first, vision on the grid tile otherwise) and re-tags every card with
  // explicit IG · and TT · chips under her cadence rules:
  //   max 1-2 statics per cycle, statics are Instagram-only;
  //   where IG runs a static, TikTok runs a REEL (her rule Aug 26 — was carousel);
  //   carousels are fine on IG, but TikTok prefers a reel when one exists.
  if (op === "sisters_formats" && req.method === "POST") {
    const okKeyF = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authF = okKeyF ? null : await getAuthEarly(req);
    if (!okKeyF && !ownerRole(authF)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const bF = req.body || {};
    const gtF = await googleToken();
    if (!gtF) { res.json({ ok: false, error: "google_not_connected" }); return; }
    const lsF = async (fid) => (await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "' in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtF } })).json()).files || [];
    const rootF = await lsF(SBOARD.driveRootId);
    const monthF = String((await kvGet(SBOARD.monthDefaultKv)) || "September");
    const mFold = rootF.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === monthF.toLowerCase());
    const findSub = async (parent, rx) => parent ? (await lsF(parent.id || parent)).find((f) => f.mimeType === "application/vnd.google-apps.folder" && rx.test((f.name || "").trim())) : null;
    const reelsF = mFold ? await findSub(mFold, /^reels$/i) : null;
    const carF = mFold ? await findSub(mFold, /^carousels$/i) : null;
    const reelFiles = reelsF ? await lsF(reelsF.id) : [];
    const carFiles = carF ? await lsF(carF.id) : [];
    // the editors' delivery folders: any change re-triggers classification
    const editNames = [];
    for (const f of rootF) {
      if (!/(blerina|courtney).*(edit)/i.test(f.name || "")) continue;
      const l1 = await lsF(f.id);
      for (const k of l1) { editNames.push(k.name); if (k.mimeType === "application/vnd.google-apps.folder") { (await lsF(k.id)).forEach((x) => editNames.push(k.name + "/" + x.name)); } }
    }
    const numOf = (n) => { const m = /^#?\s*(\d+)/.exec((n || "").trim()); return m ? parseInt(m[1], 10) : null; };
    const reelByN = {}; reelFiles.forEach((f) => { const n = numOf(f.name); if (n) reelByN[n] = true; });
    const carByN = {}; carFiles.forEach((f) => { const n = numOf(f.name); if (n) carByN[n] = true; });
    const g1F = (await kvGet("sisters_grid_tiles_1" + SBOARD.kvSuffix)) || { tiles: [] };
    const g2F = (await kvGet("sisters_grid_tiles_2" + SBOARD.kvSuffix)) || { tiles: [] };
    const tilesF = [...(g1F.tiles || []), ...(g2F.tiles || [])];
    const sigF = createHash("sha256").update(JSON.stringify([tilesF.map((t) => t.cover + t.tag), Object.keys(reelByN), Object.keys(carByN), editNames.sort()])).digest("hex").slice(0, 12);
    const stF = (await kvGet("sisters_formats_state" + SBOARD.kvSuffix)) || {};
    if (!bF.force && stF.sig === sigF) { res.json({ ok: true, skipped: true }); return; }
    // vision: what is each tile — face to camera, b-roll, or a product/static still?
    let tileStyle = stF.sig && stF.tileStyles && stF.tilesHash === createHash("sha256").update(JSON.stringify(tilesF.map((t) => t.cover))).digest("hex").slice(0, 12) ? stF.tileStyles : null;
    const akeyF = process.env.ANTHROPIC_API_KEY;
    if (!tileStyle && akeyF && tilesF.length) {
      tileStyle = {};
      try {
        const JimpF = (await import("jimp")).default;
        for (let batch = 0; batch < tilesF.length; batch += 14) {
          const chunk = tilesF.slice(batch, batch + 14);
          const contentF = [];
          const idxs = [];
          for (let i = 0; i < chunk.length; i++) {
            try {
              const u = /^https?:/.test(chunk[i].cover) ? chunk[i].cover : APP_ORIGIN + chunk[i].cover;
              const rb = await fetch(u); if (!rb.ok) continue;
              const im = await JimpF.read(Buffer.from(await rb.arrayBuffer())); im.resize(260, JimpF.AUTO); im.quality(68);
              contentF.push({ type: "text", text: "Tile " + (batch + i + 1) + ":" });
              contentF.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: (await im.getBufferAsync(JimpF.MIME_JPEG)).toString("base64") } });
              idxs.push(batch + i + 1);
            } catch (e1) {}
          }
          if (!idxs.length) continue;
          contentF.push({ type: "text", text: 'These are Instagram grid tiles. Classify each: "face" (a person talking or looking to camera, face prominent), "broll" (lifestyle or scene moment, people incidental or partial), or "still" (product or garment photo that would run as a static image). Return ONLY JSON: {"tiles":[{"i":1,"style":"face"}]} covering every tile shown.' });
          const rF = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": akeyF, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 900, messages: [{ role: "user", content: contentF }] }) });
          const dF = await rF.json(); if (dF && dF.error) throw new Error(dF.error.message || "api error");
          const tF = (dF.content || []).map((c) => c.text || "").join("");
          const pF = JSON.parse(tF.slice(tF.indexOf("{"), tF.lastIndexOf("}") + 1));
          (pF.tiles || []).forEach((x) => { if (["face", "broll", "still"].includes(x.style)) tileStyle[Number(x.i)] = x.style; });
        }
      } catch (eF) { if (!Object.keys(tileStyle || {}).length) tileStyle = null; }
    }
    // Courtney's 12: her pick rules the format, SAME on both channels. She may
    // have named it already (reel/carousel in the concept) and can switch it on
    // the card any time (card.fmt) — colors stay locked to the platform chips.
    const rawF = await kvGet("lavalle_data"); const blobF = Array.isArray(rawF) ? rawF[0] : rawF;
    const bdF = blobF && blobF.boards && blobF.boards[SBOARD.key];
    const cardByN = {};
    if (bdF) {
      const schedF0 = bdF.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
      bdF.cards.forEach((c) => { if (schedF0.includes(c.listId)) { const m = /^Post (\d+)\b/.exec(c.name || ""); if (m) cardByN[parseInt(m[1], 10)] = c; } });
    }
    const cFmtOf = (c) => {
      if (!c) return "Reel";
      if (c.fmt === "Carousel" || c.fmt === "Reel") return c.fmt;
      const t = ((c.name || "") + " " + (c.desc || "")).toLowerCase();
      if (/carousel/.test(t)) return "Carousel";
      return "Reel";
    };
    // decide each post's IG + TT formats
    // Sarah's rule: TikTok wants mainly face-to-camera daily. Courtney covers 12
    // of the 42 days, so OUR posts default to TT · FTC — with a few
    // deliberate b-roll/carousel exceptions — while Instagram (where heavy FTC
    // underperforms) keeps the b-roll / carousel / static read of the same slot.
    // Her rules (Oct 21-22 2026): everything is a REEL — statics and carousels
    // are no longer options, and channel-split chips (IG · / TT · ) are retired.
    // One tag per card: "Reel (FTC)" for face-to-camera, "Reel (BRoll)" for
    // everything else. Courtney's posts carry her name label + Reel (BRoll).
    const formats = {};
    for (let n = 1; n <= tilesF.length; n++) {
      const style = (tileStyle && tileStyle[n]) || null;
      const isC = tilesF[n - 1] && tilesF[n - 1].tag === "C";
      if (isC) { formats[n] = "Reel (BRoll)"; continue; }
      if (style === "face") formats[n] = "Reel (FTC)";
      else if (style) formats[n] = "Reel (BRoll)"; // b-roll and stills both run as b-roll reels
      // nothing known yet — leave the card untagged
    }
    // write the tags onto the cards — strip every legacy chip (IG ·, TT ·,
    // Static, Carousel) and any stale Reel tag, keep Courtney + sister labels.
    let tagged = 0;
    const patchesF = [];
    if (bdF) {
      const schedF = bdF.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
      const isLegacy = (nm) => /^(IG|TT)\s*\u00b7/i.test(nm) || /^(static|carousel)\b/i.test(nm) || /^Reel \((FTC|BRoll)\)$/i.test(nm);
      // A format Courtney picked ON THE CARD outranks the vision read. Without
      // this the sweep re-tagged her Carousel as a Reel within 15 minutes, which
      // is why she reported (Nov 23 2026) that she could not add one at all.
      const pickedFmt = (c) => (c && c.fmt === "Carousel") ? "Carousel" : null;
      for (const c of bdF.cards) {
        if (!schedF.includes(c.listId)) continue;
        const m = /^Post (\d+)\b/.exec(c.name || ""); if (!m) continue;
        const f = pickedFmt(c) || formats[parseInt(m[1], 10)]; if (!f) continue;
        const add = [{ n: f, c: f === "Carousel" ? "#CFC6D9" : f === "Reel (FTC)" ? "#C9BFAF" : "#D9CFC1" }];
        const keep = (c.labels || []).filter((lb) => { const nm = (typeof lb === "string" ? lb : (lb && lb.n)) || ""; return !isLegacy(nm); });
        const court = keep.filter((lb) => ((typeof lb === "string" ? lb : lb.n) || "").toLowerCase() === "courtney");
        const rest = keep.filter((lb) => ((typeof lb === "string" ? lb : lb.n) || "").toLowerCase() !== "courtney");
        const next = [...court, ...add, ...rest];
        if (JSON.stringify(next) !== JSON.stringify(c.labels || [])) {
          c.labels = next; tagged++;
          patchesF.push({ id: c.id, apply: (fc) => { const kp = (fc.labels || []).filter((lb) => { const nm = (typeof lb === "string" ? lb : (lb && lb.n)) || ""; return !isLegacy(nm); }); const ct = kp.filter((lb) => ((typeof lb === "string" ? lb : lb.n) || "").toLowerCase() === "courtney"); const rs = kp.filter((lb) => ((typeof lb === "string" ? lb : lb.n) || "").toLowerCase() !== "courtney"); fc.labels = [...ct, ...add, ...rs]; } });
        }
      }
      if (tagged) await patchBoardCards(SBOARD.key, patchesF);
    }
    await kvSet("sisters_formats_state" + SBOARD.kvSuffix, { sig: sigF, at: Date.now(), tileStyles: tileStyle || undefined, tilesHash: createHash("sha256").update(JSON.stringify(tilesF.map((t) => t.cover))).digest("hex").slice(0, 12) });
    res.json({ ok: true, month: monthF, reels: Object.keys(reelByN).length, carousels: Object.keys(carByN).length, classified: tileStyle ? Object.keys(tileStyle).length : 0, statics: staticCount, tagged });
    return;
  }

  // ── Next-month theme: analytics-driven, feedback-adjusting ────────────────
  // RETIRED from the pinger Sep 28 2026 (her call: the review-chain card is not
  // needed) — the op stays callable by hand but nothing schedules it.
  // The Theme card explains itself (analytics factors + charts on the card),
  // takes team feedback (Sarah), and RE-EVALUATES the theme the moment a
  // comment lands: every adjustment is credited to its person and rendered
  // bold in the card. Refreshes monthly with new numbers; skips the expensive
  // pass when nothing changed. Any signed-in member may trigger it.
  if (op === "sisters_theme_card" && req.method === "POST") {
    const okKeyT2 = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authT3 = okKeyT2 ? null : await getAuthEarly(req);
    if (!okKeyT2 && !authT3) { res.status(401).json({ error: "Locked." }); return; }
    const bT4 = req.body || {};
    const noDashT = (x) => String(x || "").replace(/\s*[—–]\s*/g, (m, off, str) => (/^[A-Z]/.test(str.slice(off + m.length)) ? ". " : ", ")).replace(/\.\s*\./g, ".").trim();
    const nowT = new Date(); const nextM = new Date(Date.UTC(nowT.getUTCFullYear(), nowT.getUTCMonth() + 1, 1));
    const MON2 = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const label = MON2[nextM.getUTCMonth()] + " " + nextM.getUTCFullYear();
    const rawT3 = await kvGet("lavalle_data"); const blobT3 = Array.isArray(rawT3) ? rawT3[0] : rawT3;
    const bdT3 = blobT3 && blobT3.boards && blobT3.boards[SBOARD.key];
    if (!bdT3) { res.json({ ok: false }); return; }
    const soL = bdT3.lists.find((l) => /strategy outline/i.test(l.name || "")) || bdT3.lists[0];
    let tc = bdT3.cards.find((c) => c.listId === soL.id && /^Theme — /i.test(c.name || "") && (c.name || "").includes(label));
    if (!tc) { tc = { id: "c" + Math.random().toString(36).slice(2, 10), listId: soL.id, name: "Theme — " + label + " (proposed)", labels: [], members: [], attachments: [], links: [], comments: [], done: false }; bdT3.cards.unshift(tc); }
    tc.comments = tc.comments || [];
    // feedback arrives here (not via autosave) so the re-evaluation can never race it
    if (bT4.feedback && String(bT4.feedback).trim()) {
      tc.comments.push({ id: "cm" + Math.random().toString(36).slice(2, 9), by: (authT3 && authT3.name) || (ownerRole(authT3) ? "Kiabeth Cook" : "Team"), text: String(bT4.feedback).trim().slice(0, 500), at: new Date().toISOString() });
    }
    const feedback = tc.comments.filter((c) => !c.sys && c.text).map((c) => ({ by: c.by || "Team", text: c.text }));
    // Review flow: proposed -> Sarah reviews -> her comment hands it to Kiabeth +
    // Kiaredza -> approval drops "(proposed)" so the card is simply the month's
    // Theme. The stage rides as a quiet white chip on the card face.
    const setStage = (stage) => {
      tc.themeData = tc.themeData || {};
      tc.themeData.stage = stage;
      // Sarah came off this board Nov 19 2026 — her review stage is retired, so
      // a card that would have gone to her now reads as the owners' review.
      const chip = (stage === "sarah" || stage === "owners") ? "Kiabeth + Kiaredza · ready for review" : null;
      tc.labels = (tc.labels || []).filter((lb) => !/ready for review/i.test((typeof lb === "string" ? lb : (lb && lb.n)) || ""));
      if (chip) tc.labels = [{ n: chip, c: "#FFFFFF" }, ...tc.labels];
      tc.name = (stage === "approved" ? "Theme — " + label : "Theme — " + label + " (proposed)");
    };
    if (bT4.approve) {
      const canApprove = ownerRole(authT3) || /kiaredza/i.test((authT3 && authT3.name) || "");
      if (!canApprove) { res.status(403).json({ error: "Only Kiabeth or Kiaredza can approve the theme." }); return; }
      setStage("approved");
      await kvSet("lavalle_data", blobT3);
      res.json({ ok: true, approved: true, label });
      return;
    }
    if (bT4.feedback) setStage("owners");
    const stT = (await kvGet("sisters_theme_state" + SBOARD.kvSuffix)) || {};
    const needT = !!bT4.force || !!bT4.feedback || stT.month !== label || !tc.themeData || (Date.now() - (stT.at || 0)) > 6 * 86400000 || (stT.feedbackCount || 0) !== feedback.length;
    if (!needT) { await kvSet("lavalle_data", blobT3); res.json({ ok: true, skipped: true, label }); return; }
    // analytics
    const accts = Object.values(igAccounts(await kvGet("instagram_oauth")));
    const base = "https://graph.instagram.com/v23.0";
    const rows = [];
    for (const t of accts) {
      if (!SBOARD.igMatch.test(t.username || "")) continue;
      try {
        const media = await (await fetch(`${base}/me/media?fields=id,caption,media_type,media_product_type,like_count,comments_count,timestamp,permalink,thumbnail_url,media_url&limit=30&access_token=${encodeURIComponent(t.access_token)}`)).json();
        for (const m of (media.data || [])) {
          let saved = null, reach = null;
          try { const d = await (await fetch(`${base}/${m.id}/insights?metric=saved,reach&access_token=${encodeURIComponent(t.access_token)}`)).json(); (d.data || []).forEach((x) => { if (x.name === "saved") saved = x.values?.[0]?.value ?? null; if (x.name === "reach") reach = x.values?.[0]?.value ?? null; }); } catch (e0) {}
          rows.push({ caption: (m.caption || "").replace(/#[\wÀ-ɏ]+/g, "").slice(0, 160), kind: m.media_product_type === "REELS" || m.media_type === "VIDEO" ? "Reel" : m.media_type === "CAROUSEL_ALBUM" ? "Carousel" : "Static", likes: m.like_count || 0, comments: m.comments_count || 0, saved, reach, at: m.timestamp, thumb: m.thumbnail_url || m.media_url || null, url: m.permalink || null });
        }
      } catch (e) {}
    }
    const score = (r) => (r.saved || 0) * 3 + r.likes + r.comments * 2;
    const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    const agg = rows.length ? {
      posts: rows.length,
      avg: { likes: Math.round(mean(rows.map((r) => r.likes))), comments: Math.round(mean(rows.map((r) => r.comments)) * 10) / 10, saved: rows.some((r) => r.saved != null) ? Math.round(mean(rows.filter((r) => r.saved != null).map((r) => r.saved))) : null, reach: rows.some((r) => r.reach != null) ? Math.round(mean(rows.filter((r) => r.reach != null).map((r) => r.reach))) : null },
      formats: ["Reel", "Carousel", "Static"].map((k) => { const r2 = rows.filter((r) => r.kind === k); return { kind: k, count: r2.length, avgEngagement: r2.length ? Math.round(mean(r2.map(score))) : 0 }; }).filter((f) => f.count > 0),
    } : null;
    // Style read (her question: face to camera vs b-roll): classify each post's
    // thumbnail with vision, then compare performance by style.
    const key = process.env.ANTHROPIC_API_KEY;
    if (key && rows.length) {
      try {
        const withThumb = rows.filter((r) => r.thumb).slice(0, 14);
        if (withThumb.length >= 4) {
          // base64 thumbnails: Anthropic's fetcher can't always reach the signed
          // Instagram CDN URLs, so we fetch + shrink them server-side instead.
          const JimpT = (await import("jimp")).default;
          const contentS = [];
          for (let i = 0; i < withThumb.length; i++) {
            try {
              const rb = await fetch(withThumb[i].thumb); if (!rb.ok) continue;
              const im = await JimpT.read(Buffer.from(await rb.arrayBuffer()));
              im.resize(280, JimpT.AUTO); im.quality(70);
              const b64 = (await im.getBufferAsync(JimpT.MIME_JPEG)).toString("base64");
              contentS.push({ type: "text", text: "Post " + (i + 1) + ":" });
              contentS.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64 } });
            } catch (eT) {}
          }
          contentS.push({ type: "text", text: 'Classify each post: "face" (person talking or looking to camera, face prominent), "broll" (lifestyle or scene footage, people incidental or partial), or "product" (product or garment still, no people). Return ONLY JSON: {"posts":[{"i":1,"style":"face"}]} covering every post.' });
          const rS = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 900, messages: [{ role: "user", content: contentS }] }) });
          const dS = await rS.json();
          if (dS && dS.error) throw new Error("api: " + (dS.error.message || dS.error.type || "error"));
          const tS = (dS.content || []).map((c) => c.text || "").join("");
          const pS = JSON.parse(tS.slice(tS.indexOf("{"), tS.lastIndexOf("}") + 1));
          (pS.posts || []).forEach((x) => { const r = withThumb[Number(x.i) - 1]; if (r && ["face", "broll", "product"].includes(x.style)) r.style = x.style; });
        }
      } catch (eS) { var styleErr0 = String((eS && eS.message) || eS).slice(0, 200); }
    }
    const styleDbg = { thumbs: rows.filter((r) => r.thumb).length, classified: rows.filter((r) => r.style).length, err: typeof styleErr0 !== "undefined" ? styleErr0 : null };
    // The posts behind the stats: numbered, linkable examples for every group
    // so the team can open the exact Instagram post a number came from.
    const rowsRanked = [...rows].sort((a, b) => score(b) - score(a));
    rowsRanked.forEach((r, i) => { r.n = i + 1; });
    const exampleOf = (r) => ({ n: r.n, kind: r.kind, style: r.style || null, likes: r.likes, comments: r.comments, saved: r.saved, reach: r.reach, caption: (r.caption || "").slice(0, 90) || "(no caption)", url: r.url || null });
    const STYLE_LABEL = { face: "Face to camera", broll: "B-roll", product: "Product still" };
    const styles = ["face", "broll", "product"].map((k) => { const r2 = rowsRanked.filter((r) => r.style === k); return { style: STYLE_LABEL[k], count: r2.length, avgEngagement: r2.length ? Math.round(r2.map(score).reduce((a, b) => a + b, 0) / r2.length) : 0, examples: r2.slice(0, 4).map(exampleOf) }; }).filter((x) => x.count > 0);
    if (agg && styles.length) agg.styles = styles;
    if (agg) {
      agg.examples = rowsRanked.slice(0, 12).map(exampleOf);
      agg.formats = (agg.formats || []).map((f) => ({ ...f, examples: rowsRanked.filter((r) => r.kind === f.kind).slice(0, 4).map(exampleOf) }));
    }
    let analysis = null;
    if (key) {
      const fbTxt = feedback.length ? "\n\nTEAM FEEDBACK TO HONOUR (each item must visibly shape the theme; answer each with ONE short adjustment line credited to that person):\n" + feedback.map((f) => "- " + f.by + ": " + f.text).join("\n") : "";
      const prompt = "You are the content strategist for @lavallesisters (two sisters running a quiet-luxury womenswear brand, The Fold, and a clean refillable body-care/candle brand, Lavalle Haus). Recent Instagram posts with performance (likes, comments, saves, reach):\n" + (rows.length ? rows.sort((a, b) => score(b) - score(a)).slice(0, 20).map((r) => `${r.n}) [${r.kind}${r.style ? " (" + (r.style === "face" ? "face to camera" : r.style === "broll" ? "b-roll" : "product still") + ")" : ""}] likes ${r.likes}, comments ${r.comments}, saved ${r.saved ?? "?"}, reach ${r.reach ?? "?"}: ${r.caption}`).join("\n") : "(no analytics available yet)") + fbTxt + "\n\nIdentify the top-performing TOPICS (not individual posts) with a strength score, then propose ONE theme for " + label + " in the brands' calm, considered register. Everything SHORT and bullet-ready: no sentence longer than about 15 words. Plain punctuation only, never an em dash. Credit adjustments using each person's exact name from the feedback list. If face to camera vs b-roll performance differs, say so in the why bullets with numbers. Return ONLY JSON: {\"topTopics\":[{\"topic\":\"…\",\"strength\":1-10,\"examples\":[postNumbers]},{…},{…}],\"theme\":\"3-6 word theme title\",\"why\":[\"short bullet\",\"short bullet\",\"short bullet\"],\"pillars\":[\"…\",\"…\",\"…\",\"…\"],\"actions\":[\"short action item to discuss\",\"…\",\"…\"],\"formatMix\":\"one short sentence on reels/carousels/statics\",\"adjustments\":[{\"by\":\"exact name\",\"note\":\"one short sentence: how their feedback changed the theme\"}]}";
      try {
        const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1000, messages: [{ role: "user", content: prompt }] }) });
        const j = await r.json(); const txt = (j.content || []).map((c) => c.text || "").join("");
        const m = txt.match(/\{[\s\S]*\}/); if (m) analysis = JSON.parse(m[0]);
      } catch (e) {}
    }
    if (analysis) {
      const adj = (analysis.adjustments || []).map((a) => ({ by: String(a.by || "Team").slice(0, 60), note: noDashT(a.note) })).filter((a) => a.note);
      tc.themeData = {
        month: label, generatedAt: new Date().toISOString(), analytics: agg,
        topTopics: (analysis.topTopics || []).map((t) => (typeof t === "string" ? { topic: noDashT(t), strength: 7, examples: [] } : { topic: noDashT(t.topic), strength: Math.max(1, Math.min(10, Number(t.strength) || 5)), examples: (Array.isArray(t.examples) ? t.examples : []).map(Number).filter((x) => x >= 1).slice(0, 4) })).slice(0, 5),
        theme: noDashT(analysis.theme),
        why: (analysis.why || (analysis.rationale ? [analysis.rationale] : [])).map(noDashT).filter(Boolean).slice(0, 4),
        pillars: (analysis.pillars || []).map(noDashT).filter(Boolean).slice(0, 6),
        actions: (analysis.actions || []).map(noDashT).filter(Boolean).slice(0, 5),
        formatMix: noDashT(analysis.formatMix), adjustments: adj,
      };
      tc.desc = "Proposed theme: " + tc.themeData.theme + (tc.themeData.why.length ? "\n\nWhy:\n" + tc.themeData.why.map((x) => "• " + x).join("\n") : "") + (tc.themeData.actions.length ? "\n\nTo discuss:\n" + tc.themeData.actions.map((x) => "• " + x).join("\n") : "") + (tc.themeData.pillars.length ? "\n\nPillars:\n" + tc.themeData.pillars.map((x) => "• " + x).join("\n") : "") + (tc.themeData.formatMix ? "\n\nFormat mix: " + tc.themeData.formatMix : "") + (adj.length ? "\n\nAdjusted for the team:\n" + adj.map((a) => "• " + a.note + " (" + a.by + ")").join("\n") : "");
    } else if (!tc.themeData) {
      tc.desc = "Analytics aren't connected for @lavallesisters yet (or no posts returned), so no performance-based theme could be drawn. Connect Instagram for the Sisters account and this card fills itself in.";
    }
    if (!(tc.themeData && (tc.themeData.stage === "owners" || tc.themeData.stage === "approved"))) setStage("owners");
    // the IG + Claude passes above are slow — write onto the FRESH blob
    await patchBoardCards(SBOARD.key, [{ id: tc.id, append: tc, apply: (fc) => { fc.name = tc.name; fc.desc = tc.desc; fc.labels = tc.labels; fc.themeData = tc.themeData; } }]);
    await kvSet("sisters_theme_state" + SBOARD.kvSuffix, { at: Date.now(), month: label, feedbackCount: feedback.length });
    res.json({ ok: true, label, posts: rows.length, styleDbg, theme: tc.themeData && tc.themeData.theme, adjustments: tc.themeData && tc.themeData.adjustments ? tc.themeData.adjustments.length : 0 });
    return;
  }
  // ── Sarah's sheet comments → proposed script rewrites on the cards ────────
  // "Lavalle Sisters - FTC Scripts" is the script source for every face-to-
  // camera post. Sarah reviews it inside Google Sheets and leaves anchored
  // comments on cells. This reads those comments, works out which post and
  // which field each one is about, and writes a PROPOSED rewrite onto the card.
  // Her two rules (Sep 16 2026): PROPOSE, NEVER REPLACE — the live text is left
  // alone until she accepts it; and CARD ONLY — nothing is ever written back
  // into Sarah's sheet.
  // Not every comment is a rewrite: "actually SHOW THIS ie you tying the top on
  // yourself" is a filming direction. Those are classified out and listed as
  // directions instead of quietly rewriting copy nobody asked to change.
  const FTC_SHEET_ID = "1kU0-LuI68MgjqPKYzTXdmI1FLCs24lnbJW_m1kY1oTQ";
  // Matched against the sheet's OWN header row, so an inserted column can't
  // silently shift the mapping the way a hard-coded letter would.
  const FTC_FIELDS = [
    { rx: /script title/i,   key: "name",   label: "Script title" },
    { rx: /on screen/i,      key: "hook",   label: "On-screen hook" },
    { rx: /open \(spoken/i,  key: "intro",  label: "Open (spoken hook)" },
    { rx: /nugget\s*1/i,     key: "point1", label: "Nugget 1" },
    { rx: /nugget\s*2/i,     key: "point2", label: "Nugget 2" },
    { rx: /^close/i,         key: "close",  label: "Close" },
    { rx: /caption/i,        key: "desc",   label: "Caption + hashtags" },
  ];
  const FTC_BEAT = { intro: "intro", point1: "point1", point2: "point2", close: "close" };
  const colA1 = (i) => { let s = "", n = i; for (;;) { s = String.fromCharCode(65 + (n % 26)) + s; n = Math.floor(n / 26) - 1; if (n < 0) break; } return s; };

  if (op === "sisters_ftc_sync" && req.method === "POST") {
    const okKeyF = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authF = okKeyF ? null : await getAuthEarly(req);
    if (!okKeyF && !ownerRole(authF)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const gtF = await googleToken(); if (!gtF) { res.json({ ok: false, error: "google_not_connected" }); return; }
    let lastErrF = null;
    const gjF = async (u) => { try { const r = await fetch(u, { headers: { Authorization: "Bearer " + gtF } }); if (!r.ok) { lastErrF = r.status + " " + (await r.text()).slice(0, 300); return null; } return await r.json(); } catch (e) { lastErrF = String(e && e.message || e); return null; } };

    // 1. Tabs. Only the two script tabs carry post rows; "Sarah's questions" is
    //    research and has no cards behind it.
    //    The Sheets API is the clean read, but it is a separate API that has to
    //    be switched on in the Google Cloud project. Until it is, fall back to
    //    the CSV export, which the plain Drive scope already allows — hence the
    //    two named tabs below rather than a live tab listing.
    const metaF = await gjF(`https://sheets.googleapis.com/v4/spreadsheets/${FTC_SHEET_ID}?fields=sheets(properties(sheetId,title))`);
    const sheetsApi = !!(metaF && metaF.sheets);
    const tabsF = sheetsApi
      ? metaF.sheets.map((s) => s.properties).filter((p) => /kiabeth|kiaredza/i.test(p.title || "")).map((p) => ({ title: p.title, gid: String(p.sheetId) }))
      : [{ title: "Kiabeth", gid: "1100820638" }, { title: "Kiaredza", gid: null }];
    // Minimal CSV reader: quoted fields, doubled quotes, newlines inside cells.
    const parseCsv = (txt) => {
      const rows = []; let row = [], cell = "", q = false;
      for (let i = 0; i < txt.length; i++) {
        const ch = txt[i];
        if (q) { if (ch === '"') { if (txt[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; }
        else if (ch === '"') q = true;
        else if (ch === ",") { row.push(cell); cell = ""; }
        else if (ch === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
        else if (ch !== "\r") cell += ch;
      }
      if (cell.length || row.length) { row.push(cell); rows.push(row); }
      return rows;
    };
    const csvF = async (t) => {
      const urls = t.gid
        ? [`https://docs.google.com/spreadsheets/d/${FTC_SHEET_ID}/export?format=csv&gid=${t.gid}`, `https://docs.google.com/spreadsheets/d/${FTC_SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(t.title)}`]
        : [`https://docs.google.com/spreadsheets/d/${FTC_SHEET_ID}/gviz/tq?tqx=out:csv&sheet=${encodeURIComponent(t.title)}`];
      for (const u of urls) {
        try { const r = await fetch(u, { headers: { Authorization: "Bearer " + gtF } }); if (!r.ok) { lastErrF = r.status + " csv " + u.slice(-40); continue; } const txt = await r.text(); if (txt && /script title/i.test(txt)) return parseCsv(txt); } catch (e) { lastErrF = String(e && e.message || e); }
      }
      return null;
    };

    // 2. Values per tab, and the header row located by name.
    const grids = {};
    for (const t of tabsF) {
      let rows = null;
      if (sheetsApi) {
        const vr = await gjF(`https://sheets.googleapis.com/v4/spreadsheets/${FTC_SHEET_ID}/values/${encodeURIComponent("'" + t.title + "'!A1:Z400")}`);
        rows = (vr && vr.values) || null;
      }
      if (!rows) rows = await csvF(t);
      if (!rows) continue;
      const hIdx = rows.findIndex((r) => (r || []).some((c) => /script title/i.test(String(c || ""))));
      if (hIdx < 0) continue;
      const header = rows[hIdx].map((c) => String(c || "").trim());
      const colOf = {};
      for (const f of FTC_FIELDS) { const i = header.findIndex((h) => f.rx.test(h)); if (i >= 0) colOf[i] = f; }
      const postCol = header.findIndex((h) => /^post$/i.test(h));
      grids[t.gid || t.title] = { title: t.title, rows, hIdx, colOf, postCol };
    }
    if (!Object.keys(grids).length) { res.json({ ok: false, error: "no_script_tabs", detail: lastErrF }); return; }

    // 3. Sarah's comments. Anchors on Sheets carry the gid + cell range, but the
    //    format is not contractual — so every anchor is checked against the
    //    quoted cell text, and anything that doesn't line up is located by
    //    searching for the quoted text instead.
    let cm = [], pageF = null, cmErr = null;
    do {
      const u = `https://www.googleapis.com/drive/v3/comments?fileId=${FTC_SHEET_ID}&fields=nextPageToken,comments(id,content,resolved,modifiedTime,anchor,quotedFileContent(value),author(displayName),replies(content,author(displayName)))&pageSize=100&includeDeleted=false` + (pageF ? "&pageToken=" + pageF : "");
      const d = await gjF(u); if (!d) { cmErr = lastErrF; break; }
      cm = cm.concat(d.comments || []); pageF = d.nextPageToken || null;
    } while (pageF && cm.length < 400);

    const locate = (c) => {
      const quoted = String((c.quotedFileContent && c.quotedFileContent.value) || "").trim();
      const nums = String(c.anchor || "").match(/"range"\s*:\s*"([\d.]+)"/);
      if (nums) {
        const p = nums[1].split(".").map((n) => parseInt(n, 10));
        const g = grids[String(p[0])];
        if (g && p.length >= 5) {
          const r = p[1], col = p[3];
          const cell = String(((g.rows[r] || [])[col]) || "").trim();
          if (!quoted || (cell && (cell === quoted || cell.includes(quoted) || quoted.includes(cell)))) return { gid: String(p[0]), row: r, col };
        }
      }
      if (!quoted) return null;
      for (const gid of Object.keys(grids)) {
        const g = grids[gid];
        for (let r = g.hIdx + 1; r < g.rows.length; r++) {
          const row = g.rows[r] || [];
          for (let col = 0; col < row.length; col++) {
            const v = String(row[col] || "").trim();
            if (v && (v === quoted || v.includes(quoted))) return { gid, row: r, col };
          }
        }
      }
      return null;
    };

    // 4. Group the live comments by post row.
    const stF = (await kvGet("sisters_ftc_state")) || { seen: {} };
    const seen = stF.seen || {};
    const byRow = new Map();
    let unplaced = 0;
    for (const c of cm) {
      if (c.resolved) continue;
      const loc = locate(c); if (!loc) { unplaced++; continue; }
      const g = grids[loc.gid]; if (!g || loc.row <= g.hIdx) continue;
      const k = loc.gid + ":" + loc.row;
      if (!byRow.has(k)) byRow.set(k, { gid: loc.gid, row: loc.row, items: [] });
      byRow.get(k).items.push({
        id: c.id, at: c.modifiedTime || "", col: loc.col,
        field: (g.colOf[loc.col] && g.colOf[loc.col].key) || null,
        fieldLabel: (g.colOf[loc.col] && g.colOf[loc.col].label) || (g.rows[g.hIdx] || [])[loc.col] || "the row",
        cell: colA1(loc.col) + (loc.row + 1),
        by: (c.author && c.author.displayName) || "Sarah",
        text: [String(c.content || "").trim(), ...((c.replies || []).map((r) => ((r.author && r.author.displayName) || "") + ": " + String(r.content || "").trim()))].filter(Boolean).join("\n"),
      });
    }

    // 5. Only rows carrying comment traffic we haven't already proposed against.
    const rawF = await kvGet("lavalle_data"); const blobF = Array.isArray(rawF) ? rawF[0] : rawF;
    const bdF = blobF && blobF.boards && blobF.boards["lavalle-sisters"];
    if (!bdF) { res.json({ ok: false, error: "no_board" }); return; }
    // 5a. Seed. A freshly written post card starts empty and the sheet is the
    //     script source, so fill it in — but only fields that are still blank,
    //     and only once per row revision, so nothing typed by hand is lost.
    const seeded = stF.seeded || {};
    let filled = 0;
    for (const gid of Object.keys(grids)) {
      const g = grids[gid];
      for (let r = g.hIdx + 1; r < g.rows.length; r++) {
        const row = g.rows[r] || []; if (!row.length) continue;
        const postLbl = String((g.postCol >= 0 ? row[g.postCol] : "") || "").trim();
        const num = (postLbl.match(/(\d+)/) || [])[1]; if (!num) continue;
        const cardS = (bdF.cards || []).find((c) => new RegExp("^Post\\s+" + num + "\\b").test(c.name || ""));
        if (!cardS) continue;
        const vals = {};
        for (const ci of Object.keys(g.colOf)) vals[g.colOf[ci].key] = String(row[ci] || "").trim();
        const sig = Object.values(vals).join("|").slice(0, 400);
        if (seeded[cardS.id] === sig) continue;
        seeded[cardS.id] = sig;
        const patchS = {};
        if (vals.hook && !String(cardS.hook || "").trim()) patchS.hook = vals.hook;
        if (vals.desc && !String(cardS.desc || "").trim()) patchS.desc = vals.desc;
        const beatsS = {};
        for (const bk of ["intro", "point1", "point2", "close"]) if (vals[bk] && !String((cardS.draft || {})[bk] || "").trim()) beatsS[bk] = vals[bk];
        if (!Object.keys(patchS).length && !Object.keys(beatsS).length) continue;
        filled++;
        const rowUrlS = `https://docs.google.com/spreadsheets/d/${FTC_SHEET_ID}/edit` + (/^\d+$/.test(gid) ? `#gid=${gid}&range=A${r + 1}` : "");
        await patchBoardCards("lavalle-sisters", [{ id: cardS.id, apply: (fc) => {
          Object.assign(fc, patchS);
          // a row in Sarah's sheet means this one is a script, so the card's
          // FTC switch flips itself on and the beat sheet shows (her rule Nov 21)
          if (Object.keys(beatsS).length) { fc.draft = { ...(fc.draft || {}), ...beatsS }; fc.ftc = true; }
          fc.ftcRow = rowUrlS; // shown inside the Pre-production dropdown, next to the rough draft it came from
        } }]);
      }
    }
    const key = process.env.ANTHROPIC_API_KEY;
    // Sarah's feedback is reviewed IN THE SHEET first, then goes live to the
    // cards — not the other way round. Until the Sheets API is switched on in
    // the Cloud project we cannot write a proposal back into her sheet, so the
    // comments are parked here instead of being pushed onto cards. Nothing
    // reaches a card unreviewed. Set FTC_CARD_PROPOSALS=1 to restore the old
    // behaviour, and note that the parked comments are deliberately NOT marked
    // seen, so they will be picked up whole once the write-back exists.
    const cardProposals = process.env.FTC_CARD_PROPOSALS === "1";
    const out = []; let considered = 0, skipped = 0;
    if (!cardProposals) {
      const parked = [];
      for (const grp of byRow.values()) {
        const fresh = grp.items.filter((i) => seen[i.id] !== (i.at || "1"));
        if (!fresh.length) { skipped++; continue; }
        considered++;
        const g = grids[grp.gid];
        const row = g.rows[grp.row] || [];
        const postLbl = String((g.postCol >= 0 ? row[g.postCol] : "") || "").trim();
        parked.push({
          tab: g.title, gid: grp.gid, row: grp.row + 1, post: postLbl || "?",
          sheetUrl: `https://docs.google.com/spreadsheets/d/${FTC_SHEET_ID}/edit` + (/^\d+$/.test(grp.gid) ? `#gid=${grp.gid}&range=A${grp.row + 1}` : ""),
          comments: fresh.map((i) => ({ id: i.id, cell: i.cell, field: i.fieldLabel, by: i.by, text: i.text, at: i.at || null })),
        });
      }
      await kvSet("sisters_ftc_parked", { at: Date.now(), rows: parked });
      await kvSet("sisters_ftc_state", { seen, seeded, at: Date.now() });
      res.json({ ok: true, mode: "sheet_review", cardProposals: false,
        note: "Sarah's comments are parked for review in the sheet. Card proposals are off, and the Sheets API is needed before they can be written back into her sheet.",
        sheetsApi, comments: cm.length, commentsErr: cmErr, unplaced, rows: byRow.size,
        seeded: filled, considered, skipped, parked });
      return;
    }
    for (const grp of byRow.values()) {
      const fresh = grp.items.filter((i) => seen[i.id] !== (i.at || "1"));
      if (!fresh.length) { skipped++; continue; }
      considered++;
      const g = grids[grp.gid];
      const row = g.rows[grp.row] || [];
      const postLbl = String((g.postCol >= 0 ? row[g.postCol] : "") || "").trim();
      const num = (postLbl.match(/(\d+)/) || [])[1];
      const card = num ? (bdF.cards || []).find((c) => new RegExp("^Post\\s+" + num + "\\b").test(c.name || "")) : null;
      if (!card) { out.push({ row: grp.row + 1, post: postLbl || "?", error: "no_card" }); continue; }
      const current = {};
      for (const ci of Object.keys(g.colOf)) current[g.colOf[ci].key] = String(row[ci] || "").trim();
      if (!key) { out.push({ post: postLbl, error: "no_anthropic_key" }); continue; }

      const prompt = [
        "You are the copy editor for @lavallesisters, a quiet-luxury sister account for The Fold (womenswear) and Lavalle Haus (home fragrance).",
        "Sarah, the strategy reviewer, left comments on this face-to-camera script in the shared sheet. Work out what she is actually asking for.",
        "",
        "HER COMMENTS (each names the field it sits on):",
        ...grp.items.map((i) => "- [" + i.fieldLabel + " · " + i.cell + "] " + i.by + ": " + i.text),
        "",
        "THE SCRIPT AS IT STANDS:",
        ...FTC_FIELDS.filter((f) => current[f.key]).map((f) => f.label + ": " + current[f.key]),
        "",
        "RULES:",
        "- Classify each comment first. A copy edit changes words. A filming direction ('actually SHOW this', 'hold the bottle up') changes how we shoot and must NOT trigger a rewrite — return it under directions.",
        "- Rewrite ONLY the fields her comments actually bear on. Leave everything else out of changes.",
        "- On-screen hook is 3 to 5 words.",
        "- Captions and spoken copy use plain punctuation — never an em dash or en dash.",
        "- Keep her voice: plain, unhurried, no hype, no exclamation marks.",
        "",
        'Return ONLY JSON: {"changes":{"<field>":{"to":"...","why":"one short line"}},"directions":[{"cell":"J7","note":"..."}]}',
        "Valid field names: " + FTC_FIELDS.filter((f) => f.key !== "name").map((f) => f.key).join(", ") + ". The script title is context only — never return it as a change.",
      ].join("\n");
      let parsed = null;
      try {
        const rC = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1400, messages: [{ role: "user", content: prompt }] }) });
        const dC = await rC.json();
        const txt = ((dC.content || []).map((x) => x.text || "").join("") || "").replace(/```json|```/g, "");
        parsed = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
      } catch (eC) { out.push({ post: postLbl, error: "model_failed" }); continue; }
      const changes = {};
      for (const [k2, v] of Object.entries((parsed && parsed.changes) || {})) {
        if (!FTC_FIELDS.some((f) => f.key === k2)) continue;
        // Script title is context only. The card title is already owned by the
        // cycle writer ("Post 12 Oct 6 […] — Kiabeth · Beauty") and by the
        // card-concepts pass; a rewrite here would wipe the post number.
        if (k2 === "name") continue;
        const to = String((v && v.to) || "").trim(); if (!to) continue;
        const from = k2 === "name" ? String(card.name || "") : k2 === "hook" ? String(card.hook || "") : k2 === "desc" ? String(card.desc || "") : String((card.draft || {})[k2] || "");
        if (to === from.trim()) continue;
        changes[k2] = { from, to, why: String((v && v.why) || "").trim().slice(0, 200) };
      }
      const directions = ((parsed && parsed.directions) || []).map((d) => ({ cell: String((d && d.cell) || "").slice(0, 8), note: String((d && d.note) || "").trim().slice(0, 400) })).filter((d) => d.note);
      const sheetUrl = `https://docs.google.com/spreadsheets/d/${FTC_SHEET_ID}/edit` + (/^\d+$/.test(grp.gid) ? `#gid=${grp.gid}&range=A${grp.row + 1}` : "");
      const proposal = { at: new Date().toISOString(), sheetUrl, post: postLbl, tab: g.title, changes, directions, notes: grp.items.map((i) => ({ cell: i.cell, field: i.fieldLabel, by: i.by, text: i.text })) };
      // Her feedback also belongs where the beat lives, so it reads in context
      // next to the line she is talking about. Keyed off the Google comment id
      // so a re-run can never duplicate a note.
      const noteAdds = grp.items.filter((i) => FTC_BEAT[i.field]).map((i) => ({ beat: FTC_BEAT[i.field], n: { id: "g" + i.id.slice(-12), by: i.by, text: i.text, at: i.at || new Date().toISOString() } }));
      await patchBoardCards("lavalle-sisters", [{ id: card.id, apply: (fc) => {
        fc.ftcProposal = proposal;
        fc.ftcRow = sheetUrl;
        fc.draftNotes = fc.draftNotes || {};
        for (const a of noteAdds) {
          fc.draftNotes[a.beat] = fc.draftNotes[a.beat] || [];
          if (!fc.draftNotes[a.beat].some((x) => x.id === a.n.id)) fc.draftNotes[a.beat].push(a.n);
        }
        fc.labels = (fc.labels || []).filter((lb) => !/rewrite proposed/i.test((typeof lb === "string" ? lb : (lb && lb.n)) || ""));
        if (Object.keys(changes).length) fc.labels = [{ n: "Sarah · rewrite proposed", c: "#FFFFFF" }, ...fc.labels];
      } }]);
      for (const i of grp.items) seen[i.id] = i.at || "1";
      out.push({ post: postLbl, card: card.id, changed: Object.keys(changes), directions: directions.length });
    }
    await kvSet("sisters_ftc_state", { seen, seeded, at: Date.now() });
    res.json({ ok: true, comments: cm.length, commentsErr: cmErr, unplaced, rows: byRow.size, seeded: filled, considered, skipped, sheetsApi, results: out });
    return;
  }

  // Accept or dismiss a proposed rewrite. Accepting copies the proposed text
  // into the live field; nothing leaves the card either way.
  if (op === "sisters_ftc_apply" && req.method === "POST") {
    const authFA = await getAuthEarly(req);
    if (!authFA) { res.status(401).json({ error: "Locked." }); return; }
    const bFA = req.body || {};
    const cid = String(bFA.cardId || "");
    if (!cid) { res.status(400).json({ error: "cardId required" }); return; }
    const want = Array.isArray(bFA.fields) ? bFA.fields.map(String) : null; // null = all
    let applied = [];
    await patchBoardCards("lavalle-sisters", [{ id: cid, apply: (fc) => {
      const p = fc.ftcProposal; if (!p) return;
      if (!bFA.dismiss) {
        for (const [k2, v] of Object.entries(p.changes || {})) {
          if (want && !want.includes(k2)) continue;
          if (k2 === "name") continue; // the card title is not Sarah's to rewrite (see sisters_ftc_sync)
          if (k2 === "hook") fc.hook = v.to;
          else if (k2 === "desc") fc.desc = v.to;
          else { fc.draft = fc.draft || {}; fc.draft[k2] = v.to; }
          applied.push(k2);
        }
      }
      const left = Object.fromEntries(Object.entries(p.changes || {}).filter(([k2]) => !applied.includes(k2) && !bFA.dismiss));
      if (bFA.dismiss || !Object.keys(left).length) {
        delete fc.ftcProposal;
        fc.labels = (fc.labels || []).filter((lb) => !/rewrite proposed/i.test((typeof lb === "string" ? lb : (lb && lb.n)) || ""));
      } else { fc.ftcProposal = { ...p, changes: left }; }
    } }]);
    res.json({ ok: true, applied, dismissed: !!bFA.dismiss });
    return;
  }

  // ── Courtney's 12 — the sweep that runs before the deadline, not after ────
  // Her rule after Sept: Courtney delivers by the 7th, and the ask has to land
  // two weeks earlier so there is room to review. From the 24th of each month
  // this posts (once) a dated ask card for the FOLLOWING month's 12 and links
  // the deck page, so nobody is waiting on a Slack message nobody saw.
  if (op === "sisters_courtney_sweep" && req.method === "POST") {
    const okKeyCS = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authCS = okKeyCS ? null : await getAuthEarly(req);
    if (!okKeyCS && !ownerRole(authCS)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const DECK_URL = "https://docs.google.com/document/d/1cxxK0Asr7HWko7lUizVhTmDw7h5UfsxPqoxfccC1sQY/edit";
    const nCS = new Date();
    const force = !!(req.body && req.body.force);
    if (nCS.getUTCDate() < 24 && !force) { res.json({ ok: true, skipped: "before the 24th" }); return; }
    const MONCS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    // On/after the 24th we are asking for the month AFTER next month's shoot —
    // i.e. the 12 due on the 7th of next month.
    const due = new Date(Date.UTC(nCS.getUTCFullYear(), nCS.getUTCMonth() + 1, 7));
    const label = MONCS[due.getUTCMonth()] + " " + due.getUTCFullYear();
    const stCS = (await kvGet("sisters_courtney_sweep")) || {};
    if (stCS.label === label && !force) { res.json({ ok: true, skipped: "already asked", label }); return; }
    const rawCS = await kvGet("lavalle_data"); const blobCS = Array.isArray(rawCS) ? rawCS[0] : rawCS;
    const bdCS = blobCS && blobCS.boards && blobCS.boards["lavalle-sisters"];
    if (!bdCS) { res.json({ ok: false }); return; }
    const listCS = bdCS.lists.find((l) => /to ?do/i.test(l.name || "")) || bdCS.lists.find((l) => /strategy outline/i.test(l.name || "")) || bdCS.lists[0];
    const nameCS = "Courtney — 12 posts for " + label;
    const exists = (bdCS.cards || []).find((c) => c.listId === listCS.id && (c.name || "") === nameCS);
    const desc = [
      "Due Monday the 7th — " + MONCS[due.getUTCMonth()] + " 7. Asked on the 24th so there are two weeks to read them before the shoot.",
      "",
      "Courtney posts to the deck, not to Slack: " + DECK_URL,
      "Her 12 go under " + label + " → 12 Post Ideas. That page is the record; a Slack message is not.",
    ].join("\n");
    if (exists) {
      await patchBoardCards("lavalle-sisters", [{ id: exists.id, apply: (fc) => { fc.desc = desc; fc.due = due.toISOString(); } }]);
    } else {
      const newId = "c" + Math.random().toString(36).slice(2, 10);
      await patchBoardCards("lavalle-sisters", [{ id: newId, append: { id: newId, listId: listCS.id, name: nameCS, desc, due: due.toISOString(), labels: [{ n: "Courtney", c: "#FFFFFF" }], members: ["Courtney"], attachments: [], links: [{ id: "l" + Math.random().toString(36).slice(2, 8), n: "Creative deck — " + label, u: DECK_URL }], comments: [], done: false } }]);
    }
    await kvSet("sisters_courtney_sweep", { label, at: Date.now() });
    res.json({ ok: true, label, due: due.toISOString().slice(0, 10), created: !exists });
    return;
  }
  // ── Courtney's twelve — deck tab → her column (her rule, Sep 28) ──────────
  // The deck page is where Courtney states her 12 (topic, description, example
  // video). Once they're on the deck, her column mirrors them: one card per
  // post with the example link, the review comments from the doc (unnamed, for
  // her reference), and the cover it ties to — the cover is read LIVE from the
  // scheduled Post card, so a later grid re-pick flows through on the next
  // sweep. The previous batch's cards leave only when ALL of them are checked
  // off; until then the fresh twelve wait.
  if (op === "courtney_deck_sync" && req.method === "POST") {
    const okKeyCQ = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authCQ = okKeyCQ ? null : await getAuthEarly(req);
    if (!okKeyCQ && !ownerRole(authCQ)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const gtCQ = await googleToken(); if (!gtCQ) { res.json({ ok: false, error: "google_not_connected" }); return; }
    const DECK_CQ = "1cxxK0Asr7HWko7lUizVhTmDw7h5UfsxPqoxfccC1sQY";
    const bodyCQ = req.body || {};
    // cover assignments live in KV; seed/replace by POSTing {covers:{batch, assign}}
    if (bodyCQ.covers && bodyCQ.covers.assign) await kvSet("courtney_twelve_covers", bodyCQ.covers);
    const covCQ = (await kvGet("courtney_twelve_covers")) || { assign: {} };
    // 1. doc text with links kept inline as {{url}} (HTML export carries every tab)
    const rHCQ = await fetch("https://www.googleapis.com/drive/v3/files/" + DECK_CQ + "/export?mimeType=text/html&supportsAllDrives=true", { headers: { Authorization: "Bearer " + gtCQ } });
    if (!rHCQ.ok) { res.json({ ok: false, error: "doc_export_" + rHCQ.status }); return; }
    let htCQ = await rHCQ.text();
    htCQ = htCQ.replace(/<a[^>]*href="([^"]+)"[^>]*>(.*?)<\/a>/gis, (m0, h0, t0) => {
      const q0 = /[?&]q=([^&]+)/.exec(h0); let u0 = q0 ? decodeURIComponent(q0[1]) : h0;
      return " " + t0 + " {{" + u0 + "}} ";
    });
    const txtCQ = htCQ.replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, "\n").replace(/&amp;/g, "&").replace(/&#(\d+);/g, (m0, d0) => String.fromCharCode(Number(d0))).replace(/&#39;|&rsquo;/g, "'").replace(/&quot;|&ldquo;|&rdquo;/g, '"').replace(/&nbsp;/g, " ").replace(/&middot;|&bull;/g, "·").replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n");
    if (bodyCQ.debug === "raw") { res.json({ len: txtCQ.length, sample: txtCQ.slice(Number(bodyCQ.at || 0), Number(bodyCQ.at || 0) + 2500) }); return; }
    // 2. twelve-sections: a MONTH YYYY header with POST 01 within reach
    const MONQ = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
    const secsCQ = [];
    const secRx = new RegExp("(?:^|\\n)\\s*(" + MONQ.join("|") + ")\\s+(\\d{4})\\s*(?:\\n|$)", "gi");
    let mS; const marks = [];
    while ((mS = secRx.exec(txtCQ))) marks.push({ label: mS[1].toUpperCase() + " " + mS[2], ord: Number(mS[2]) * 12 + MONQ.indexOf(mS[1].toUpperCase()), at: mS.index });
    for (let i = 0; i < marks.length; i++) {
      const seg = txtCQ.slice(marks[i].at, marks[i + 1] ? marks[i + 1].at : txtCQ.length);
      if (((seg.match(/POST\s+\d{1,2}/g) || []).length) >= 3) secsCQ.push({ ...marks[i], seg });
    }
    if (!secsCQ.length) { res.json({ ok: false, error: "no_twelve_section", marks: marks.length }); return; }
    secsCQ.sort((a, b) => a.ord - b.ord);
    if (bodyCQ.debug === "secs") { res.json({ secs: secsCQ.map((s) => ({ label: s.label, at: s.at, len: s.seg.length, heads: (s.seg.match(/POST\s+\d{1,2}/g) || []).length, head: s.seg.slice(0, 400) })) }); return; }
    const newestCQ = secsCQ[secsCQ.length - 1];
    const stCQ = (await kvGet("courtney_twelve_state")) || {};
    let batchCQ = secsCQ.find((s) => s.label === stCQ.batch) || newestCQ;
    // 3. parse the batch's posts
    const partsCQ = batchCQ.seg.split(/(?=POST\s+\d{1,2}\s*[·•]?)/i).slice(1);
    const postsCQ = [];
    for (const pB of partsCQ) {
      const h0 = /^POST\s+(\d{1,2})\s*[·•]?\s*(REEL|CAROUSEL)?/i.exec(pB); if (!h0) continue;
      const nn = h0[1].padStart(2, "0");
      const topic = ((/[“"]([^”"]{3,120})[”"]/.exec(pB) || [])[1] || "").trim();
      const linkM = [...pB.matchAll(/\{\{([^}]+)\}\}/g)].map((x) => x[1]).filter((u) => !/docs\.google|drive\.google/i.test(u));
      let body0 = pB.replace(/\{\{[^}]+\}\}/g, " ").replace(/^POST[^\n]*\n?/i, "").replace(/[“"][^”"]{3,120}[”"]/, " ");
      const lines0 = body0.split("\n").map((s) => s.trim()).filter((s) => s && !/^Example video$/i.test(s));
      const bucket = (lines0.find((s) => /^[A-Z0-9 &\/'’-]{6,60}$/.test(s) && !/^POST/.test(s)) || "").trim();
      const descL = lines0.filter((s) => s !== bucket && !/^\[[a-z]\]/.test(s)).join(" ").replace(/\s+/g, " ").slice(0, 420).trim();
      postsCQ.push({ nn, fmt: (h0[2] || "").toUpperCase(), bucket, topic, desc: descL, example: linkM[0] || "" });
    }
    if (postsCQ.length < 3) { res.json({ ok: false, error: "parse_thin", found: postsCQ.length }); return; }
    // 4. review comments from the doc, matched to posts by their quoted text
    const normCQ = (s) => String(s || "").replace(/&#39;|&rsquo;/g, "'").replace(/&amp;/g, "&").replace(/&#\d+;|&[a-z]+;/gi, " ").toLowerCase().replace(/[“”"']/g, "").replace(/\s+/g, " ").trim();
    let cmCQ = [], pgCQ = null, cmErrCQ = null;
    try {
      do {
        const uC = "https://www.googleapis.com/drive/v3/files/" + DECK_CQ + "/comments?fields=nextPageToken,comments(id,content,resolved,modifiedTime,author(displayName),quotedFileContent(value),replies(id,content,modifiedTime,author(displayName)))&pageSize=100&includeDeleted=false" + (pgCQ ? "&pageToken=" + pgCQ : "");
        const rC = await fetch(uC, { headers: { Authorization: "Bearer " + gtCQ } });
        const tC = await rC.text();
        if (!rC.ok) { cmErrCQ = "http_" + rC.status + ":" + tC.slice(0, 220).replace(/\s+/g, " "); break; }
        const dC = JSON.parse(tC);
        cmCQ = cmCQ.concat(dC.comments || []); pgCQ = dC.nextPageToken || null;
      } while (pgCQ && cmCQ.length < 300);
    } catch (eC) { cmErrCQ = String(eC).slice(0, 200); }
    if (bodyCQ.debug === "cm") { res.json({ n: cmCQ.length, err: cmErrCQ, cm: cmCQ.slice(0, 12).map((c0) => ({ res: !!c0.resolved, q: String((c0.quotedFileContent && c0.quotedFileContent.value) || "").slice(0, 60), c: String(c0.content || "").slice(0, 60) })) }); return; }
    // Her rule (Sep 28): review notes live in the card's COMMENTS, attributed —
    // Sarah's say Sarah, hers say Kiabeth — one card comment per doc comment
    // (replies too), keyed by the doc comment id so sweeps update, not repeat.
    const cmtsByPost = {};
    const firstNameCQ = (a0) => { const d0 = String((a0 && a0.displayName) || "").trim(); return d0 ? d0.split(/\s+/)[0] : "Reviewer"; };
    const stripCQ = (s0) => String(s0 || "").replace(/@[\w.+-]+@[\w.-]+/g, "").replace(/[ \t]+/g, " ").trim();
    for (const c0 of cmCQ) {
      if (c0.resolved) continue;
      const q0 = normCQ(c0.quotedFileContent && c0.quotedFileContent.value).slice(0, 60);
      if (!q0) continue;
      const hit = postsCQ.find((p0) => normCQ("POST " + p0.nn + " " + p0.bucket + " " + p0.topic + " " + p0.desc).includes(q0));
      if (!hit) continue;
      const line = stripCQ(c0.content); if (!line) continue;
      const bag = (cmtsByPost[hit.nn] = cmtsByPost[hit.nn] || []);
      bag.push({ id: "dc_" + c0.id, by: firstNameCQ(c0.author), text: line + " (from the deck)", at: c0.modifiedTime || new Date().toISOString() });
      (c0.replies || []).forEach((r0, ri0) => { const t0 = stripCQ(r0.content); if (t0) bag.push({ id: "dc_" + c0.id + "_r" + (r0.id || ri0), by: firstNameCQ(r0.author), text: t0 + " (from the deck)", at: r0.modifiedTime || new Date().toISOString() }); });
    }
    // 5. upsert into her column; covers read live off the scheduled Post cards
    const rawCQ = await kvGet("lavalle_data"); const blobCQ = Array.isArray(rawCQ) ? rawCQ[0] : rawCQ;
    const bdCQ = blobCQ && blobCQ.boards && blobCQ.boards["lavalle-sisters"];
    if (!bdCQ) { res.json({ ok: false, error: "no_board" }); return; }
    const colCQ = bdCQ.lists.find((l) => /courtney\s*posts/i.test(l.name || ""));
    if (!colCQ) { res.json({ ok: false, error: "no_column" }); return; }
    const schedIds = bdCQ.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
    const postCard = (n0) => bdCQ.cards.find((c0) => schedIds.includes(c0.listId) && new RegExp("^Post\\s*" + n0 + "\\b").exec(c0.name || ""));
    const colCards = bdCQ.cards.filter((c0) => c0.listId === colCQ.id);
    // rollover: the fresh twelve land only after the previous batch is all done
    const curBatchCards = colCards.filter((c0) => c0.cBatch && c0.cBatch !== batchCQ.label);
    if (stCQ.batch && stCQ.batch !== newestCQ.label && batchCQ.label === stCQ.batch) {
      const mine = colCards.filter((c0) => c0.cBatch === stCQ.batch);
      if (mine.length && mine.every((c0) => c0.done)) {
        batchCQ = newestCQ; // fall through: old removed below, fresh ingested now
      }
    }
    const removeIds = new Set(colCards.filter((c0) => (c0.cBatch && c0.cBatch !== batchCQ.label && colCards.filter((x0) => x0.cBatch === c0.cBatch).every((x0) => x0.done)) || (bodyCQ.migrate && !c0.cBatch)).map((c0) => c0.id));
    const patchesCQ = []; let madeCQ = 0, updCQ = 0;
    for (const p0 of postsCQ) {
      const asn = (covCQ.assign || {})[p0.nn] || null;
      const pc = asn && asn.post ? postCard(asn.post) : null;
      // her rule Oct 12 2026: when the tied scheduled post is checked off the
      // C card checks itself — so a finished batch can roll over on its own
      const tiedDone = !!(pc && pc.done);
      const coverLine = asn && asn.post
        ? "Tied cover: Post " + asn.post + (asn.date ? " - " + asn.date : "") + (asn.why ? " (" + asn.why + ")" : "")
        : (asn && asn.why
          ? "Cover: pre-picked for the next grid (" + asn.why + ")" + (asn.date ? " - posts " + asn.date : "")
          : "Cover: picked with the next grid" + (asn && asn.date ? " - posts " + asn.date : ""));
      const descCQ = [
        "POST " + p0.nn + (p0.fmt ? " · " + p0.fmt : "") + (p0.bucket ? " · " + p0.bucket : ""),
        p0.topic ? '"' + p0.topic + '"' : "",
        p0.desc, "", coverLine,
      ].filter((s0) => s0 !== "").join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n+Review notes:[\s\S]*$/, "");
      const wantCmts = cmtsByPost[p0.nn] || [];
      const mergeCmts = (cur0) => {
        // keep every human comment; upsert the deck-synced ones by their id
        const out0 = (cur0 || []).filter((x0) => !String(x0.id || "").startsWith("dc_") || wantCmts.some((w0) => w0.id === x0.id));
        for (const w0 of wantCmts) {
          const i0 = out0.findIndex((x0) => x0.id === w0.id);
          if (i0 < 0) out0.push({ ...w0 });
          else if (out0[i0].text !== w0.text || out0[i0].by !== w0.by) out0[i0] = { ...out0[i0], text: w0.text, by: w0.by };
        }
        return out0;
      };
      const nameCQ = "C" + Number(p0.nn) + " — " + (p0.topic || p0.bucket || "Post " + p0.nn).slice(0, 70);
      const linksCQ = [];
      if (p0.example) linksCQ.push({ id: "l" + Math.random().toString(36).slice(2, 8), n: "Example video", u: p0.example.startsWith("http") ? p0.example : "https://" + p0.example, a: 1 });
      linksCQ.push({ id: "l" + Math.random().toString(36).slice(2, 8), n: "Courtney drafted (Drive)", u: "https://drive.google.com/drive/folders/1woGS7L4PQwFcNOu3sxBtTXP2ZIo8DMkc", a: 1 });
      const ex0 = colCards.find((c0) => !removeIds.has(c0.id) && (c0.deckN === p0.nn || new RegExp("^C" + Number(p0.nn) + "\\b").test(c0.name || "")));
      const coverV = pc && pc.cover ? pc.cover : null;
      if (ex0) {
        const mergedC = mergeCmts(ex0.comments);
        const same = ex0.desc === descCQ && ex0.name === nameCQ && (!coverV || ex0.cover === coverV) && (ex0.links || []).some((l0) => l0.u === (linksCQ[0] && linksCQ[0].u)) && JSON.stringify(mergedC) === JSON.stringify(ex0.comments || []);
        if (!same || (tiedDone && !ex0.done)) { updCQ++; patchesCQ.push({ id: ex0.id, apply: (fc) => { fc.name = nameCQ; fc.desc = descCQ; fc.links = linksCQ; if (coverV) fc.cover = coverV; fc.deckN = p0.nn; fc.cBatch = batchCQ.label; fc.comments = mergeCmts(fc.comments); if (tiedDone && !fc.done) fc.done = true; } }); }
      } else {
        madeCQ++;
        const nid = "cq" + Math.random().toString(36).slice(2, 10);
        patchesCQ.push({ id: nid, append: { id: nid, listId: colCQ.id, name: nameCQ, desc: descCQ, labels: [], members: [], attachments: [], links: linksCQ, cover: coverV, done: false, comments: wantCmts.map((w0) => ({ ...w0 })), deckN: p0.nn, cBatch: batchCQ.label } });
      }
    }
    if (patchesCQ.length || removeIds.size) {
      await patchBoardCards("lavalle-sisters", patchesCQ, (blob9, bd9) => {
        if (removeIds.size) bd9.cards = bd9.cards.filter((c0) => !removeIds.has(c0.id));
      });
    }
    await kvSet("courtney_twelve_state", { batch: batchCQ.label, at: Date.now() });
    res.json({ ok: true, batch: batchCQ.label, posts: postsCQ.length, created: madeCQ, updated: updCQ, removed: removeIds.size, withNotes: Object.keys(cmtsByPost).length });
    return;
  }
  // ── Card cover → grid tiles + Drive (her rule, Sep 29) ────────────────────
  // The grid editor already writes covers DOWN to cards; this is the missing
  // reverse direction: when someone (Courtney) changes a Post card's cover in
  // the app, the matching grid tile follows, the Grid card re-renders on the
  // next sweep (its cache keys off tile covers), and the card's Drive original
  // is replaced in place so the "Original (Drive)" link downloads the new photo.
  if (op === "sisters_card_cover_sync" && req.method === "POST") {
    const okKeyCV = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authCV = okKeyCV ? null : await getAuthEarly(req);
    if (!okKeyCV && !ownerRole(authCV)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const rawCV = await kvGet("lavalle_data"); const blobCV = Array.isArray(rawCV) ? rawCV[0] : rawCV;
    const bdCV = blobCV && blobCV.boards && blobCV.boards[SBOARD.key];
    if (!bdCV) { res.json({ ok: false }); return; }
    const schedCV = bdCV.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
    // Proposal-month lists ("Schedule 1-21 \u00b7 Nov" \u2014 any suffix after 1-21; her
    // Oct 24 rule dropped the "(proposal)" wording) ride grid 2 with posts
    // named 1-21, so they index tiles_2 from 0 \u2014 without this they were
    // invisible to the sync until promotion renamed the list (Oct 24 2026 bug:
    // her Post 2 cover edit never reached the grid or the Grid card).
    const propCV = bdCV.lists.filter((l) => /^schedule\s*1\s*[-\u2013]\s*21\b\s*\S/i.test((l.name || "").trim())).map((l) => l.id);
    // calendar-month schedule columns ("Schedule \u00b7 October") number straight
    // through, so they index the tile store exactly like the live cycle
    const monCV = bdCV.lists.filter((l) => /^schedule\s*[\u00b7\u2022]/i.test((l.name || "").trim())).map((l) => l.id);
    const grids = [
      { key: "sisters_grid_tiles_1" + SBOARD.kvSuffix, base: 1, g: null, dirty: false },
      { key: "sisters_grid_tiles_2" + SBOARD.kvSuffix, base: 22, g: null, dirty: false },
    ];
    for (const gr of grids) gr.g = (await kvGet(gr.key)) || null;
    const normCV = (u) => String(u || "").replace(/^https?:\/\/[^/]+/, "");
    const gtCV = await googleToken();
    for (const gr of grids) {
      gr.at = (gr.g && gr.g.at) || 0;
      if (!gr.at) { try { const h0 = (await kvGet(gr.key.replace("sisters_grid_tiles_", "sisters_grid_hist_"))) || []; gr.at = (h0[0] && h0[0].at) || 0; } catch (e0) {} }
    }
    const dryCV = !!(req.body && req.body.dry);
    const synced = [], relinked = [], errsCV = [], plan = [];
    const patchesCV = [];
    for (const c of bdCV.cards) {
      const propC = propCV.includes(c.listId);
      if (!schedCV.includes(c.listId) && !propC && !monCV.includes(c.listId)) continue;
      const n = Number((/^post\s*(\d+)/i.exec(c.name || "") || [])[1] || 0);
      if (!n || !c.cover) continue;
      const gr = propC ? grids[1] : (n <= 21 ? grids[0] : grids[1]);
      const tiles = gr.g && gr.g.tiles;
      const tile = tiles && tiles[propC ? n - 1 : n - gr.base];
      if (!tile) continue;
      if (normCV(tile.cover) === normCV(c.cover)) continue;
      // newer side wins: the card's own edit time vs the grid's last save
      // Fall back to the grid-wide stamp only for tiles written before per-tile
      // times existed.
      const tileAt = tile.at || gr.at;
      const cardWins = (c._touched || 0) > tileAt;
      plan.push({ n, dir: cardWins ? "card\u2192tile" : "tile\u2192card", cardAgoMin: c._touched ? Math.round((Date.now() - c._touched) / 60000) : null, gridAgoMin: tileAt ? Math.round((Date.now() - tileAt) / 60000) : null });
      if (dryCV) continue;
      let winCover;
      if (cardWins) { winCover = normCV(c.cover); tile.cover = winCover; tile.at = Date.now(); gr.dirty = true; }
      else { winCover = normCV(tile.cover); patchesCV.push({ id: c.id, apply: (fc) => { fc.cover = winCover; } }); }
      synced.push(n + (cardWins ? "\u2192grid" : "\u2192card"));
      // Oct 20 2026: the "replace the Drive original in place" upload that used
      // to live here is GONE \u2014 it fed the generation-loss loop (app re-encoded
      // her originals, the md5 watcher re-ingested them, forever). The app
      // never writes image bytes to Drive; her Drive files are the originals.
    }
    // Drive retouch pass (her rule Sep 29): the coverUrl's Drive file is the
    // original of record — when she replaces/retouches it in place, the new
    // version becomes the cover everywhere. Detected by the file's md5 changing
    // against the fingerprint recorded at the last sync; first sighting only
    // records (the one-off Sep 29 ingestion left everything in sync).
    const retouched = [];
    if (gtCV && !dryCV) {
      const md5s = (await kvGet("sisters_cover_drive_md5" + SBOARD.kvSuffix)) || {};
      let md5Dirty = false;
      for (const c of bdCV.cards) {
        const propR = propCV.includes(c.listId);
        if (!schedCV.includes(c.listId) && !propR && !monCV.includes(c.listId)) continue;
        const n = Number((/^post\s*(\d+)/i.exec(c.name || "") || [])[1] || 0);
        if (!n || !/\/cover\//.test(c.cover || "")) continue;
        const fid = (String(c.coverUrl || "").match(/\/file\/d\/([A-Za-z0-9_-]+)/) || [])[1];
        if (!fid) continue;
        try {
          const mr = await fetch("https://www.googleapis.com/drive/v3/files/" + fid + "?fields=md5Checksum&supportsAllDrives=true", { headers: { Authorization: "Bearer " + gtCV } });
          const meta1 = await mr.json();
          const md5 = mr.ok && meta1.md5Checksum;
          if (!md5) continue;
          const prevE = md5s[fid]; const prevMd5 = typeof prevE === "string" ? prevE : (prevE && prevE.md5);
          if (!prevMd5) { md5s[fid] = { md5 }; md5Dirty = true; continue; }
          if (prevMd5 === md5) continue;
          // the Drive original changed — ingest it as the new cover
          const ir = await fetch("https://www.googleapis.com/drive/v3/files/" + fid + "?alt=media&supportsAllDrives=true", { headers: { Authorization: "Bearer " + gtCV } });
          if (!ir.ok) { errsCV.push(n + ":dl"); continue; }
          const buf = Buffer.from(await ir.arrayBuffer());
          const midR = "m" + createHash("sha256").update(buf).digest("hex").slice(0, 20);
          await mediaStore(midR, "image/jpeg", buf);
          const cvR = "/cover/" + midR + ".jpg";
          patchesCV.push({ id: c.id, apply: (fc) => { fc.cover = cvR; } });
          const gr = propR ? grids[1] : (n <= 21 ? grids[0] : grids[1]);
          const tile = gr.g && gr.g.tiles && gr.g.tiles[propR ? n - 1 : n - gr.base];
          if (tile) { tile.cover = cvR; tile.at = Date.now(); gr.dirty = true; }
          md5s[fid] = { md5, mid: midR }; md5Dirty = true; retouched.push(n);
        } catch (eR) { errsCV.push(n + ":" + String(eR).slice(0, 30)); }
      }
      if (md5Dirty) await kvSet("sisters_cover_drive_md5" + SBOARD.kvSuffix, md5s);
    }
    for (const gr of grids) if (gr.dirty) { gr.g.at = Date.now(); await kvSet(gr.key, gr.g); }
    // her rule (Oct 5 2026): a card-side cover change must show on the montage,
    // the Drive archive and the Grid card NOW — re-save the identical
    // arrangement (idempotent) so everything re-renders in this same minute.
    if (!dryCV && process.env.PUBLISH_KEY) {
      for (const gr of grids) {
        if (!gr.dirty || !gr.g || !Array.isArray(gr.g.tiles) || !gr.g.tiles.length) continue;
        const gNum = gr.base === 1 ? "1" : "2";
        try { const acTS = new AbortController(); setTimeout(() => acTS.abort(), 1500); await fetch(APP_ORIGIN + "/api/data?op=sisters_grid_tiles" + (SBOARD.qs || ""), { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: JSON.stringify({ grid: gNum, tiles: gr.g.tiles.map((t) => ({ cover: t.cover, tag: t.tag })) }), signal: acTS.signal }).catch(() => {}); } catch (eTS) {}
      }
    }
    if (patchesCV.length) await patchBoardCards(SBOARD.key, patchesCV);
    res.json({ ok: true, board: SBOARD.key, dry: dryCV, plan, synced, relinked, retouched, errors: errsCV });
    return;
  }
  // ── Links card → current month's Drive folders ───────────────────────────
  if (op === "sisters_links_card" && req.method === "POST") {
    const okKeyL3 = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authL3 = okKeyL3 ? null : await getAuthEarly(req);
    if (!okKeyL3 && !ownerRole(authL3)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const gtL3 = await googleToken(); if (!gtL3) { res.json({ ok: false, error: "google_not_connected" }); return; }
    const lsL3 = async (fid) => (await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "' in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=100&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtL3 } })).json()).files || [];
    const SIS3 = SBOARD.driveRootId;
    let wm3 = (await kvGet(SBOARD.monthDefaultKv)) || "September";
    // Auto-advance the working month (her rule, Oct 5 2026): the moment every
    // dated post of the stored month is checked off, the card follows the
    // earliest still-unchecked post's month — and the KV advances with it so
    // cover sync, strategy naming and the other month-keyed ops follow too.
    try {
      const MONTHS_L3 = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
      const rawM3 = await kvGet("lavalle_data"); const blobM3 = Array.isArray(rawM3) ? rawM3[0] : rawM3;
      const bdM3 = blobM3 && blobM3.boards && blobM3.boards[SBOARD.key];
      if (bdM3) {
        const schedM3 = bdM3.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
        const dated = [];
        for (const c of bdM3.cards.filter((c) => !c._deleted && schedM3.includes(c.listId))) {
          const m = /^post\s*\d+\s+\w+\s+([A-Za-z]+)\s+(\d+)/i.exec(c.name || "");
          if (!m) continue;
          const mo = MONTHS_L3.indexOf(m[1].toLowerCase()); if (mo < 0) continue;
          dated.push({ t: Date.UTC(mo >= 6 ? 2026 : 2027, mo, +m[2]), mo, done: !!c.done });
        }
        const curMo = MONTHS_L3.indexOf(wm3.toLowerCase());
        const curAllDone = !dated.some((p) => p.mo === curMo && !p.done);
        const nextUp = dated.filter((p) => !p.done).sort((a, b) => a.t - b.t)[0];
        if (curAllDone && nextUp && nextUp.mo !== curMo) {
          wm3 = MONTHS_L3[nextUp.mo][0].toUpperCase() + MONTHS_L3[nextUp.mo].slice(1);
          await kvSet(SBOARD.monthDefaultKv, wm3);
        }
      }
    } catch (eM3) {}
    // Months the live schedule actually runs in (her rule Oct 5 2026): the
    // card links every month folder posts 1-42 post into, not just the
    // working month — October through January when the cycle spans that far.
    const activeMosL3 = [];
    try {
      const MONTHS_A3 = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
      const rawA3 = await kvGet("lavalle_data"); const blobA3 = Array.isArray(rawA3) ? rawA3[0] : rawA3;
      const bdA3 = blobA3 && blobA3.boards && blobA3.boards[SBOARD.key];
      if (bdA3) {
        const schedA3 = bdA3.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim())).map((l) => l.id);
        const seenA3 = [];
        for (const c of bdA3.cards.filter((c) => !c._deleted && schedA3.includes(c.listId) && !c.done)) {
          const m = /^post\s*\d+\s+\w+\s+([A-Za-z]+)\s+(\d+)/i.exec(c.name || "");
          if (!m) continue;
          const mo = MONTHS_A3.indexOf(m[1].toLowerCase()); if (mo < 0) continue;
          seenA3.push({ mo, t: Date.UTC(mo >= 6 ? 2026 : 2027, mo, +m[2]) });
        }
        seenA3.sort((a, b) => a.t - b.t);
        for (const x of seenA3) { const nm = MONTHS_A3[x.mo][0].toUpperCase() + MONTHS_A3[x.mo].slice(1); if (!activeMosL3.includes(nm)) activeMosL3.push(nm); }
      }
    } catch (eA3) {}
    const top = await lsL3(SIS3);
    const mF = top.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === wm3.toLowerCase());
    if (!mF) { res.json({ ok: false, error: "month folder missing: " + wm3 }); return; }
    let subs = (await lsL3(mF.id)).filter((f) => f.mimeType === "application/vnd.google-apps.folder");
    // The Fold's month folders always carry Cover Photos / Carousel / Reels
    // (her rule, Oct 5 2026) — create whichever is missing so a fresh month
    // links complete from day one.
    if (SBOARD.key === "the-fold") {
      for (const need of ["Cover Photos", "Carousel", "Reels"]) {
        if (subs.some((f) => (f.name || "").trim().toLowerCase() === need.toLowerCase())) continue;
        try {
          const mk3 = await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,mimeType", { method: "POST", headers: { Authorization: "Bearer " + gtL3, "Content-Type": "application/json" }, body: JSON.stringify({ name: need, mimeType: "application/vnd.google-apps.folder", parents: [mF.id] }) })).json();
          if (mk3.id) subs.push({ id: mk3.id, name: need, mimeType: "application/vnd.google-apps.folder" });
        } catch (eMk3) {}
      }
    }
    const order = ["cover photos", "courtney to edit", "reels", "carousels", "strategy outline", "grid"];
    subs.sort((a, b) => { const ia = order.indexOf((a.name || "").trim().toLowerCase()), ib = order.indexOf((b.name || "").trim().toLowerCase()); return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib); });
    // "Courtney to edit" renders as "Courtney drafted" and points at her
    // DRAFTED CONTENT folder (Kiabeth, Aug 26) — the drafts are what the team
    // opens from here, not the raw to-edit pool.
    const links = [{ label: wm3 + " folder", url: "https://drive.google.com/drive/folders/" + mF.id }].concat(subs.map((f) => { const nmL = (f.name || "").trim(); if (/^courtney to edit$/i.test(nmL)) return { label: "Courtney drafted", url: "https://drive.google.com/drive/folders/1woGS7L4PQwFcNOu3sxBtTXP2ZIo8DMkc" }; return { label: wm3 + " → " + nmL, url: "https://drive.google.com/drive/folders/" + f.id }; }));
    if (SBOARD.key === "the-fold") {
      for (const mn of activeMosL3) {
        if (mn.toLowerCase() === wm3.toLowerCase()) continue;
        let mF2 = top.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === mn.toLowerCase());
        if (!mF2) { try { mF2 = await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,mimeType", { method: "POST", headers: { Authorization: "Bearer " + gtL3, "Content-Type": "application/json" }, body: JSON.stringify({ name: mn, mimeType: "application/vnd.google-apps.folder", parents: [SIS3] }) })).json(); if (mF2 && mF2.id) top.push({ ...mF2, mimeType: "application/vnd.google-apps.folder" }); } catch (eMk2) { mF2 = null; } }
        if (!mF2 || !mF2.id) continue;
        try { const subs2 = (await lsL3(mF2.id)).filter((f) => f.mimeType === "application/vnd.google-apps.folder"); for (const need of ["Cover Photos", "Carousel", "Reels"]) { if (!subs2.some((f) => (f.name || "").trim().toLowerCase() === need.toLowerCase())) await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id", { method: "POST", headers: { Authorization: "Bearer " + gtL3, "Content-Type": "application/json" }, body: JSON.stringify({ name: need, mimeType: "application/vnd.google-apps.folder", parents: [mF2.id] }) }); } } catch (eS2) {}
        links.push({ label: mn + " folder", url: "https://drive.google.com/drive/folders/" + mF2.id });
      }
    }
    // Captions + Hashtags doc and the grid archive ride INSIDE the month group
    // (her ask, Aug 26) — the "<month> → X" label is what nests them in the
    // Links sheet, and they follow the working month automatically.
    if (SBOARD.key === "lavalle-sisters") links.push({ label: wm3 + " → Captions + Hashtags", url: "https://docs.google.com/document/d/1Do98h-x2dl4Wj8suLLHTXrm_2GSOmfN9nyUQhFRXLrI/edit" });
    if (SBOARD.key === "lavalle-sisters") links.push({ label: wm3 + " → Grid", url: "https://drive.google.com/drive/folders/" + (((await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("name='Lavalle Sisters — Grid Archive' and mimeType='application/vnd.google-apps.folder' and trashed=false") + "&fields=files(id)", { headers: { Authorization: "Bearer " + gtL3 } })).json()).files || [])[0] || {}).id });
    // Oct 21 2026 (month tabs): a next-month "(proposal)" list's month folder
    // rides the Links card BEFORE the working month advances — its approved
    // covers and reel covers live there and the team needs the link now.
    if (SBOARD.key === "lavalle-sisters") {
      try {
        const rawP5 = await kvGet("lavalle_data"); const blobP5 = Array.isArray(rawP5) ? rawP5[0] : rawP5;
        const bdP5 = blobP5 && blobP5.boards && blobP5.boards[SBOARD.key];
        const mos5 = [...new Set((bdP5 ? bdP5.lists : []).filter((l) => l.month && /^schedule\s*1\s*[-–]\s*21\b\s*\S/i.test((l.name || "").trim())).map((l) => l.month))];
        for (const mn5 of mos5) {
          if (mn5.toLowerCase() === wm3.toLowerCase()) continue;
          const mF5 = top.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === mn5.toLowerCase());
          if (mF5) links.push({ label: mn5 + " folder (next cycle covers)", url: "https://drive.google.com/drive/folders/" + mF5.id });
        }
      } catch (e5) {}
    }
    links.push({ label: (SBOARD.key === "the-fold" ? "The Fold" : "Lavalle Sisters") + " (all months)", url: "https://drive.google.com/drive/folders/" + SIS3 });
    // Pinned links survive every rebuild (the card's links are REPLACED each
    // run, so anything hand-added would vanish on the next pinger tick).
    // Owner POST {extra:[{label,url}...]} stores the pinned list.
    if (Array.isArray((req.body || {}).extra)) await kvSet("sisters_links_extra" + SBOARD.kvSuffix, req.body.extra.filter((e) => e && e.label && e.url).map((e) => ({ label: String(e.label).slice(0, 80), url: String(e.url).slice(0, 300) })).slice(0, 20));
    const extraL3 = (await kvGet("sisters_links_extra" + SBOARD.kvSuffix)) || [];
    for (const e of extraL3) links.push({ label: e.label, url: e.url });
    const rawL3 = await kvGet("lavalle_data"); const blobL3 = Array.isArray(rawL3) ? rawL3[0] : rawL3;
    const bdL3 = blobL3 && blobL3.boards && blobL3.boards[SBOARD.key];
    if (!bdL3) { res.json({ ok: false }); return; }
    const soL3 = bdL3.lists.find((l) => /strategy outline/i.test(l.name || "")) || bdL3.lists[0];
    let lc = bdL3.cards.find((c) => /^links\b/i.test((c.name || "").trim()));
    if (!lc) { lc = { id: "c" + Math.random().toString(36).slice(2, 10), listId: soL3.id, name: "Links", labels: [], members: [], attachments: [], done: false }; bdL3.cards.push(lc); }
    lc.name = "Links — " + wm3 + " folders (auto)";
    // Clean hyperlinks only (her rule): the card shows just the word — "Carousels",
    // "Reels" — each a click straight into its Drive folder. No raw URLs anywhere.
    // Deduped by label: Drive sometimes holds two folders with the same name.
    // Hand-added links SURVIVE the rebuild (her rule, Sep 16 2026). Links this
    // function generates are stamped a:1, so a rebuild drops only what it made
    // and keeps anything typed onto the card by hand. Links written before the
    // stamp existed are matched by URL against the fresh set, so the first run
    // after this change doesn't leave duplicates behind.
    const seenLb = new Set();
    const freshLb = links.filter((l) => { const k = String(l.label).toLowerCase(); if (seenLb.has(k)) return false; seenLb.add(k); return true; })
      .map((l) => ({ id: "l" + Math.random().toString(36).slice(2, 8), n: l.label, u: l.url, a: 1 }));
    const autoUrls = new Set(freshLb.map((l) => String(l.u)));
    const keptLb = (lc.links || []).filter((l) => !l.a && !autoUrls.has(String(l.u)));
    lc.links = [...freshLb, ...keptLb];
    lc.desc = "Drive shortcuts for the month we're working in — tap a link below. Updates itself when the working month changes.";
    await kvSet("lavalle_data", blobL3);
    res.json({ ok: true, month: wm3, links: links.length });
    return;
  }
  // ── Sisters grid card (To Do column) ─────────────────────────────────────
  // Her rule: a "Grid" card under To Do whose cover is ALWAYS the grid window
  // we're in — 1-9 → 1-21 → 22-30 → 31-42 — rendered from the live tiles with
  // small white post numbers (1-42) top-left; all four windows attached as a
  // slideshow. Runs on the pinger; window = today's post number (start Aug 22).
  if (op === "sisters_grid_card" && req.method === "POST") {
    try {
    const okKeyC = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authC = okKeyC ? null : await getAuthEarly(req);
    if (!okKeyC && !ownerRole(authC)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const g1 = (await kvGet("sisters_grid_tiles_1" + SBOARD.kvSuffix)) || { tiles: [] };
    const g2 = (await kvGet("sisters_grid_tiles_2" + SBOARD.kvSuffix)) || { tiles: [] };
    const all = [...(g1.tiles || []), ...(g2.tiles || [])];
    if (all.length < 21) { res.json({ ok: false, error: "tiles not seeded" }); return; }
    const Jimp = (await import("jimp")).default;
    // Quiet numerals (her note: the pixel digits read too techy): thin Inter
    // numbers rendered by resvg from the bundled font, soft shadow, small.
    const { initWasm: initW, Resvg: ResvgN } = await import("@resvg/resvg-wasm");
    const fsN = await import("node:fs"); const pathN = await import("node:path");
    try { await initW(fsN.readFileSync(pathN.join(process.cwd(), "assets", "resvg.wasm"))); } catch (eW0) { if (!/already/i.test(String(eW0 && eW0.message))) throw eW0; }
    const interN = new Uint8Array(fsN.readFileSync(pathN.join(process.cwd(), "assets", "fonts", "Inter-Regular.ttf")));
    const chipCache = {};
    const numChip = async (n) => {
      if (chipCache[n]) return chipCache[n];
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="110" height="56" viewBox="0 0 110 56"><text x="11" y="41" font-family="Inter" font-size="30" fill="rgba(26,26,26,0.5)">${n}</text><text x="10" y="40" font-family="Inter" font-size="30" fill="#FFFFFF">${n}</text></svg>`;
      const png = Buffer.from(new ResvgN(svg, { fitTo: { mode: "original" }, font: { fontBuffers: [interN], loadSystemFonts: false, defaultFontFamily: "Inter" } }).render().asPng());
      chipCache[n] = await Jimp.read(png);
      return chipCache[n];
    };
    const drawNum = async (img, text) => { img.composite(await numChip(text), 4, 2); };
    const tileCache = {};
    const getTile = async (cover) => {
      if (tileCache[cover]) return tileCache[cover].clone();
      const u = /^https?:/.test(cover) ? cover : APP_ORIGIN + cover;
      const r = await fetch(u); if (!r.ok) return null;
      const t = (await Jimp.read(Buffer.from(await r.arrayBuffer()))).cover(360, 480);
      tileCache[cover] = t; return t.clone();
    };
    const rangeOf = (a, b) => {
      const ds = [];
      for (let n0 = a; n0 <= b; n0++) if (dateP[n0]) ds.push(dateP[n0]);
      if (!ds.length) return "";
      ds.sort((x, y) => x.t - y.t);
      return ds[0].label + (ds.length > 1 ? " \u2013 " + ds[ds.length - 1].label : "");
    };
    const HDR = 64;
    const courtP = new Set(); // fold: dotted posts come from the Courtney card tag (no C tiles there)
    // Oct 21 2026 (her note): a next-month proposal list rides combined slots
    // 22-42 internally, but its posts ARE 1-21 \u2014 every number a person sees
    // (tile numerals, window headers, view labels) shows the post's own number.
    const shiftP = new Set();
    // HER ASK (Dec 1 2026): a month window must read as whole rows of three, the
    // way the feed does. December's own posts make ten, so the window reaches BACK
    // over the last already-posted tiles until the count divides by three, and
    // draws those borrowed ones washed out so it is obvious they are already up.
    // Only crossed-off posts are ever borrowed, so an upcoming post is never
    // pulled out of the month it belongs to.
    const fadeP = new Set();
    // "post this next" marker (her ask Oct 25 2026): on boards with no Courtney
    // weave, the first post that is not crossed off wears the dot, so the grid
    // card always shows which one is up. Assigned once doneP/presentP are built.
    let nextP = null;
    const dispOf = (s) => (shiftP.has(s) ? s - 21 : s);
    const render = async (from, to) => {
      const slice = all.slice(from - 1, to);
      const n = slice.length, rows = Math.ceil(n / 3);
      const rng = rangeOf(from, to);
      const cv = await new Jimp(1080, rows * 480 + HDR, 0xf2efe9ff);
      const hdrTxt = ("Posts " + dispOf(from) + "\u2013" + dispOf(to) + (rng ? "  \u00b7  " + rng : "")).replace(/&/g, "&amp;");
      const hdrSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="1080" height="${HDR}"><text x="24" y="42" font-family="Inter" font-size="30" fill="#787268">${hdrTxt}</text></svg>`;
      try { cv.composite(await Jimp.read(Buffer.from(new ResvgN(hdrSvg, { fitTo: { mode: "original" }, font: { fontBuffers: [interN], loadSystemFonts: false, defaultFontFamily: "Inter" } }).render().asPng())), 0, 0); } catch (eH) {}
      for (let i = 0; i < n; i++) {
        try {
          const t = await getTile(slice[i].cover); if (!t) continue;
          await drawNum(t, dispOf(from + i));
          if (slice[i].tag === "C" || courtP.has(from + i) || nextP === from + i) { const cx = 360 - 26, cy = 26, rr = 9; t.scan(cx - rr - 4, cy - rr - 4, (rr + 4) * 2, (rr + 4) * 2, function (x2, y2, idx2) { const dd = (x2 - cx) * (x2 - cx) + (y2 - cy) * (y2 - cy); if (dd <= rr * rr) { this.bitmap.data[idx2] = 255; this.bitmap.data[idx2 + 1] = 255; this.bitmap.data[idx2 + 2] = 255; } else if (dd <= (rr + 2) * (rr + 2)) { this.bitmap.data[idx2] = 120; this.bitmap.data[idx2 + 1] = 114; this.bitmap.data[idx2 + 2] = 104; } }); }
          if (fadeP.has(from + i)) t.opacity(0.32);
          cv.composite(t, (2 - (i % 3)) * 360, HDR + (rows - 1 - Math.floor(i / 3)) * 480);
        } catch (e1) {}
      }
      cv.quality(86);
      const buf = await cv.getBufferAsync(Jimp.MIME_JPEG);
      const mid = "gw" + createHash("sha256").update(buf).digest("hex").slice(0, 14);
      await mediaStore(mid, "image/jpeg", buf);
      return "/cover/" + mid + ".jpg";
    };
    // HER RULE: the Grid card always scrolls through the grid in these four
    // windows, in this order: 1-9, 10-21, 22-30, 31-42.
    let WINDOWS = [[1, 9], [10, 21], [22, 30], [31, 42]];
    let winName = null; // month windows name themselves ("November"); null = the numbered 1-9 / 10-21 windows
    // one window per invocation (each render is ~10-20s on serverless); results
    // cached against a hash of the tile set so a rearrangement re-renders and an
    // unchanged grid costs nothing. The pinger's repeated calls converge.
    // which window are we in? computed FIRST so the window the card DISPLAYS
    // renders first — a tile change shows on the card after ONE render call.
    // HER RULE (Sep 3): the card's cover follows COMPLETION, not the calendar —
    // the first post not yet checked off decides the window, so the moment a
    // window's posts are all done the cover advances to the next set.
    let postN = 0;
    const doneP = new Set(), presentP = new Set(), dateP = {}, cardOf = {};
    try {
      const rawP = await kvGet("lavalle_data"); const blobP = Array.isArray(rawP) ? rawP[0] : rawP;
      const bdP = blobP && blobP.boards && blobP.boards[SBOARD.key];
      // Oct 21 2026: month-tabbed cycles overlap now — the NEXT month's
      // "Schedule 1-21 · Nov" proposal list maps to combined slots 22-42 so
      // its Post 1-21 never collide with the current cycle's numbering (and
      // the card cover advances into the new grid once the old one is done).
      const listName = {}; for (const l of (bdP ? bdP.lists : [])) listName[l.id] = l.name || "";
      const schedP = (bdP ? bdP.lists : []).filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim()) || /^schedule\s*1\s*[-\u2013]\s*21\b\s*\S/i.test((l.name || "").trim()) || /^schedule\s*[\u00b7\u2022]/i.test((l.name || "").trim())).map((l) => l.id);
      const undated = []; let bestN = 0, bestT = Infinity;
      const MO_W = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
      for (const c of (bdP ? bdP.cards : [])) {
        if (c._deleted) continue; // a removed post must not keep its month window (and month card) alive
        if (!schedP.includes(c.listId)) continue;
        let n = Number((/^post\s*(\d+)/i.exec(c.name || "") || [])[1] || 0);
        if (!n) continue;
        if (/^schedule\s*1\s*[-–]\s*21\b\s*\S/i.test((listName[c.listId] || "").trim()) && n <= 21) { n += 21; shiftP.add(n); }
        presentP.add(n);
        cardOf[n] = c.id; // which card made this tile — the grid card overlays tap targets with it
        const mD = /^post\s*\d+\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+([A-Za-z]+)\s+(\d+)/i.exec(c.name || "");
        if (mD && MO_W[mD[1].toLowerCase()] != null) {
          const mo = MO_W[mD[1].toLowerCase()];
          dateP[n] = { t: Date.UTC(mo >= 6 ? 2026 : 2027, mo, Number(mD[2])), label: mD[1].slice(0, 3).replace(/^./, (ch) => ch.toUpperCase()) + " " + Number(mD[2]) };
        }
        if (!SBOARD.hasCourtney && (c.labels || []).some((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() === "courtney")) courtP.add(n);
        if (c.done) { doneP.add(n); continue; }
        // Sep 27 2026 (cycle rollover): numbers restart each cycle, so "first
        // undone number" lies while two cycles overlap — the current post is
        // the undone card with the EARLIEST date in its name.
        if (dateP[n]) { if (dateP[n].t < bestT) { bestT = dateP[n].t; bestN = n; } }
        else undated.push(n);
      }
      postN = bestN || 0;
      if (!postN) { postN = 1; while (postN <= 42 && doneP.has(postN)) postN++; }
    } catch (eDN) {}
    if (!postN) { // fallback: date walk (one post per day from Aug 26, doubles on 26+28)
      const start = Date.UTC(2026, 7, 26);
      postN = Math.min(42, Math.max(1, Math.floor((Date.now() - start) / 86400000) + 1 + 2));
    }
    // MONTH WINDOWS (the Fold, Nov 11 2026). Post-number windows (1-9, 10-21...)
    // are the right unit on Sisters, where one cycle IS one month. On a board
    // whose month sub-tabs come from each post's own DATE, a 1-9 window
    // straddles two months - so every month tab showed the SAME grid image
    // (hers: "the other months december, january the grid is not different, it
    // is identical to november and that should not be the case"). Here each
    // window is a calendar month, so the tab and the grid agree.
    if (SBOARD.monthWindows) {
      const MO_NM = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
      const mw = [];
      let run = null;
      for (let n0 = 1; n0 <= 42; n0++) {
        if (!presentP.has(n0) || !dateP[n0]) { run = null; continue; }
        const mo0 = new Date(dateP[n0].t).getUTCMonth();
        if (run && run.mo === mo0 && run.b === n0 - 1) { run.b = n0; continue; }
        run = { mo: mo0, a: n0, b: n0 }; mw.push(run);
      }
      for (const w of mw) {
        while ((w.b - w.a + 1) % 3 !== 0) {
          const pv = w.a - 1;
          if (pv < 1 || !presentP.has(pv) || !doneP.has(pv) || !all[pv - 1] || !all[pv - 1].cover) break;
          w.a = pv; fadeP.add(pv);
        }
      }
      if (mw.length) { WINDOWS = mw.map((w) => [w.a, w.b]); winName = mw.map((w) => MO_NM[w.mo]); }
    }
    // TAP A PHOTO, OPEN THAT POST (her ask Nov 28 2026). The window image is one
    // flat JPEG, so the app has no way of knowing what it is looking at — ship
    // the post map beside it. Same geometry render() composites with: a 1080-wide
    // canvas, 360x480 tiles, an HDR-tall header strip, post 1 bottom-right. The
    // map is built from the card scan, not from the image, so it is current even
    // when the montage itself comes from cache and is never re-rendered.
    const gridMap = (a, b) => {
      const to = Math.min(b, all.length);
      if (to < a) return null;
      const posts = [];
      for (let n0 = a; n0 <= to; n0++) posts.push({ d: dispOf(n0), c: cardOf[n0] || null });
      return { from: dispOf(a), to: dispOf(to), rows: Math.ceil(posts.length / 3), hdr: HDR, tw: 360, th: 480, posts };
    };
    const WIX = WINDOWS.map((_, i) => i);
    const coverHash = "w5" + createHash("sha256").update(JSON.stringify(all.map((t) => t.cover + t.tag))).digest("hex").slice(0, 12); // covers-only key, published for the strategy op
    const tilesHash = "w6" + createHash("sha256").update(JSON.stringify(all.map((t) => t.cover + t.tag)) + "|" + WINDOWS.map(([a, b], wi) => (winName ? winName[wi] + ":" : "") + a + "-" + b + ":" + rangeOf(a, b)).join(",") + "|d" + [...shiftP].sort((x, y) => x - y).join(".") + "|n" + (nextP == null ? "" : nextP) + "|f" + [...fadeP].sort((x, y) => x - y).join(".")).digest("hex").slice(0, 12); // w6 = date strip above each window
    let cacheW = (await kvGet("sisters_grid_card_views" + SBOARD.kvSuffix)) || {};
    if (cacheW.hash !== tilesHash || (req.body || {}).force) cacheW = { hash: tilesHash, coverHash, views: {} };
    // HER RULE (Sep 28): a window whose posts are ALL crossed off leaves the
    // card entirely — no slide, no render. A window counts as complete when it
    // has cards on the board and every one of them is done.
    const winDone = (a, b) => { let any = false; for (let n0 = a; n0 <= b; n0++) { if (presentP.has(n0)) { any = true; if (!doneP.has(n0)) return false; } } return any; };
    const winHasCovers = (a0, b0) => all.slice(a0 - 1, b0).some((t) => t && t.cover);
    let activeW = WIX.filter((wi) => !winDone(WINDOWS[wi][0], WINDOWS[wi][1]) && winHasCovers(WINDOWS[wi][0], WINDOWS[wi][1]));
    // Her rule "a finished window leaves the card" governs which windows are
    // SLIDES on the auto card — it must not stop those windows being RENDERED.
    // It used to do both, and that froze the month card: once posts 1-9 were all
    // crossed off, the "grid — posts 1–9" image on Grid and Contributions could
    // never be rebuilt, so a cover changed on an already-posted card never showed
    // (hers, Nov 10 2026: "the card courtney had changed ... never updated the
    // grid and contribution card on that column ... this seems to be a persistent
    // issue"). Render every window that has covers; filter the slides separately.
    const renderW = WIX.filter((wi) => winHasCovers(WINDOWS[wi][0], WINDOWS[wi][1]));
    if (!SBOARD.hasCourtney) { for (let n0 = 1; n0 <= 42; n0++) { if (presentP.has(n0) && !doneP.has(n0)) { nextP = n0; break; } } }
    let cur = winName
      ? Math.max(0, WINDOWS.findIndex(([a0, b0]) => postN >= a0 && postN <= b0))
      : (postN <= 9 ? 0 : postN <= 21 ? 1 : postN <= 30 ? 2 : 3);
    if (!activeW.length) activeW = [cur]; // whole cycle done: keep the current view up
    if (!activeW.includes(cur)) cur = activeW.find((wi) => wi > cur) != null ? activeW.find((wi) => wi > cur) : activeW[activeW.length - 1];
    let rendered = null;
    // Render EVERY missing window the time budget allows (a rename/re-date used
    // to leave the card one slide for up to an hour — her complaint, Oct 5 2026),
    // and self-kick for whatever is left so the card converges in ~a minute.
    const t0W = Date.now();
    for (const wi of [cur, ...renderW.filter((x) => x !== cur)]) {
      if (cacheW.views[wi]) continue;
      if (rendered != null && Date.now() - t0W > 36000) break;
      const [a, b] = WINDOWS[wi];
      cacheW.views[wi] = await render(a, Math.min(b, all.length)); rendered = wi;
      cacheW.coverHash = coverHash; cacheW.active = activeW;
      await kvSet("sisters_grid_card_views" + SBOARD.kvSuffix, cacheW);
    }
    const missingW = renderW.filter((wi) => !cacheW.views[wi]);
    if (missingW.length && process.env.PUBLISH_KEY) {
      try { const acK = new AbortController(); setTimeout(() => acK.abort(), 1200); await fetch(APP_ORIGIN + "/api/data?op=sisters_grid_card" + (SBOARD.qs || ""), { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: "{}", signal: acK.signal }).catch(() => {}); } catch (eKk) {}
    }
    const views = WINDOWS.map(([a, b], wi) => { const rng = rangeOf(a, b); return { label: (winName ? winName[wi] : "Grid " + dispOf(a) + "–" + dispOf(b)) + (rng ? " · " + rng : ""), month: winName ? winName[wi] : null, url: cacheW.views[wi] || null, slide: activeW.includes(wi), grid: gridMap(a, b) }; });
    // The card updates on EVERY call that has the current window — even while
    // the other windows are still rendering — so it never shows a stale grid.
    if (views[cur].url) {
      const rawC = await kvGet("lavalle_data");
      const blobC = Array.isArray(rawC) ? rawC[0] : rawC;
      const bdC = blobC && blobC.boards && blobC.boards[SBOARD.key];
      if (bdC) {
        const todo = bdC.lists.find((l) => /grid/i.test(l.name || "")) || bdC.lists.find((l) => /^to\s*do$/i.test((l.name || "").trim())) || (!SBOARD.hasCourtney ? bdC.lists.find((l) => /strategy outline/i.test(l.name || "")) : null);
        if (todo && winName) {
          // ONE GRID CARD PER MONTH (the Fold, Nov 11 2026). The month sub-tabs
          // filter card by card, so a single grid card showed the identical
          // image on every tab. Each month now gets its own card, named for the
          // month so the tab strip can place it.
          const autoRxG = /^grid\b.*\(auto\)\s*$/i;
          // Nov 23 2026 (her: "somehow the december grid is in november grid and
          // contributions column and it shouldn't be"). Every month's card used to
          // be filed in `todo` - the FIRST list matching /grid/ - so on a board with
          // one Grid and Contributions column PER month tab, December's grid landed
          // in November's column. Each card now lives in the grid list tagged with
          // its own month; a board with a single grid list is unchanged.
          const gridListsG = bdC.lists.filter((l) => /grid/i.test(l.name || ""));
          const gridIdsG = new Set(gridListsG.map((l) => l.id));
          const listForG = (mo) => gridListsG.find((l) => String(l.month || "").trim().toLowerCase() === String(mo || "").trim().toLowerCase()) || todo;
          const spareG = bdC.cards.filter((c) => !c._deleted && gridIdsG.has(c.listId) && autoRxG.test(c.name || ""));
          const wantNames = views.filter((v) => v.url && v.month).map((v) => "Grid – " + v.month + " (auto)");
          let changedM = false;
          views.forEach((v, wi) => {
            if (!v.url || !v.month) return;
            const nmG = "Grid – " + v.month + " (auto)";
            let cG = spareG.find((c) => (c.name || "").trim() === nmG);
            // reuse a stale auto card (the old numbered-window one) before making a new one
            if (!cG) cG = spareG.find((c) => !wantNames.includes((c.name || "").trim()));
            if (cG) spareG.splice(spareG.indexOf(cG), 1);
            else { cG = { id: "c" + Math.random().toString(36).slice(2, 10), listId: listForG(v.month).id, labels: [], members: [], attachments: [], links: [], done: false, desc: "", name: nmG }; bdC.cards.push(cG); }
            const tgtG = listForG(v.month);
            if (cG.listId !== tgtG.id) { cG.listId = tgtG.id; cG._touched = Date.now(); changedM = true; }
            const attG = [{ id: "a" + Math.random().toString(36).slice(2, 9), name: v.label, url: v.url, type: "image/jpeg", grid: v.grid || null }];
            const descG = "Auto-updating grid for " + v.month + " – Posts " + WINDOWS[wi][0] + "–" + WINDOWS[wi][1] + ", as the feed will read. Tap a photo to open that post. Numbers = post order. White dot = Courtney's post.";
            const gridSameG = JSON.stringify((((cG.attachments || [])[0] || {}).grid) || null) === JSON.stringify(v.grid || null);
            if ((cG.name || "").trim() !== nmG || cG.cover !== v.url || cG.desc !== descG || !gridSameG || JSON.stringify((cG.attachments || []).map((x) => x.url)) !== JSON.stringify([v.url])) {
              cG.name = nmG; cG.cover = v.url; cG.attachments = attG; cG.desc = descG;
              cG._touched = Date.now(); changedM = true;
            }
          });
          if (changedM) { bdC._rev = (bdC._rev || 0) + 1; bdC._stamp = Date.now(); await kvSet("lavalle_data", blobC); }
        } else if (todo) {
          let card = bdC.cards.find((c) => c.listId === todo.id && /^grid\b/i.test(c.name || ""));
          if (!card) { card = { id: "c" + Math.random().toString(36).slice(2, 10), listId: todo.id, name: "Grid", labels: [], members: [], attachments: [], links: [], done: false, desc: "" }; bdC.cards.unshift(card); }
          const wantName = "Grid — " + views[cur].label + " (auto)";
          const activeLabels = activeW.map((wi) => WINDOWS[wi][0] + "–" + WINDOWS[wi][1]).join(", ");
          // a proposal month's windows stay OFF this card (Oct 21 2026 — they
          // live on that month's own Grid and Contributions card until promotion)
          const atts = views.filter((v, wi) => v.url && v.slide && !(() => { const [a0, b0] = WINDOWS[wi]; for (let s0 = a0; s0 <= b0; s0++) if (shiftP.has(s0)) return true; return false; })()).map((v) => ({ id: "a" + Math.random().toString(36).slice(2, 9), name: v.label, url: v.url, type: "image/jpeg", grid: v.grid || null }));
          const changedC = card.name !== wantName || card.cover !== views[cur].url || JSON.stringify((card.attachments || []).map((x) => x.url)) !== JSON.stringify(atts.map((x) => x.url))
            || JSON.stringify((card.attachments || []).map((x) => x.grid || null)) !== JSON.stringify(atts.map((x) => x.grid || null)); // a renamed/renumbered post changes the tap map without changing the image
          if (changedC) {
            card.name = wantName;
            card.cover = views[cur].url;
            card.attachments = atts;
            // Nov 9 2026 (Courtney, re-ordering Fold covers live): this write used to
            // leave _touched alone, so a tab still holding the PREVIOUS render
            // looked like an "informed edit" to mergeBoard and silently saved
            // the old grid image back. Stamp it so the save path can tell.
            card._touched = Date.now();
            card.desc = "Auto-updating grid preview. Swipe through the remaining grid windows (" + activeLabels + ") — a window drops off once all its posts are crossed off. White dot = Courtney's post. Numbers = post order.";
          }
          // Oct 29 2026 (her: "i changed the post 13 cover but it hasnt uploaded
          // under grid and contributions card and weve had this issue in the
          // past"): the block above refreshes ONE card — the auto card in the
          // FIRST list matching /grid/i. A month-tabbed board also has a
          // per-month "Grid · <Month>" card in its OWN Grid list, and those
          // attachments were written once and then never tracked a re-render,
          // so a changed cover showed on the card but not in the month grid.
          // Remap EVERY grid card's attachments by window range.
          const urlByRange = {}, gridByRange = {};
          views.forEach((v, wi) => { if (v.url) { urlByRange[WINDOWS[wi][0] + "-" + WINDOWS[wi][1]] = v.url; gridByRange[WINDOWS[wi][0] + "-" + WINDOWS[wi][1]] = v.grid || null; } });
          let remapped = false;
          for (const lG of bdC.lists) {
            if (!/grid/i.test(lG.name || "")) continue;
            for (const cG of bdC.cards) {
              if (cG.listId !== lG.id || !/^grid\b/i.test(cG.name || "") || cG === card) continue;
              const beforeU = (cG.attachments || []).map((x) => x.url);
              const beforeG = JSON.stringify((cG.attachments || []).map((x) => x.grid || null));
              cG.attachments = (cG.attachments || []).map((a) => {
                const m = String(a.name || "").match(/(\d+)\s*[\u2013-]\s*(\d+)/);
                const u = m && urlByRange[m[1] + "-" + m[2]];
                if (!u) return a;
                const g = gridByRange[m[1] + "-" + m[2]] || null;
                return u !== a.url || JSON.stringify(a.grid || null) !== JSON.stringify(g) ? Object.assign({}, a, { url: u, grid: g }) : a;
              });
              // a cover pointing at one of this card's own window images follows
              // that same window forward rather than going stale or dangling
              const ci = beforeU.indexOf(cG.cover);
              if (ci >= 0 && cG.attachments[ci] && cG.attachments[ci].url) cG.cover = cG.attachments[ci].url;
              if (JSON.stringify((cG.attachments || []).map((x) => x.url)) !== JSON.stringify(beforeU)
                || JSON.stringify((cG.attachments || []).map((x) => x.grid || null)) !== beforeG) { cG._touched = Date.now(); remapped = true; }
            }
          }
          if (changedC || remapped) {
            // Bump the board rev/stamp like every other server-side write
            // (op=board_cards_patch does). Without it an open tab never learns
            // the grid card moved and keeps saving its stale copy over it.
            bdC._rev = (bdC._rev || 0) + 1; bdC._stamp = Date.now();
            await kvSet("lavalle_data", blobC);
          }
        }
      }
    }
    if (missingW.length) { res.json({ ok: true, partial: true, renderedWindow: rendered, next: missingW[0] }); return; }
    res.json({ ok: true, window: views[cur].label, postN, views });
    return;
    } catch (eGC) {
      // Until Dec 1 2026 this op threw straight out of the handler, so every
      // failure arrived as a bare Vercel 500 with nothing to debug. Report it.
      console.error("sisters_grid_card failed", eGC);
      res.status(500).json({ error: "grid_card_failed", detail: String((eGC && eGC.stack) || eGC).slice(0, 400) });
      return;
    }
  }
  // ── Sisters grid tiles: her hand-rearrange editor ────────────────────────
  // KV holds each named grid's tile list (cover URL + K/C tag). GET returns it;
  // POST {grid, tiles} seeds it; POST {grid, order} applies her tap-swap
  // arrangement, re-renders the montage (white-dot C markers), updates the
  // media-store view AND replaces the Drive archive file so every surface
  // shows her version.
  if (op === "sisters_grid_tiles") {
    const okKeyT0 = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authT2 = okKeyT0 ? { name: "house" } : await getAuthEarly(req);
    if (!authT2) { res.status(401).json({ error: "Locked." }); return; }
    if (req.method === "GET") {
      const g = String(req.query.grid || "1").replace(/[^12]/g, "") || "1";
      if (req.query.hist) {
        // per-save history ring (who/when + the arrangement each save replaced)
        res.json({ grid: g, hist: (await kvGet("sisters_grid_hist_" + g + SBOARD.kvSuffix)) || [] });
        return;
      }
      const t = (await kvGet("sisters_grid_tiles_" + g + SBOARD.kvSuffix)) || null;
      const tray = (await kvGet("sisters_grid_tray" + SBOARD.kvSuffix)) || [];
      res.json({ grid: g, tiles: t && t.tiles ? t.tiles : [], tray, view: t && t.mid ? "/cover/" + t.mid + ".jpg" : null, locked: !!(t && t.locked) });
      return;
    }
    const bT = req.body || {};
    const g = String(bT.grid || "1").replace(/[^12]/g, "") || "1";
    // A data: URL here means a photo upload silently failed client-side — the
    // 300-char slice below would store it truncated (a permanently broken tile,
    // the Sep 6 pool rot). Refuse loudly instead so the editor can say so.
    const hasDataUrl = (arr, pick) => Array.isArray(arr) && arr.some((x) => /^data:/i.test(String(pick ? pick(x) : x || "")));
    if (hasDataUrl(bT.tiles, (t) => t && t.cover) || hasDataUrl(bT.tray)) {
      res.status(400).json({ error: "a photo in this arrangement never finished uploading. Re-add it to the photo pool, place it, and save again." });
      return;
    }
    // the tray (her photo pool) is shared across both grids and can be saved
    // alone — deleting or adding pool photos shouldn't force a re-render
    if (Array.isArray(bT.tray) && !Array.isArray(bT.tiles) && !Array.isArray(bT.order)) {
      await kvSet("sisters_grid_tray" + SBOARD.kvSuffix, bT.tray.map((t) => String(t || "").slice(0, 300)).slice(0, 200));
      res.json({ ok: true, tray: true });
      return;
    }
    if (typeof bT.locked === "boolean" && !Array.isArray(bT.tiles) && !Array.isArray(bT.order)) {
      const isCourtneyT2 = /courtney/i.test(String(authT2.name || "")) || String(authT2.email || "").toLowerCase() === "courtney@itsdoestudio.com";
      if (!ownerRole(authT2) && !isCourtneyT2) { res.status(403).json({ error: "Only Kiabeth or Courtney can lock or unlock the grid." }); return; }
      const recL = (await kvGet("sisters_grid_tiles_" + g + SBOARD.kvSuffix)) || { tiles: [], mid: null };
      recL.locked = bT.locked;
      await kvSet("sisters_grid_tiles_" + g + SBOARD.kvSuffix, recL);
      res.json({ ok: true, grid: g, locked: !!recL.locked });
      return;
    }
    let rec = (await kvGet("sisters_grid_tiles_" + g + SBOARD.kvSuffix)) || { tiles: [], mid: null };
    if (rec.locked) { res.status(409).json({ error: "This grid is locked — unlock it before moving tiles." }); return; }
    const courtMT = new Set(); // fold: Courtney-tagged post numbers, dotted on the montage
    const prevTilesW = (rec.tiles || []).map((t) => ({ cover: t.cover, tag: t.tag })); // what the cards currently follow
    // Per-tile change time. sisters_card_cover_sync used to settle a card/tile
    // disagreement with "newer side wins" against rec.at — a GRID-WIDE stamp —
    // so ANY grid save made EVERY tile look newer than an earlier card-side
    // cover edit, and that edit was silently overwritten by the old photo.
    // A tile keeps its timestamp as long as it keeps its photo; a genuinely new
    // photo gets a fresh one.
    const prevAtByCover = {};
    (rec.tiles || []).forEach((t) => { if (t && t.cover) prevAtByCover[t.cover] = t.at || rec.at || 0; });
    if (Array.isArray(bT.tiles) && bT.tiles.length) {
      rec.tiles = bT.tiles.map((t) => { const cv0 = String(t.cover || "").slice(0, 300); return { cover: cv0, tag: t.tag === "C" ? "C" : "K", at: prevAtByCover[cv0] || Date.now() }; }).slice(0, 40);
    } else if (Array.isArray(bT.order) && bT.order.length === rec.tiles.length) {
      const seen = new Set(bT.order.map(Number));
      if (seen.size === rec.tiles.length) rec.tiles = bT.order.map((i) => rec.tiles[Number(i)]);
    } else { res.status(400).json({ error: "expected tiles or a complete order" }); return; }
    if (Array.isArray(bT.tray)) await kvSet("sisters_grid_tray" + SBOARD.kvSuffix, bT.tray.map((t) => String(t || "").slice(0, 300)).slice(0, 200));
    // Write the arrangement back onto the Schedule cards so the cover she
    // placed (or reframed) in the grid IS the card's cover when it schedules.
    try {
      const rawW = await kvGet("lavalle_data");
      const blobW = Array.isArray(rawW) ? rawW[0] : rawW;
      const bdW = blobW && blobW.boards && blobW.boards[SBOARD.key];
      if (bdW && !SBOARD.hasCourtney) {
        // Fold: her Courtney-tagged posts get the white grid dot (tags stay K so cover writeback keeps flowing).
        for (const l0 of bdW.lists.filter((l) => /^schedule\s*(1\s*[-\u2013]\s*21|22\s*[-\u2013]\s*42)\s*$/i.test((l.name || "").trim()))) for (const c0 of bdW.cards.filter((c) => !c._deleted && c.listId === l0.id)) { const n0 = Number((/^post\s*(\d+)/i.exec(c0.name || "") || [])[1] || 0); if (n0 && (c0.labels || []).some((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() === "courtney")) courtMT.add(n0); }
        // Fold (no Courtney): grid 1 = Posts 1..21 (Schedule 1-21); grid 2 = Posts 22..42 (Schedule 22-42).
        const schedW = bdW.lists.find((l) => (g === "2" ? /^schedule\s*22\s*[-–]\s*42$/i : /^schedule\s*1\s*[-–]\s*21$/i).test((l.name || "").trim()));
        const offsetF = g === "1" ? 0 : 21;
        const cardAtF = (n) => schedW && bdW.cards.find((c) => !c._deleted && c.listId === schedW.id && new RegExp("^post\\s*" + n + "\\b", "i").test(c.name || ""));
        // Her call (Nov 10 2026), after Courtney: "the Fold board is not working in
        // the same way as the Sister board". On the Fold the CONTENT now follows
        // the photo exactly as it does on Sisters — caption, hashtags, approval,
        // the linked asset and the done tick travel with the tile you moved — but
        // the DATES DELIBERATELY DO NOT. Every Fold post keeps the day its own card
        // carries, so rearranging the grid can never silently re-schedule something
        // already dated or already posted. (Sisters re-dates from the slot; that is
        // the one place the two boards are meant to differ.)
        const usedF = new Set(); const srcF = new Array(rec.tiles.length).fill(-1);
        rec.tiles.forEach((t, q) => { const p = prevTilesW.findIndex((pt, i) => !usedF.has(i) && pt.cover === t.cover); if (p >= 0) { usedF.add(p); srcF[q] = p; } });
        rec.tiles.forEach((t, q) => { if (srcF[q] >= 0) return; if (q < prevTilesW.length && !usedF.has(q)) { usedF.add(q); srcF[q] = q; return; } const p = prevTilesW.findIndex((pt, i) => !usedF.has(i)); if (p >= 0) { usedF.add(p); srcF[q] = p; } });
        const snapF = prevTilesW.map((pt, p) => { const c = cardAtF(offsetF + p + 1); return c ? { desc: c.desc || "", tags: c.tags || "", approved: !!c.approved, labels: c.labels || [], attachments: c.attachments || [], links: c.links || [], done: !!c.done, coverUrl: c.coverUrl || "", pub: c.pub, assetUrl: c.assetUrl, carouselUrl: c.carouselUrl, tiktokCover: c.tiktokCover } : null; });
        let wrote = 0;
        rec.tiles.forEach((t, q) => {
          if (t.tag !== "K") return;
          const card = cardAtF(offsetF + q + 1); if (!card) return;
          const before0 = [card.cover, card.coverUrl, card.desc, card.tags, card.approved, card.done];
          const s = srcF[q] >= 0 ? snapF[srcF[q]] : null;
          if (s) {
            card.desc = s.desc; card.tags = s.tags; card.approved = s.approved; card.labels = s.labels;
            card.attachments = s.attachments; card.links = s.links; card.done = s.done; card.coverUrl = s.coverUrl;
            if (s.pub) card.pub = s.pub; else delete card.pub;
            if (s.assetUrl) card.assetUrl = s.assetUrl; else delete card.assetUrl;
            if (s.carouselUrl) card.carouselUrl = s.carouselUrl; else delete card.carouselUrl;
            if (s.tiktokCover) card.tiktokCover = s.tiktokCover; else delete card.tiktokCover;
          }
          // A Drive coverUrl OUTRANKS card.cover when the grid renders (hiResSource
          // prefers a Drive id from either field), so writing a new cover without
          // clearing it left the OLD photo on screen — Courtney, Nov 9-10 2026:
          // "I was rearranging the grid and noticed the order/covers of posts
          // weren't changing". Sisters has always cleared it here; this branch
          // never did. Name and date are left untouched on purpose.
          if (card.cover !== t.cover) { card.cover = t.cover; card.coverUrl = ""; }
          if (JSON.stringify(before0) !== JSON.stringify([card.cover, card.coverUrl, card.desc, card.tags, card.approved, card.done])) { card._touched = Date.now(); wrote++; }
        });
        // Bump the board rev/stamp like every other server-side write, or an open
        // tab never learns these cards moved and saves its stale copy back.
        if (wrote) { bdW._rev = (bdW._rev || 0) + 1; bdW._stamp = Date.now(); await kvSet("lavalle_data", blobW); }
      } else if (bdW) {
        // Sisters — ONE combined numbering: tile i of (grid 1 ⧺ grid 2) IS Post i+1
        // (grid 1 = Posts 1–21 in Schedule 1-21, grid 2 = Posts 22–42 in Schedule
        // 22-42; Courtney's posts are the C-dotted tiles, numbered inline). Her
        // rule: the grid is the sequence. So content FOLLOWS THE PHOTO — when she
        // swaps two tiles, the caption, hashtags, approval and Courtney concept
        // swap with them (matched by cover, in order, so duplicate photos stay
        // stable); a photo dragged in from the tray keeps the slot's content and
        // takes the new cover. Post number + date come from the slot: each K
        // advances a day, a C shares the day of the K before it.
        const sched1 = bdW.lists.find((l) => /^schedule\s*1\s*[-–]\s*21$/i.test((l.name || "").trim()));
        const sched2 = bdW.lists.find((l) => /^schedule\s*22\s*[-–]\s*42$/i.test((l.name || "").trim()));
        const inSched = (c) => (sched1 && c.listId === sched1.id) || (sched2 && c.listId === sched2.id);
        const cardAt = (n) => bdW.cards.find((c) => inSched(c) && new RegExp("^post\\s*" + n + "\\b", "i").test(c.name || ""));
        const NAME_RX = /^post\s*\d+(?:\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))?(?:\s+[A-Za-z]+\s+\d+)?(?:\s*[—–-]\s*(.+))?$/i; // weekday + date sit between number and concept (weekday added Aug 27 — her MWF-legibility ask)
        const offsetW = g === "1" ? 0 : 21;
        // Dates (rule Aug 25 2026): cycle starts Wed Aug 26; each K advances a
        // day, a C shares the day of the K before it — so with C tiles on the
        // MWF slots, Courtney lands Mon/Wed/Fri. Grid 2 starts after grid 1's days.
        const START_W = Date.UTC(2026, 7, 26);
        // Cadence rule (hers, Aug 27 — replaces the MWF-second-post model):
        // ONE post per day maximum. C (Courtney) posts snap forward to the next
        // Mon/Wed/Fri; K posts take the next day; days between stay empty. One
        // sanctioned exception: Fri Aug 28 2026 carries TWO posts (the C that
        // lands there + the following K) to catch the cycle up. Grid order is
        // untouched — this is dating only. Grid 2's walk continues from grid
        // 1's last assigned day.
        const walkDaysW = (tags, existing) => {
          // Posts 1-5 are ANCHORED to what actually happened / her call Aug 28:
          // P1+P2 posted Wed Aug 26 (the original double), P3 Thu Aug 27,
          // P4+P5 post Fri Aug 28 (the approved catch-up double). From P6 on:
          // one post per day max, C posts snap to the next Mon/Wed/Fri.
          // Sep 2: a post whose card already carries a date that has passed is
          // HISTORY — it keeps that date no matter how the tags move (a C-dot
          // re-tag must never rename what actually went out); the walk resumes
          // from it.
          const ANCHORS = [Date.UTC(2026, 7, 26), Date.UTC(2026, 7, 26), Date.UTC(2026, 7, 27), Date.UTC(2026, 7, 28), Date.UTC(2026, 7, 28)];
          const nowW = new Date(); const TODAY_W = Date.UTC(nowW.getUTCFullYear(), nowW.getUTCMonth(), nowW.getUTCDate());
          const nextMWF = (t0) => { let t = t0 + 86400000; while (![1, 3, 5].includes(new Date(t).getUTCDay())) t += 86400000; return t; };
          const days = []; let prev = null;
          for (let i = 0; i < tags.length; i++) {
            let t;
            const ex = existing && existing[i];
            // Sep 27 2026 (new-cycle rollover): a card that already carries ANY
            // date keeps it — cycles are dated at creation now (Oct 5+ cycle),
            // and the Aug-26-anchored walk must never re-date them.
            if (ex != null) t = ex;
            else if (i < ANCHORS.length) t = ANCHORS[i];
            else if (tags[i] === "C") t = nextMWF(prev);
            else t = prev + 86400000;
            days.push(t); prev = t;
          }
          return days;
        };
        let tagsW = rec.tiles.map((t0) => (t0.tag === "C" ? "C" : "K"));
        let idx0W = 0;
        if (g === "2") { const r1W = (await kvGet("sisters_grid_tiles_1" + SBOARD.kvSuffix)) || { tiles: [] }; const t1W = (r1W.tiles || []).map((t0) => (t0.tag === "C" ? "C" : "K")); idx0W = t1W.length; tagsW = [...t1W, ...tagsW]; }
        // pull each post's currently-carried date off its card name so passed
        // dates stay anchored (see walkDaysW)
        const MONTHS_W = { january: 0, february: 1, march: 2, april: 3, may: 4, june: 5, july: 6, august: 7, september: 8, october: 9, november: 10, december: 11 };
        const existingW = tagsW.map((_, i) => {
          const cEx = cardAt(i + 1); if (!cEx) return null;
          const mEx = /^post\s*\d+\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+([A-Za-z]+)\s+(\d+)/i.exec(cEx.name || "");
          if (!mEx) return null;
          const mo = MONTHS_W[mEx[1].toLowerCase()]; if (mo == null) return null;
          return Date.UTC(mo >= 6 ? 2026 : 2027, mo, Number(mEx[2]));
        });
        const daysAllW = walkDaysW(tagsW, existingW);
        // permutation within this grid: new slot q ← previous slot p (by cover, greedy, dup-safe)
        const usedP = new Set(); const srcOf = new Array(rec.tiles.length).fill(-1);
        rec.tiles.forEach((t, q) => { const p = prevTilesW.findIndex((pt, i) => !usedP.has(i) && pt.cover === t.cover); if (p >= 0) { usedP.add(p); srcOf[q] = p; } });
        rec.tiles.forEach((t, q) => { if (srcOf[q] >= 0) return; if (q < prevTilesW.length && !usedP.has(q)) { usedP.add(q); srcOf[q] = q; return; } const p = prevTilesW.findIndex((pt, i) => !usedP.has(i)); if (p >= 0) { usedP.add(p); srcOf[q] = p; } });
        const snap = prevTilesW.map((pt, p) => { const c = cardAt(offsetW + p + 1); return c ? { desc: c.desc || "", tags: c.tags || "", approved: !!c.approved, labels: c.labels || [], attachments: c.attachments || [], links: c.links || [], done: !!c.done, coverUrl: c.coverUrl || "", pub: c.pub, tiktokCover: c.tiktokCover, concept: ((NAME_RX.exec(c.name || "") || [])[1] || "").trim() } : null; });
        let wrote = 0;
        rec.tiles.forEach((t, q) => {
          const n = offsetW + q + 1; const card = cardAt(n); if (!card) return;
          const s = srcOf[q] >= 0 ? snap[srcOf[q]] : null;
          if (s) { card.desc = s.desc; card.tags = s.tags; card.approved = s.approved; card.labels = s.labels; card.attachments = s.attachments; card.links = s.links; card.done = s.done; card.coverUrl = s.coverUrl; if (s.pub) card.pub = s.pub; else delete card.pub; if (s.tiktokCover) card.tiktokCover = s.tiktokCover; else delete card.tiktokCover; }
          if (card.cover !== t.cover) { card.cover = t.cover; card.coverUrl = ""; }
          const dW = new Date(daysAllW[idx0W + q]);
          const base = "Post " + n + " " + dW.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }) + " " + dW.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
          const hasCTag = (card.labels || []).some((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() === "courtney");
          if (t.tag === "C") {
            const concept = (s && s.concept) || (((NAME_RX.exec(card.name || "") || [])[1] || "").trim()) || "Courtney post";
            card.name = base + " — " + concept;
            // Seed the placeholder ONLY on an empty caption — the old
            // /courtney/i test nuked any real caption she wrote that didn't
            // contain her own name (Post 2's walk-through caption, Aug 31).
            if (!(card.desc || "").trim()) { card.desc = "Courtney's post — caption and hashtags to come from Courtney."; card.tags = card.tags || ""; }
            if (!hasCTag) card.labels = [{ n: "Courtney", c: "#FFFFFF" }, ...(card.labels || [])]; // her tag: white box, black square, "Courtney"
          } else {
            card.name = base;
            if (/^courtney's post — caption and hashtags to come/i.test(card.desc || "")) { card.desc = ""; card.tags = ""; }
            if (hasCTag) card.labels = (card.labels || []).filter((lb) => ((typeof lb === "string" ? lb : lb && lb.n) || "").toLowerCase() !== "courtney");
          }
          card._touched = Date.now(); // per-card newest-edit-wins: writeback results survive stale-tab saves
          wrote++;
        });
        // Courtney's own list ("Courtney Posts 1-12") keeps her 12 topic cards —
        // they are NOT part of the 42 and never get merged away. Here we only
        // keep them in step: same photo + a note of which slot each topic
        // occupies now (matched by topic name, since slots move with the grid).
        const crtW2 = bdW.lists.find((l) => /courtney\s*posts/i.test(l.name || ""));
        if (crtW2) {
          rec.tiles.forEach((t, q) => {
            if (t.tag !== "C") return; const n = offsetW + q + 1; const card = cardAt(n); if (!card) return;
            const concept = ((NAME_RX.exec(card.name || "") || [])[1] || "").trim(); if (!concept) return;
            const cc = bdW.cards.find((c) => c.listId === crtW2.id && (c.name || "").toLowerCase().includes(concept.toLowerCase()));
            if (cc) { if (cc.cover !== card.cover) { cc.cover = card.cover; cc._touched = Date.now(); wrote++; } const d2 = "From Trello: COURTNEY CONTENT IDEAS · scheduled as Post " + n + ". Caption + hashtags: Courtney."; if (cc.desc !== d2) { cc.desc = d2; cc._touched = Date.now(); wrote++; } }
          });
        }
        // Same rev/stamp bump as every other server-side card write, so an open
        // tab learns these cards moved instead of saving its stale copy back.
        if (wrote) { bdW._rev = (bdW._rev || 0) + 1; bdW._stamp = Date.now(); await kvSet("lavalle_data", blobW); }
      }
    } catch (eW) {}
    // render montage: slot 1 bottom-right, chronological
    const Jimp = (await import("jimp")).default;
    const nT = rec.tiles.length, rowsT = Math.ceil(nT / 3);
    const cvT = await new Jimp(1080, rowsT * 480, 0xf2efe9ff);
    for (let i = 0; i < nT; i++) {
      try {
        const u = /^https?:/.test(rec.tiles[i].cover) ? rec.tiles[i].cover : APP_ORIGIN + rec.tiles[i].cover;
        const rr = await fetch(u);
        if (!rr.ok) continue;
        const t2 = (await Jimp.read(Buffer.from(await rr.arrayBuffer()))).cover(360, 480);
        if (rec.tiles[i].tag === "C" || courtMT.has((g === "2" ? 21 : 0) + i + 1)) {
          const cx = 360 - 26, cy = 26, r = 9;
          t2.scan(cx - r - 4, cy - r - 4, (r + 4) * 2, (r + 4) * 2, function (x2, y2, idx2) { const dd = (x2 - cx) * (x2 - cx) + (y2 - cy) * (y2 - cy); if (dd <= r * r) { this.bitmap.data[idx2] = 255; this.bitmap.data[idx2 + 1] = 255; this.bitmap.data[idx2 + 2] = 255; } else if (dd <= (r + 2) * (r + 2)) { this.bitmap.data[idx2] = 120; this.bitmap.data[idx2 + 1] = 114; this.bitmap.data[idx2 + 2] = 104; } });
        }
        cvT.composite(t2, (2 - (i % 3)) * 360, (rowsT - 1 - Math.floor(i / 3)) * 480);
      } catch (eT2) {}
    }
    cvT.quality(88);
    const bufT = await cvT.getBufferAsync(Jimp.MIME_JPEG);
    const midT = "sg" + createHash("sha256").update(bufT).digest("hex").slice(0, 14);
    await mediaStore(midT, "image/jpeg", bufT);
    rec.mid = midT;
    rec.at = Date.now(); // when this arrangement was saved — the cover-sync tiebreak
    await kvSet("sisters_grid_tiles_" + g + SBOARD.kvSuffix, rec);
    // History ring: who saved, when, and the arrangement this save REPLACED —
    // the live key always holds the current one. Reader: GET ?op=sisters_grid_tiles&grid=g&hist=1
    try {
      const hk = "sisters_grid_hist_" + g + SBOARD.kvSuffix;
      const ringH = (await kvGet(hk)) || [];
      ringH.unshift({ at: new Date().toISOString(), who: (authT2 && (authT2.email || authT2.name)) || "house", prev: prevTilesW });
      await kvSet(hk, ringH.slice(0, 30));
    } catch (eHist) {}
    // replace the Drive archive file for this grid (sisters-only; Fold archives live in Social Media/<Month>/grid)
    try {
      const gtT = SBOARD.hasCourtney ? await googleToken() : null;
      if (gtT) {
        const qT = encodeURIComponent("name='Lavalle Sisters — Grid Archive' and mimeType='application/vnd.google-apps.folder' and trashed=false");
        const fT = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + qT + "&fields=files(id)", { headers: { Authorization: "Bearer " + gtT } })).json();
        const arcT = fT.files && fT.files[0] && fT.files[0].id;
        if (arcT) {
          // trash-then-POST used to be the shape here, which is how a second
          // "1 — Current grid.jpg" appeared: two saves racing, or a trash that
          // failed, and the folder kept both. One in-place write, her name kept.
          await drivePutByName(gtT, bufT, g === "1" ? "1 — Current grid.jpg" : "2 — Next grid.jpg", arcT, "image/jpeg", g + " —");
        }
      }
    } catch (eDR) {}
    // Her rule (Aug 25): the Grid card under "Grid and Contributions" updates
    // the moment the grid changes — kick its re-render now (one window; the
    // pinger finishes the remaining windows within its next ticks).
    try {
      if (process.env.PUBLISH_KEY) {
        // loop until the render set converges (current window lands on call 1;
        // the rest follow while time allows — pinger covers any remainder)
        const t0GC = Date.now();
        for (let iGC = 0; iGC < 4 && Date.now() - t0GC < 32000; iGC++) {
          const acGC = new AbortController(); const tmGC = setTimeout(() => acGC.abort(), 25000);
          const rGC = await fetch(APP_ORIGIN + "/api/data?op=sisters_grid_card" + (req.query.board ? "&board=" + encodeURIComponent(req.query.board) : ""), { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY }, signal: acGC.signal }).catch(() => null);
          clearTimeout(tmGC);
          let dGC = null; try { dGC = rGC && await rGC.json(); } catch (eJ2) {}
          if (!dGC || !dGC.partial) break;
        }
        // and refresh Drive cover files + card links for the changed photos
        if (Date.now() - t0GC < 30000) {
          const acC3 = new AbortController(); const tmC3 = setTimeout(() => acC3.abort(), 20000);
          await fetch(APP_ORIGIN + "/api/data?op=sisters_cover_sizes" + (req.query.board ? "&board=" + encodeURIComponent(req.query.board) : ""), { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY }, signal: acC3.signal }).catch(() => {});
          clearTimeout(tmC3);
        }
      }
    } catch (eGC) {}
    res.json({ ok: true, grid: g, view: "/cover/" + midT + ".jpg", tiles: rec.tiles.length });
    return;
  }
  // Pre-grid pointer + Drive archive listing for the sisters dropdown.
  if (op === "sisters_grid_list" && req.method === "GET") {
    const authGL2 = await getAuthEarly(req);
    if (!authGL2) { res.status(401).json({ error: "Locked." }); return; }
    const pg = await kvGet("sisters_pregrid");
    const out2 = [];
    try {
      const gtL = await googleToken();
      if (gtL) {
        const qL = encodeURIComponent("name='Lavalle Sisters — Grid Archive' and mimeType='application/vnd.google-apps.folder' and trashed=false");
        const fL = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + qL + "&fields=files(id)", { headers: { Authorization: "Bearer " + gtL } })).json();
        const arcL = fL.files && fL.files[0] && fL.files[0].id;
        if (arcL) {
          const kids = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + arcL + "' in parents and trashed=false") + "&fields=files(id,name,createdTime)&pageSize=50", { headers: { Authorization: "Bearer " + gtL } })).json();
          for (const f of kids.files || []) if (/\.jpe?g$/i.test(f.name || "")) out2.push({ name: f.name.replace(/\.jpe?g$/i, ""), fileId: f.id, created: f.createdTime });
          out2.sort((a, b) => (b.created || "").localeCompare(a.created || ""));
        }
      }
    } catch (eL2) {}
    // HER RULE (Nov 28 2026): this dropdown is the grids she is WORKING on, not
    // the archive — it had filled up with fourteen finished cycle snapshots. Only
    // the two named grids are listed, de-duplicated (two files are called
    // "1 — Current grid"), and each reads as the month it posts in, "November" /
    // "December", instead of "1 — Current grid" / "2 — Next grid". The snapshots
    // stay in Drive untouched; they are the backups.
    out2.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
    const namedGL = {};
    for (const f of out2) {
      const mG = /^([12])\s*[—–-]/.exec((f.name || "").trim());
      if (!mG) continue;
      const g = mG[1];
      if (!namedGL[g] || (f.created || "") > (namedGL[g].created || "")) namedGL[g] = { ...f, grid: g };
    }
    // Which month does each grid post in? The Schedule column says so; failing
    // that, the month named in the posts themselves. Grid 2 is the next cycle,
    // whose "Schedule 1-21 · December" posts ride slots 22-42 internally.
    const MO_GL = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const monthGL = {};
    try {
      const rawGL = await kvGet("lavalle_data");
      const blobGL = Array.isArray(rawGL) ? rawGL[0] : rawGL;
      const bdGL = blobGL && blobGL.boards && blobGL.boards["lavalle-sisters"];
      for (const l of (bdGL && bdGL.lists) || []) {
        const nmL = (l.name || "").trim();
        if (!/^schedule\b/i.test(nmL)) continue;
        const cs = ((bdGL && bdGL.cards) || []).filter((cd) => !cd._deleted && cd.listId === l.id && /^post\s*\d+/i.test(cd.name || ""));
        if (!cs.length) continue;
        const shifted = /^schedule\s*1\s*[-–]\s*21\b\s*\S/i.test(nmL); // "Schedule 1-21 · December" = the next cycle
        const firstN = Number((/^post\s*(\d+)/i.exec(cs[0].name || "") || [])[1] || 1);
        const g = shifted || firstN > 21 ? "2" : "1";
        let mo = String(l.month || "").trim();
        if (mo) mo = mo.charAt(0).toUpperCase() + mo.slice(1).toLowerCase();
        if (!MO_GL.includes(mo)) {
          const tally = {};
          for (const cd of cs) {
            const mD = /^post\s*\d+\s+(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s+([A-Za-z]+)/i.exec(cd.name || "");
            if (!mD) continue;
            const k = mD[1].charAt(0).toUpperCase() + mD[1].slice(1).toLowerCase();
            if (MO_GL.includes(k)) tally[k] = (tally[k] || 0) + 1;
          }
          mo = Object.keys(tally).sort((x, y) => tally[y] - tally[x])[0] || "";
        }
        if (mo && !monthGL[g]) monthGL[g] = mo;
      }
    } catch (eML) {}
    const archiveGL = ["1", "2"].filter((g) => namedGL[g]).map((g) => ({ ...namedGL[g], label: monthGL[g] || (g === "1" ? "Current grid" : "Next grid") }));
    res.json({ pregrid: null, archive: archiveGL.length ? archiveGL : out2 });
    return;
  }
  // ── Lavalle Sisters cycle automation ─────────────────────────────────────
  // Her planning rule: 21-post cycles (1/day = 3 weeks), never more on the
  // grid at once. When Post 10 is checked off, the next cycle spawns: snapshot
  // montage of the finishing cycle → Drive, a COMBINED montage weaving
  // Courtney's Mon/Wed/Fri auto-posts (3/wk × 4wk = her 12/month contract)
  // between the dailies — that composite is Courtney's instruction sheet —
  // then the completed cards are DELETED (Drive holds the backup) and a fresh
  // Post 1-21 set is written with continuing dates. Staged via KV so each
  // 15-min pinger tick resumes safely if an invocation times out.
  if (op === "sisters_cycle_check" && req.method === "POST") {
    const okKeyS = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const authS = okKeyS ? null : await getAuthEarly(req);
    if (!okKeyS && !ownerRole(authS)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const gtS = await googleToken();
    if (!gtS) { res.status(400).json({ error: "google_not_connected" }); return; }
    const rawS = await kvGet("lavalle_data");
    const blobS = Array.isArray(rawS) ? rawS[0] : rawS;
    const bdS = blobS && blobS.boards && blobS.boards["lavalle-sisters"];
    if (!bdS) { res.json({ ok: false, error: "no lavalle-sisters board" }); return; }
    const schedS = bdS.lists.find((l) => /^schedule\s*1\s*[-–]\s*21$/i.test((l.name || "").trim()));
    if (!schedS) { res.json({ ok: false, error: "no Schedule 1-21 list" }); return; }
    // Her rule Oct 15 2026: do NOT auto-create the Courtney Posts column — she
    // deleted it on purpose. If it's absent, the weave below just has no C covers.
    const courtS = bdS.lists.find((l) => /courtney\s*posts/i.test(l.name || "")) || null;
    // Her rule Oct 15 2026 ("I cant have this happen again"): BEFORE any cycle's
    // cards leave the board, every caption, tag, link and cover reference is
    // written to a backup doc in the cycle's month folder under Lavalle Sisters.
    const backupCycleS = async (cardsB, labelB) => {
      try {
        const MOB = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
        let lastB = 0;
        for (const c of cardsB) {
          const m = /(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})/i.exec(c.name || "");
          if (m) lastB = Math.max(lastB, Date.UTC(new Date().getUTCFullYear(), MOB.indexOf(m[1].toLowerCase()), Number(m[2])));
        }
        const d0 = lastB ? new Date(lastB) : new Date();
        const monthB = d0.toLocaleDateString("en-US", { month: "long", timeZone: "UTC" });
        const SIS_ROOT_B = "1L6Y0HBNlFmFGt5tWDtsJUL-7jGeGQ8JU"; // Drive: Lavalle Sisters
        const qB = encodeURIComponent("name='" + monthB + "' and '" + SIS_ROOT_B + "' in parents and mimeType='application/vnd.google-apps.folder' and trashed=false");
        const fB = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + qB + "&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtS } })).json();
        let folderB = fB.files && fB.files[0] && fB.files[0].id;
        if (!folderB) folderB = (await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id", { method: "POST", headers: { Authorization: "Bearer " + gtS, "Content-Type": "application/json" }, body: JSON.stringify({ name: monthB, mimeType: "application/vnd.google-apps.folder", parents: [SIS_ROOT_B] }) })).json()).id;
        const linkLine = (l) => "  link: " + (l.n || "Link") + " -> " + (l.u || "");
        const txtB = cardsB.map((c) => [
          "== " + (c.name || "") + " ==",
          "done: " + (c.done ? "yes" : "no"),
          c.tags ? "tags: " + c.tags : "tags:",
          (c.labels || []).length ? "labels: " + c.labels.map((x) => (typeof x === "string" ? x : x && x.n)).join(", ") : "labels:",
          "cover: " + (c.cover || ""), "coverUrl: " + (c.coverUrl || ""),
          ...(c.links || []).map(linkLine),
          "caption:", c.desc || "", "",
        ].join("\n")).join("\n");
        const bufB = Buffer.from("Backup written " + new Date().toISOString() + " — " + labelB + "\n\n" + txtB, "utf8");
        const nmB = labelB + " — captions & tags backup " + new Date().toISOString().slice(0, 10) + ".txt";
        return (await drivePutByName(gtS, bufB, nmB, folderB, "text/plain; charset=UTF-8")).id || null;
      } catch (eB) { return null; }
    };
    // Her rule Oct 12 2026: a finished schedule column cleans up after itself.
    // Any OTHER "Schedule N-M" list whose post cards are ALL done gets a montage
    // snapshot in the Grid Archive, then its cards tombstone and the list goes.
    for (const lDone of bdS.lists.filter((l) => /^schedule\s*\d+\s*[-–]\s*\d+$/i.test((l.name || "").trim()) && l.id !== schedS.id)) {
      const csD = bdS.cards.filter((c) => !c._deleted && c.listId === lDone.id && /^post\s*\d+/i.test(c.name || ""));
      if (csD.length < 3 || !csD.every((c) => c.done)) continue;
      await backupCycleS(csD, "Cycle " + (lDone.name || "").trim());
      try {
        const JimpD = (await import("jimp")).default;
        const qD = encodeURIComponent("name='Lavalle Sisters — Grid Archive' and mimeType='application/vnd.google-apps.folder' and trashed=false");
        const fD = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + qD + "&fields=files(id)", { headers: { Authorization: "Bearer " + gtS } })).json();
        let arcD = fD.files && fD.files[0] && fD.files[0].id;
        if (!arcD) arcD = (await (await fetch("https://www.googleapis.com/drive/v3/files", { method: "POST", headers: { Authorization: "Bearer " + gtS, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Lavalle Sisters — Grid Archive", mimeType: "application/vnd.google-apps.folder" }) })).json()).id;
        const numD = (c) => Number((/^post\s*(\d+)/i.exec(c.name) || [])[1] || 0);
        const base = Math.min(...csD.map(numD));
        const cvD = await new (JimpD)(1080, 3360, 0xffffffff);
        for (const c of csD) {
          const slot = numD(c) - base; if (slot < 0 || slot > 20 || !c.cover) continue;
          try {
            const full = /^https?:/.test(c.cover) ? c.cover : APP_ORIGIN + c.cover;
            const rI = await fetch(full); if (!rI.ok) continue;
            const im = await JimpD.read(Buffer.from(await rI.arrayBuffer()));
            cvD.composite(im.cover(360, 480), (2 - (slot % 3)) * 360, (6 - Math.floor(slot / 3)) * 480);
          } catch (eI) {}
        }
        cvD.quality(88);
        const bufD = await cvD.getBufferAsync(JimpD.MIME_JPEG);
        const nmD = "Cycle " + (lDone.name || "").replace(/^schedule\s*/i, "") + " ending " + new Date().toISOString().slice(0, 10) + " — grid.jpg";
        await drivePutByName(gtS, bufD, nmD, arcD, "image/jpeg");
        const nowD = new Date().toISOString();
        const idsD = new Set(csD.map((c) => c.id));
        bdS.cards = bdS.cards.map((c) => (idsD.has(c.id) ? { ...c, _deleted: true, _removedAt: nowD } : c));
        bdS.lists = bdS.lists.filter((l) => l.id !== lDone.id);
        await kvSet("lavalle_data", blobS);
        res.json({ ok: true, archivedColumn: lDone.name, cards: csD.length, montage: nmD });
        return;
      } catch (eD) { /* next sweep retries */ }
    }
    const cardsS = bdS.cards.filter((c) => c.listId === schedS.id && /^post\s*\d+/i.test(c.name || ""));
    const numS = (c) => Number((/^post\s*(\d+)/i.exec(c.name) || [])[1] || 0);
    const p1 = cardsS.find((c) => numS(c) === 1);
    const sigS = p1 ? p1.name : "none";
    let st = (await kvGet("sisters_cycle_state")) || { lastSig: null, stage: null };
    // Her rule (Oct 15 2026, after the Post-10 trigger deleted a half-posted
    // cycle): a cycle only rotates when EVERY post in the column is checked off.
    const livePosts = cardsS.filter((c) => !c._deleted);
    if (livePosts.length < 21 || !livePosts.every((c) => c.done === true)) { res.json({ ok: true, fired: false, reason: "cycle not fully completed (" + livePosts.filter((c) => c.done).length + "/" + livePosts.length + " done)" }); return; }
    if (st.lastSig === sigS && !st.stage) { res.json({ ok: true, fired: false, reason: "cycle already rotated" }); return; }
    if (st.lastSig !== sigS) st = { lastSig: sigS, stage: "montage" };
    const MOS = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    const tileS = async (Jimp, url) => {
      try {
        const full = /^https?:/.test(url) ? url : APP_ORIGIN + url;
        const r = await fetch(full);
        if (!r.ok) return null;
        const im = await Jimp.read(Buffer.from(await r.arrayBuffer()));
        return im.cover(360, 480);
      } catch (eT) { return null; }
    };
    // the rotation re-ran on Sep 7 and Oct 12 and both runs kept their file,
    // because the name is built from the cycle's end date and so always collides
    const upS = async (buf, name, fid) => await drivePutByName(gtS, buf, name, fid, "image/jpeg");
    if (st.stage === "montage") {
      const Jimp = (await import("jimp")).default;
      // Drive archive folder: My Drive root / "Lavalle Sisters — Grid Archive"
      const q9 = encodeURIComponent("name='Lavalle Sisters — Grid Archive' and mimeType='application/vnd.google-apps.folder' and trashed=false");
      const f9 = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + q9 + "&fields=files(id)", { headers: { Authorization: "Bearer " + gtS } })).json();
      let arcId = f9.files && f9.files[0] && f9.files[0].id;
      if (!arcId) arcId = (await (await fetch("https://www.googleapis.com/drive/v3/files", { method: "POST", headers: { Authorization: "Bearer " + gtS, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Lavalle Sisters — Grid Archive", mimeType: "application/vnd.google-apps.folder" }) })).json()).id;
      // 1) finishing cycle snapshot (21 tiles, slot 1 bottom-right)
      const cv1 = await new Jimp(1080, 3360, 0xffffffff);
      for (const c of cardsS) {
        const n = numS(c);
        if (n < 1 || n > 21 || !c.cover) continue;
        const t = await tileS(Jimp, c.cover);
        if (t) cv1.composite(t, (2 - ((n - 1) % 3)) * 360, (6 - Math.floor((n - 1) / 3)) * 480);
      }
      cv1.quality(88);
      const dateTag = new Date().toISOString().slice(0, 10);
      await upS(await cv1.getBufferAsync(Jimp.MIME_JPEG), "Cycle ending " + dateTag + " — grid.jpg", arcId);
      // 2) combined weave: K daily + Courtney on Mon/Wed/Fri, chronological
      const courtCards = bdS.cards.filter((c) => courtS && c.listId === courtS.id && /\d+/.test(c.name || "") && c.cover)
        .sort((a, b) => Number((/(\d+)/.exec(a.name) || [])[1]) - Number((/(\d+)/.exec(b.name) || [])[1]));
      // cycle start = tomorrow (rotation moment); K post n on day n-1
      const start = new Date(Date.now() + 86400000);
      const cStartR = await kvGet("sisters_courtney_start");
      const cStartRT = cStartR ? Date.parse(cStartR + "T00:00:00Z") : 0;
      const seq = [];
      let ci = 0;
      const sorted = cardsS.filter((c) => numS(c) >= 1 && numS(c) <= 21).sort((a, b) => numS(a) - numS(b));
      for (let d = 0; d < 21; d++) {
        const day = new Date(start.getTime() + d * 86400000);
        const k = sorted[d];
        if (k) seq.push({ cover: k.cover, tag: "K" });
        if ([1, 3, 5].includes(day.getUTCDay()) && day.getTime() >= cStartRT && ci < courtCards.length) { seq.push({ cover: courtCards[ci].cover, tag: "C" }); ci++; }
      }
      const rows = Math.ceil(seq.length / 3);
      const cv2 = await new Jimp(1080, rows * 480, 0xffffffff);
      for (let i = 0; i < seq.length; i++) {
        if (!seq[i].cover) continue;
        const t = await tileS(Jimp, seq[i].cover);
        // chronological = slot 1 bottom-right, filling right-to-left upward
        const slot = i, row = rows - 1 - Math.floor(slot / 3), col = 2 - (slot % 3);
        if (t) {
          if (seq[i].tag === "C") { const cx = t.getWidth() - 26, cy = 26, r = 9; t.scan(cx - r - 4, cy - r - 4, (r + 4) * 2, (r + 4) * 2, function (x2, y2, idx2) { const dd = (x2 - cx) * (x2 - cx) + (y2 - cy) * (y2 - cy); if (dd <= r * r) { this.bitmap.data[idx2] = 255; this.bitmap.data[idx2 + 1] = 255; this.bitmap.data[idx2 + 2] = 255; } else if (dd <= (r + 2) * (r + 2)) { this.bitmap.data[idx2] = 120; this.bitmap.data[idx2 + 1] = 114; this.bitmap.data[idx2 + 2] = 104; } }); }
          cv2.composite(t, col * 360, row * 480);
        }
      }
      cv2.quality(88);
      await upS(await cv2.getBufferAsync(Jimp.MIME_JPEG), "Cycle from " + start.toISOString().slice(0, 10) + " — combined with Courtney (taupe strip = Courtney).jpg", arcId);
      st.stage = "rotate";
      await kvSet("sisters_cycle_state", st);
      res.json({ ok: true, fired: true, stage: "montage done", courtneyWoven: ci });
      return;
    }
    if (st.stage === "rotate") {
      // tombstone the finished cycle cards (Oct 15 2026: no more hard deletes —
      // tombstones keep covers/captions recoverable), spawn next 21
      const ids = new Set(cardsS.map((c) => c.id));
      // next cycle starts the day AFTER the finishing cycle's last dated post,
      // never mid-cycle (a shortened bridge cycle must still hand off cleanly)
      const MOP2 = ["january","february","march","april","may","june","july","august","september","october","november","december"];
      let lastT = 0;
      for (const c of cardsS) {
        const mD2 = /(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})/i.exec(c.name || "");
        if (mD2) lastT = Math.max(lastT, Date.UTC(new Date().getUTCFullYear(), MOP2.indexOf(mD2[1].toLowerCase()), Number(mD2[2])));
      }
      await backupCycleS(cardsS, "Cycle Schedule 1-21");
      const nowRot = new Date().toISOString();
      bdS.cards = bdS.cards.map((c) => (ids.has(c.id) ? { ...c, _deleted: true, _removedAt: nowRot } : c));
      const start = new Date(Math.max(Date.now() + 86400000, lastT + 86400000));
      // Oct 21 2026 (month tabs): the next cycle is built and approved ahead of
      // time on its own month-tagged "(proposal)" list. When one exists, promote
      // it instead of spawning blanks: its cards get their dates, the list takes
      // the exact live name (every sisters automation matches "Schedule 1-21"),
      // the finished month's emptied schedule list retires, and the proposal's
      // grid-2 tile store becomes the live grid-1.
      const propS = bdS.lists.find((l) => /^schedule\s*1\s*[-–]\s*21\b\s*\S/i.test((l.name || "").trim()));
      if (propS) {
        for (const c of bdS.cards) {
          if (c._deleted || c.listId !== propS.id) continue;
          const mN = /^post\s*(\d+)\b/i.exec(c.name || "");
          if (!mN) continue;
          const dayP = new Date(start.getTime() + (Number(mN[1]) - 1) * 86400000);
          c.name = "Post " + mN[1] + " " + dayP.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }) + " " + MOS[dayP.getUTCMonth()] + " " + dayP.getUTCDate();
        }
        propS.name = "Schedule 1-21";
        bdS.lists = bdS.lists.filter((l) => l.id !== schedS.id);
        try {
          const g2P = await kvGet("sisters_grid_tiles_2");
          if (g2P && (g2P.tiles || []).length) { await kvSet("sisters_grid_tiles_1", g2P); await kvSet("sisters_grid_tiles_2", { tiles: [] }); }
          const h2P = await kvGet("sisters_grid_hist_2");
          if (h2P) { await kvSet("sisters_grid_hist_1", h2P); await kvSet("sisters_grid_hist_2", []); }
        } catch (eGP) {}
        await kvSet("lavalle_data", blobS);
        try {
          const thN = await kvGet("sisters_strategy_theme_next");
          if (thN && thN.title) { await kvSet("sisters_strategy_theme", { ...thN, at: Date.now() }); await kvSet("sisters_strategy_theme_next", null); }
          // the month just promoted: its deck now rebuilds through the LIVE path,
          // so drop the next-cycle build signature (Oct 24 2026)
          await kvSet("sisters_strategy_pdf_state_next", null);
        } catch (eThN) {}
        st.stage = null;
        await kvSet("sisters_cycle_state", st);
        res.json({ ok: true, fired: true, stage: "rotated", promoted: propS.id, month: propS.month || null });
        return;
      }
      for (let n = 1; n <= 21; n++) {
        const day = new Date(start.getTime() + (n - 1) * 86400000);
        bdS.cards.push({ id: "c" + Math.random().toString(36).slice(2, 10), listId: schedS.id, name: "Post " + n + " " + day.toLocaleDateString("en-US", { weekday: "long", timeZone: "UTC" }) + " " + MOS[day.getUTCMonth()] + " " + day.getUTCDate(), desc: "", labels: [], members: [], attachments: [], links: [], cover: null, done: false });
      }
      await kvSet("lavalle_data", blobS);
      st.stage = null;
      await kvSet("sisters_cycle_state", st);
      res.json({ ok: true, fired: true, stage: "rotated", newCards: 21 });
      return;
    }
    res.json({ ok: true, fired: false, reason: "no stage" });
    return;
  }
  if (op === "fold_grid_gen" && req.method === "POST") {
    const okKeyG = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const auth0g = okKeyG ? null : await getAuthEarly(req);
    if (!okKeyG && !ownerRole(auth0g)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const SMg = "1lHEphb2pERjSK3sLktXxRgoC_GAvLMcC"; // The Fold > Social Media
    const GRIDg = "1DEwOoGasztWJwk-OFUUBPxSmvg9QqSLG"; // Social Media > Grid
    const ASHEg = "1dK8yulLJGrhLeFT_dytYrQtgf2iRQ2fn"; // Content by Ashe Design Haus
    const LOFTg = "1776hhnJOfMAi84w3plQhl8NKroV24DlW"; // Content by the Loft
    const MONg = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    const gt = await googleToken();
    if (!gt) { res.status(400).json({ error: "google_not_connected" }); return; }
    const gfetchG = async (u) => (await fetch(u, { headers: { Authorization: "Bearer " + gt } })).json();
    const listG = async (fid) => (await gfetchG("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent("'" + fid + "' in parents and trashed=false") + "&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true")).files || [];
    const mkdirG = async (name, parent) => {
      const kids = await listG(parent);
      const hit = kids.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === name.toLowerCase());
      if (hit) return hit.id;
      const d = await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id", {
        method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": "application/json" },
        body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parent] }),
      })).json();
      return d.id;
    };
    const b = req.body || {};
    const now = new Date();
    // default target = next calendar month
    let mi = b.month ? Number(b.month) - 1 : (now.getMonth() + 1) % 12;
    let yr = b.year ? Number(b.year) : now.getFullYear() + (b.month ? 0 : (now.getMonth() === 11 ? 1 : 0));
    const planKey = "gridgen_" + yr + "_" + (mi + 1);
    if (b.reset) { await kvSet(planKey, null); if (b.clearUsed) await kvSet("grid_used", {}); res.json({ ok: true, stage: "reset", plan: planKey, clearedUsed: !!b.clearUsed }); return; }
    let plan = await kvGet(planKey);

    // ── Stage 1: gather candidates ───────────────────────────────────────────
    if (!plan || !plan.stage) {
      const used = (await kvGet("grid_used")) || {}; // srcId -> "YYYY-M" it was used
      const cutoff = new Date(yr, mi - 2, 1); // used within the last 2 months = excluded
      const isFresh = (id) => {
        const u = used[id]; if (!u) return true;
        const [uy, um] = u.split("-").map(Number);
        return new Date(uy, um - 1, 1) < cutoff;
      };
      const candidates = []; // {id, name, src}
      // JPEG/PNG/WebP only — HEIC (UGC phone shots) can't be decoded by the
      // vision API or Jimp, and one bad image block fails the whole request.
      const pushImgs = (files, src) => { for (const f of files) if (/^image\/(jpeg|png|webp)/.test(f.mimeType || "") && isFresh(f.id)) candidates.push({ id: f.id, name: f.name, src }); };
      // Ashe: "<Month> <Year>" or bare "<Month>" subfolder of the Ashe folder
      const asheKids = await listG(ASHEg);
      for (const f of asheKids) {
        if (f.mimeType !== "application/vnd.google-apps.folder") continue;
        const nm = (f.name || "").trim().toLowerCase();
        if (nm === MONg[mi].toLowerCase() || nm === (MONg[mi] + " " + yr).toLowerCase()) pushImgs(await listG(f.id), "ashe");
      }
      // Loft: transferred structure nests files two levels deep
      // (Loft / "01. January 2026" / "Flat Lays" / photo.jpg) — walk depth 2.
      const walkLoft = async (fid, depth) => {
        const kids = await listG(fid);
        pushImgs(kids, "loft");
        if (depth < 2) for (const f of kids) if (f.mimeType === "application/vnd.google-apps.folder") await walkLoft(f.id, depth + 1);
      };
      await walkLoft(LOFTg, 0);
      if (!candidates.length) {
        res.json({ ok: false, stage: "plan", month: MONg[mi] + " " + yr, error: "No candidate images: Ashe folder has no " + MONg[mi] + " content and the Loft folder has nothing unused. Add content (ClickUp sync or manual) and re-run." });
        return;
      }
      // Vision request cap is 40. Blend the pools instead of first-come — her
      // rule: unused Loft shoot imagery (lifestyle, texture) LEADS (~26) and
      // Ashe's white-studio e-comm is the accent (~14). An Ashe-heavy pool made
      // September read all-white; never again.
      const asheC = candidates.filter((c) => c.src === "ashe");
      const loftC = candidates.filter((c) => c.src === "loft");
      let cands = [...loftC.slice(0, 40 - Math.min(14, asheC.length)), ...asheC.slice(0, 14)];
      if (cands.length < 40) cands = cands.concat(loftC.slice(40 - Math.min(14, asheC.length)), asheC.slice(14)).slice(0, 40);
      const dropped = Math.max(0, candidates.length - cands.length);
      // previous month's archived grid = the flow reference. Archives live at
      // Social Media/<Month>/grid/<Month> grid.jpg (her rule: per-month, not a
      // separate top-level Grid folder).
      const pmi = (mi + 11) % 12, pyr = mi === 0 ? yr - 1 : yr;
      let refUrl = null;
      const smKids = await listG(SMg);
      const pmFolder = smKids.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === MONg[pmi].toLowerCase());
      if (pmFolder) {
        const pmSub = (await listG(pmFolder.id)).find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim().toLowerCase() === "grid");
        if (pmSub) {
          const ref = (await listG(pmSub.id)).find((f) => / grid\.(jpe?g|png)$/i.test(f.name || "") && (f.mimeType || "").startsWith("image/"));
          if (ref) refUrl = APP_ORIGIN + "/api/data?op=drive_img&id=" + ref.id;
        }
      }
      // Competitor feed references (The Row / Toteme / Jacquemus montages) live
      // in Ashe root/_gridrefs — refreshed captures of their live IG grids.
      let compRefs = [];
      try {
        const grKids = await listG(ASHEg);
        const grF = grKids.find((f) => f.mimeType === "application/vnd.google-apps.folder" && (f.name || "").trim() === "_gridrefs");
        if (grF) compRefs = (await listG(grF.id)).filter((f) => /^image\/(jpeg|png|webp)/.test(f.mimeType || "") && !/-raw-/.test(f.name || "")).map((f) => ({ id: f.id, name: (f.name || "").replace(/\.\w+$/, "") }));
      } catch (eGR) {}
      if (b.dry) { res.json({ ok: true, stage: "dry", month: MONg[mi] + " " + yr, candidates: candidates.length, droppedFromVision: dropped, refUsed: !!refUrl, compRefs: compRefs.map((c) => c.name), sample: cands.slice(0, 10).map((c) => c.src + ":" + c.name) }); return; }
      // Anthropic's URL fetcher times out on 40 live drive_img proxies (each
      // one is a Vercel→Drive→Jimp chain), so bake candidates into the KV
      // media store first and run vision over instant /cover/ URLs.
      plan = { stage: "bake", month: MONg[mi], year: yr, refUrl, refMid: null, cands, dropped, baked: {}, compRefs, compBaked: {} };
      await kvSet(planKey, plan);
      res.json({ ok: true, stage: "bake", month: MONg[mi] + " " + yr, candidates: cands.length, droppedFromVision: dropped, refUsed: !!refUrl, note: "baking candidate images — call again until stage advances" });
      return;
    }

    // ── Stage 1b: bake candidate images into the media store, 8 per run ─────
    if (plan.stage === "bake") {
      // Bakes a SMALL (640px) JPEG for the vision request — images are embedded
      // as base64 blocks, since Anthropic's URL fetcher refused 40 rapid
      // downloads from one host ("Unable to download the file").
      const bakeOne = async (driveId) => {
        try {
          const ir = await fetch("https://www.googleapis.com/drive/v3/files/" + driveId + "?alt=media&supportsAllDrives=true", { headers: { Authorization: "Bearer " + gt } });
          if (!ir.ok) return null;
          const Jimp = (await import("jimp")).default;
          const img = await Jimp.read(Buffer.from(await ir.arrayBuffer()));
          img.cover(640, 800);
          img.quality(80);
          const small = await img.getBufferAsync(Jimp.MIME_JPEG);
          const mid = "g" + randomBytes(8).toString("hex");
          await mediaStore(mid, "image/jpeg", small);
          return mid;
        } catch (eB) { return null; }
      };
      let did = 0;
      if (plan.refUrl && !plan.refMid) {
        const rid = (plan.refUrl.match(/id=([-\w]+)/) || [])[1];
        plan.refMid = rid ? await bakeOne(rid) : null;
        if (!plan.refMid) plan.refUrl = null; // ref bake failed — proceed without it
        did++;
      }
      for (const cr of plan.compRefs || []) {
        if (did >= 8) break;
        if (plan.compBaked[cr.id] !== undefined) continue;
        plan.compBaked[cr.id] = await bakeOne(cr.id);
        did++;
      }
      for (const c of plan.cands) {
        if (did >= 8) break;
        if (plan.baked[c.id] !== undefined) continue;
        plan.baked[c.id] = await bakeOne(c.id); // null marks a failed bake — skipped later
        did++;
      }
      const remaining = plan.cands.filter((c) => plan.baked[c.id] === undefined).length
        + (plan.compRefs || []).filter((c) => plan.compBaked[c.id] === undefined).length;
      if (!remaining) plan.stage = "vision";
      await kvSet(planKey, plan);
      res.json({ ok: true, stage: plan.stage, month: plan.month + " " + plan.year, baked: Object.keys(plan.baked).length, remaining });
      return;
    }

    // ── Stage 1c: vision arrangement over the baked images ───────────────────
    if (plan.stage === "vision") {
      const akey = process.env.ANTHROPIC_API_KEY;
      if (!akey) { res.status(400).json({ error: "ANTHROPIC_API_KEY not set" }); return; }
      const mi2 = MONg.indexOf(plan.month);
      const pmi = (mi2 + 11) % 12, pyr = mi2 === 0 ? plan.year - 1 : plan.year;
      const usable = plan.cands.filter((c) => plan.baked[c.id]);
      const content = [];
      const b64Of = async (mid) => { const rec = await kvGet("media_" + mid); return rec && rec.b64 ? rec.b64 : null; };
      if (plan.refMid) {
        const rb = await b64Of(plan.refMid);
        if (rb) {
          content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: rb } });
          content.push({ type: "text", text: "Above: LAST month's (" + MONg[pmi] + " " + pyr + ") published grid for @thefoldlabel — 7 rows x 3 columns, reads top-left to bottom-right, and slot 1 is the BOTTOM-RIGHT tile (Instagram stacking: new posts push old ones down). The new month must FLOW from it: the first posts of the new month (low slot numbers) sit visually next to the last rows of this grid, so the palette and rhythm must hand off without an abrupt break." });
        }
      }
      for (const cr of plan.compRefs || []) {
        const mid = (plan.compBaked || {})[cr.id];
        const cb2 = mid ? await b64Of(mid) : null;
        if (!cb2) continue;
        content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: cb2 } });
        content.push({ type: "text", text: "Competitor reference — @" + cr.name + "'s current Instagram feed. Emulate this level of editorial rhythm, tonal discipline, negative space, and the cadence of mixing product, portrait and texture shots. NEVER copy or pick these images — they are style references only." });
      }
      for (let i = 0; i < usable.length; i++) {
        const cb = await b64Of(plan.baked[usable[i].id]);
        if (!cb) { usable.splice(i, 1); i--; continue; }
        content.push({ type: "text", text: "Candidate " + i + " (" + usable[i].src + "):" });
        content.push({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: cb } });
      }
      const wantN = Math.min(21, usable.length);
      content.push({ type: "text", text: "You are the art director for The Fold (thefoldlabel.com) — quiet-luxury womenswear in The Row / Toteme register. HOUSE GRID DOCTRINE (distilled from The Loft agency's 10 months of grids for this brand family — follow it in every grid): one tonal palette per grid (warm neutrals — cream/ivory/oat/wood — plus AT MOST one accent color family); ONE subject per tile with generous negative space, never busy scenes; cycle the tile types product close-up → hands-in-action → interior vignette → texture/detail → lifestyle in a quiet rhythm; tactile textures (knit, linen, wood, stone) over flat graphics; at most ONE bare-skin tile (legs/shoulders) per grid — keep it professional; faces sparse and softly turned away; cohesion beats variety. Design the " + plan.month + " " + plan.year + " Instagram grid: choose exactly " + wantN + " candidates and assign each a slot 1-" + wantN + ". Slot 1 = bottom-right of the grid, numbering right-to-left then upward (so visually the grid reads slot 21 at top-left down to slot 1 at bottom-right, and slot 1 is posted FIRST in the month). Rules: continue last month's visual story without repeating it — NEVER pick a candidate that already appears as a tile in the previous-month reference grid (it is posted; reusing it is a hard error); lean into what is on-trend for " + plan.month + " " + plan.year + " in this register (seasonal transition, texture, tone); BACKGROUND VARIETY IS MANDATORY — at most 8 of the " + wantN + " tiles may be white/seamless studio shots, the rest must be lifestyle, outdoor, interior, texture or detail imagery; never place two white-studio tiles adjacent; never place two near-identical images, two faces, or two same-dominant-color tiles adjacent (adjacent = left/right neighbor or directly above/below); alternate product, detail and lifestyle shots for rhythm. Return ONLY JSON: {\"picks\":[{\"slot\":1,\"i\":0},…],\"note\":\"one sentence on the direction\"} — every slot exactly once, every i a valid candidate index, no candidate twice." });
      const r7 = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST", headers: { "x-api-key": akey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1500, messages: [{ role: "user", content }] }),
      });
      const d7 = await r7.json();
      const txt7 = ((d7.content || [])[0] || {}).text || "";
      let parsed7;
      try { parsed7 = JSON.parse(txt7.slice(txt7.indexOf("{"), txt7.lastIndexOf("}") + 1)); } catch (e7b) {
        // plan stays at "vision" — calling the op again just retries this stage
        res.json({ ok: false, stage: "vision", error: "vision_parse_failed", raw: txt7.slice(0, 300), apiErr: d7.error || null, stop: d7.stop_reason || null, nCands: usable.length }); return;
      }
      const picks = (parsed7.picks || []).filter((p) => p && p.slot >= 1 && p.slot <= wantN && usable[p.i]).map((p) => ({ slot: p.slot, srcId: usable[p.i].id, srcName: usable[p.i].name, src: usable[p.i].src, done: false }));
      const monthFolderG = await mkdirG(plan.month, SMg);
      const coverFolderG = await mkdirG("Cover Photos", monthFolderG);
      const gridMonthG = await mkdirG("grid", monthFolderG);
      plan = { month: plan.month, year: plan.year, note: parsed7.note || "", refUsed: !!plan.refMid, coverFolderId: coverFolderG, gridMonthId: gridMonthG, picks, stage: "copy" };
      await kvSet(planKey, plan);
      res.json({ ok: true, stage: "planned", month: plan.month + " " + plan.year, refUsed: plan.refUsed, note: plan.note, picked: picks.length });
      return;
    }

    // ── Stage 2: copy + resize picks into Cover Photos, 4 per run ────────────
    if (plan.stage === "copy") {
      const Jimp = (await import("jimp")).default;
      const todo = plan.picks.filter((p) => !p.done).slice(0, 4);
      const used = (await kvGet("grid_used")) || {};
      for (const p of todo) {
        const ir = await fetch("https://www.googleapis.com/drive/v3/files/" + p.srcId + "?alt=media&supportsAllDrives=true", { headers: { Authorization: "Bearer " + gt } });
        if (!ir.ok) { p.err = "download " + ir.status; p.done = true; continue; }
        let buf = Buffer.from(await ir.arrayBuffer());
        try { const img = await Jimp.read(buf); img.cover(1080, 1440); img.quality(88); buf = await img.getBufferAsync(Jimp.MIME_JPEG); } catch (e8) { p.err = "resize"; }
        const boundary = "lhg" + buf.length.toString(36);
        const meta8 = JSON.stringify({ name: p.slot + ".jpg", parents: [plan.coverFolderId] });
        const pre8 = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta8}\r\n--${boundary}\r\nContent-Type: image/jpeg\r\n\r\n`;
        const body8 = Buffer.concat([Buffer.from(pre8, "utf8"), buf, Buffer.from(`\r\n--${boundary}--`, "utf8")]);
        const ur = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id", {
          method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": `multipart/related; boundary=${boundary}` }, body: body8,
        })).json();
        p.outId = ur.id || null;
        p.done = true;
        used[p.srcId] = plan.year + "-" + (MONg.indexOf(plan.month) + 1);
      }
      if (!plan.picks.some((p) => !p.done)) plan.stage = "composite";
      await kvSet(planKey, plan);
      await kvSet("grid_used", used);
      res.json({ ok: true, stage: plan.stage, month: plan.month + " " + plan.year, copied: plan.picks.filter((p) => p.done && p.outId).length, remaining: plan.picks.filter((p) => !p.done).length, errors: plan.picks.filter((p) => p.err).map((p) => p.slot + ":" + p.err) });
      return;
    }

    // ── Stage 3: render the montage into Grid/<Month> ────────────────────────
    if (plan.stage === "composite") {
      const Jimp = (await import("jimp")).default;
      const TW = 360, TH = 480;
      const canvas = await new Jimp(TW * 3, TH * 7, 0xffffffff);
      for (const p of plan.picks) {
        if (!p.outId) continue;
        try {
          const ir = await fetch("https://www.googleapis.com/drive/v3/files/" + p.outId + "?alt=media&supportsAllDrives=true", { headers: { Authorization: "Bearer " + gt } });
          const tile = await Jimp.read(Buffer.from(await ir.arrayBuffer()));
          tile.cover(TW, TH);
          const row = 6 - Math.floor((p.slot - 1) / 3), col = 2 - ((p.slot - 1) % 3);
          canvas.composite(tile, col * TW, row * TH);
        } catch (e9) {}
      }
      canvas.quality(88);
      const cbuf = await canvas.getBufferAsync(Jimp.MIME_JPEG);
      const boundary9 = "lhc" + cbuf.length.toString(36);
      const meta9 = JSON.stringify({ name: plan.month + " grid.jpg", parents: [plan.gridMonthId] });
      const pre9 = `--${boundary9}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta9}\r\n--${boundary9}\r\nContent-Type: image/jpeg\r\n\r\n`;
      const body9 = Buffer.concat([Buffer.from(pre9, "utf8"), cbuf, Buffer.from(`\r\n--${boundary9}--`, "utf8")]);
      const cr = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name", {
        method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": `multipart/related; boundary=${boundary9}` }, body: body9,
      })).json();
      plan.stage = "done";
      plan.compositeId = cr.id || null;
      await kvSet(planKey, plan);
      // Her rule: a completed generated grid locks automatically so the layout
      // can't be nudged by accident (same flag the planner's lock button sets).
      try {
        const rawL = await kvGet("lavalle_data");
        const blobL = Array.isArray(rawL) ? rawL[0] : rawL;
        if (blobL) {
          blobL.brandGrids = blobL.brandGrids || {};
          blobL.brandGrids["thefoldlabel"] = { ...(blobL.brandGrids["thefoldlabel"] || {}), locked: true };
          await kvSet("lavalle_data", blobL);
        }
      } catch (eL) {}
      res.json({ ok: true, stage: "done", month: plan.month + " " + plan.year, composite: cr.name || null, note: plan.note, tiles: plan.picks.filter((p) => p.outId).length, locked: true });
      return;
    }
    res.json({ ok: true, stage: plan.stage, month: plan.month + " " + plan.year, note: plan.note });
    return;
  }
  // ── Competitor IG grid capture ───────────────────────────────────────────
  // instagram.com's CSP blocks fetch() to us, but plain NAVIGATION is allowed —
  // the profile page collects its tile URLs and navigates here with them
  // base64url-encoded in the query. We pull the tiles server-side, build a 3-col
  // montage, and store it as Ashe/_gridrefs/<brand>.jpg (the grid generator's
  // competitor style references). Key = same derived pbingest key.
  if (op === "ig_gridref" && req.method === "GET") {
    const expect2 = createHash("sha256").update(appToken() + ":pbingest").digest("hex");
    if (req.query.key !== expect2) { res.status(403).send("bad key"); return; }
    let urls = [];
    try { urls = JSON.parse(Buffer.from(String(req.query.urls || ""), "base64url").toString("utf8")); } catch (eU) {}
    urls = (Array.isArray(urls) ? urls : []).filter((u) => /^https:\/\/[\w.-]+\.(cdninstagram\.com|fbcdn\.net)\//.test(String(u))).slice(0, 12);
    const brand = String(req.query.brand || "brand").replace(/[^\w-]/g, "").slice(0, 30);
    if (!urls.length) { res.status(400).send("no valid tile urls"); return; }
    const gtI = await googleToken();
    if (!gtI) { res.status(400).send("google_not_connected"); return; }
    try {
      const Jimp = (await import("jimp")).default;
      const T = 360, cols = 3, rows = Math.ceil(urls.length / cols);
      const canvas = await new Jimp(T * cols, T * rows, 0xffffffff);
      let placed = 0;
      for (let i = 0; i < urls.length; i++) {
        try {
          const ir = await fetch(urls[i]);
          if (!ir.ok) continue;
          const tile = await Jimp.read(Buffer.from(await ir.arrayBuffer()));
          tile.cover(T, T);
          canvas.composite(tile, (i % cols) * T, Math.floor(i / cols) * T);
          placed++;
        } catch (eT) {}
      }
      if (!placed) { res.status(400).send("no tiles fetched"); return; }
      canvas.quality(88);
      const buf = await canvas.getBufferAsync(Jimp.MIME_JPEG);
      const ASHE_I = "1dK8yulLJGrhLeFT_dytYrQtgf2iRQ2fn";
      const qI = encodeURIComponent("name='_gridrefs' and mimeType='application/vnd.google-apps.folder' and '" + ASHE_I + "' in parents and trashed=false");
      const fI = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + qI + "&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtI } })).json();
      let fidI = fI.files && fI.files[0] && fI.files[0].id;
      if (!fidI) fidI = (await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true", { method: "POST", headers: { Authorization: "Bearer " + gtI, "Content-Type": "application/json" }, body: JSON.stringify({ name: "_gridrefs", mimeType: "application/vnd.google-apps.folder", parents: [ASHE_I] }) })).json()).id;
      // replace any prior capture for this brand
      const qOld = encodeURIComponent("name='" + brand + ".jpg' and '" + fidI + "' in parents and trashed=false");
      const old = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + qOld + "&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtI } })).json();
      for (const of2 of old.files || []) await fetch("https://www.googleapis.com/drive/v3/files/" + of2.id + "?supportsAllDrives=true", { method: "PATCH", headers: { Authorization: "Bearer " + gtI, "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) });
      const bdI = "lhi" + buf.length.toString(36);
      const metaI = JSON.stringify({ name: brand + ".jpg", parents: [fidI] });
      const preI = `--${bdI}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaI}\r\n--${bdI}\r\nContent-Type: image/jpeg\r\n\r\n`;
      const bodyI = Buffer.concat([Buffer.from(preI, "utf8"), buf, Buffer.from(`\r\n--${bdI}--`, "utf8")]);
      const urI = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name", { method: "POST", headers: { Authorization: "Bearer " + gtI, "Content-Type": `multipart/related; boundary=${bdI}` }, body: bodyI })).json();
      res.setHeader("Content-Type", "text/html");
      res.send("<body style='font-family:monospace'>ig_gridref ok — " + brand + ": " + placed + " tiles → " + (urI.name || "upload failed") + "</body>");
    } catch (eI) { res.status(500).send("err " + String(eI).slice(0, 120)); }
    return;
  }
  // ── Playbook → Drive ingest ──────────────────────────────────────────────
  // Ashe delivers assets via playbook.com share boards. The share page (driven
  // in her browser) fetches each image and POSTs it here as a data URL; we file
  // it into Content by Ashe Design Haus/<folder>. CORS is scoped to
  // playbook.com and auth uses a purpose-derived key (sha256 of the owner
  // token + ":pbingest") so the owner token itself never enters that page.
  // text/plain body avoids a CORS preflight.
  if (op === "pb_ingest") {
    res.setHeader("Access-Control-Allow-Origin", "https://www.playbook.com");
    if (req.method === "OPTIONS") { res.status(204).end(); return; }
    if (req.method !== "POST") { res.status(405).json({ error: "POST only" }); return; }
    let pb = req.body;
    if (typeof pb === "string") { try { pb = JSON.parse(pb); } catch (ePB) { res.status(400).json({ error: "bad json" }); return; } }
    const expect = createHash("sha256").update(appToken() + ":pbingest").digest("hex");
    if (!pb || pb.key !== expect) { res.status(403).json({ error: "bad key" }); return; }
    const mPB = /^data:(image\/[\w+.-]+);base64,(.+)$/.exec(String(pb.dataUrl || ""));
    const srcOk = /^https:\/\/(prod\.playbookstatic\.com|img\.playbook\.com|[\w.-]+\.cdninstagram\.com|[\w.-]+\.fbcdn\.net)\//.test(String(pb.srcUrl || ""));
    if (!mPB && !srcOk) { res.status(400).json({ error: "expected image data URL or a playbook srcUrl" }); return; }
    const gtPB = await googleToken();
    if (!gtPB) { res.status(400).json({ error: "google_not_connected" }); return; }
    const ASHE_PB = "1dK8yulLJGrhLeFT_dytYrQtgf2iRQ2fn";
    const findOrMk = async (nm, parent) => {
      const q9 = encodeURIComponent("name='" + nm + "' and mimeType='application/vnd.google-apps.folder' and '" + parent + "' in parents and trashed=false");
      const f9 = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + q9 + "&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gtPB } })).json();
      let id9 = f9.files && f9.files[0] && f9.files[0].id;
      if (!id9) id9 = (await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true", { method: "POST", headers: { Authorization: "Bearer " + gtPB, "Content-Type": "application/json" }, body: JSON.stringify({ name: nm, mimeType: "application/vnd.google-apps.folder", parents: [parent] }) })).json()).id;
      return id9;
    };
    const sub = String(pb.folder || "September 2026").replace(/['"\\]/g, "").slice(0, 60);
    let fidPB = await findOrMk(sub, ASHE_PB);
    if (pb.sub) fidPB = await findOrMk(String(pb.sub).replace(/['"\\]/g, "").slice(0, 60), fidPB);
    let bufPB, ctypePB;
    if (mPB) {
      bufPB = Buffer.from(mPB[2], "base64");
      ctypePB = mPB[1];
    } else {
      // server-side pull for large assets (videos) — the page only sends the
      // signed URL, never the bytes
      const vr = await fetch(pb.srcUrl);
      if (!vr.ok) { res.status(400).json({ error: "src fetch " + vr.status }); return; }
      bufPB = Buffer.from(await vr.arrayBuffer());
      ctypePB = vr.headers.get("content-type") || "video/mp4";
      if (bufPB.length > 150 * 1024 * 1024) { res.status(400).json({ error: "file too large" }); return; }
    }
    const namePB = String(pb.name || "asset.jpg").replace(/[/\\]/g, "-").slice(0, 120);
    const bd = "lhp" + bufPB.length.toString(36);
    const metaPB = JSON.stringify({ name: namePB, parents: [fidPB] });
    const prePB = `--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metaPB}\r\n--${bd}\r\nContent-Type: ${ctypePB}\r\n\r\n`;
    const bodyPB = Buffer.concat([Buffer.from(prePB, "utf8"), bufPB, Buffer.from(`\r\n--${bd}--`, "utf8")]);
    const urPB = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name", { method: "POST", headers: { Authorization: "Bearer " + gtPB, "Content-Type": `multipart/related; boundary=${bd}` }, body: bodyPB })).json();
    res.json({ ok: !!urPB.id, id: urPB.id || null, name: urPB.name || null, err: (urPB.error && urPB.error.message) || null });
    return;
  }
  // Owner-only ClickUp API probe — lets us read chat/comment surfaces (e.g. the
  // thread where Ashe shares Playbook delivery links) without shipping the
  // token anywhere. Body: {path: "/v3/workspaces/…"} (v2 paths need /api/v2
  // prefix stripped — pass path relative to api.clickup.com/api).
  if (op === "clickup_probe" && req.method === "POST") {
    const auth0p = await getAuthEarly(req);
    if (!ownerRole(auth0p)) { res.status(403).json({ error: "Owner only." }); return; }
    const ctp = process.env.CLICKUP_TOKEN;
    if (!ctp) { res.json({ ok: false, error: "CLICKUP_TOKEN not set" }); return; }
    const p = String((req.body || {}).path || "");
    if (!p.startsWith("/")) { res.status(400).json({ error: "path required" }); return; }
    const rp = await fetch("https://api.clickup.com/api" + p, { headers: { Authorization: ctp } });
    const dp = await rp.json().catch(() => null);
    res.status(200).json({ status: rp.status, body: dp });
    return;
  }
  // ── ClickUp → Drive: Ashe Design Haus deliveries ─────────────────────────────
  // Ashe uploads her work as ClickUp attachments (playbook lists). This walks
  // workspace 9014402696, finds attachments on playbook tasks (falling back to
  // every task attachment), and files each NEW one into Drive under
  // "Content by Ashe Design Haus" / <Month Year> — month from the attachment's
  // own date. Dedupe by attachment id in KV, ≤5 new files per run (daily cron
  // catches up), files over 80MB reported instead of transferred.
  if (op === "clickup_sync" && req.method === "POST") {
    const okKey2 = process.env.PUBLISH_KEY && req.headers["x-publish-key"] === process.env.PUBLISH_KEY;
    const auth0e = okKey2 ? null : await getAuthEarly(req);
    if (!okKey2 && !ownerRole(auth0e)) { res.status(403).json({ error: "Owner or key only." }); return; }
    const ct = process.env.CLICKUP_TOKEN;
    if (!ct) { res.json({ ok: false, error: "CLICKUP_TOKEN not set — create a personal API token in ClickUp (avatar → Settings → Apps → API Token) and add it as CLICKUP_TOKEN in Vercel env vars." }); return; }
    const cu = async (path) => (await fetch("https://api.clickup.com/api/v2" + path, { headers: { Authorization: ct } })).json();
    const TEAM = "9014402696";
    const ASHE_DRIVE = "1dK8yulLJGrhLeFT_dytYrQtgf2iRQ2fn"; // Content by Ashe Design Haus
    const gt = await googleToken();
    if (!gt) { res.status(400).json({ error: "google_not_connected" }); return; }
    const seen = (await kvGet("clickup_seen")) || {};
    const lists = [];
    let cuDebug = null;
    try {
      const spResp = await cu("/team/" + TEAM + "/space?archived=false");
      const spaces = spResp.spaces || [];
      const teams = (await cu("/team")).teams || [];
      cuDebug = { spacesErr: spResp.err || null, spaces: spaces.map((s) => s.name), teams: teams.map((t) => t.id + ":" + t.name) };
      for (const sp of spaces) {
        for (const fl of ((await cu("/space/" + sp.id + "/folder?archived=false")).folders || [])) for (const l of fl.lists || []) lists.push({ id: l.id, name: (fl.name + " " + l.name) });
        for (const l of ((await cu("/space/" + sp.id + "/list?archived=false")).lists || [])) lists.push({ id: l.id, name: l.name });
      }
      // Guests see no spaces — only items explicitly shared with them, via the
      // shared-hierarchy endpoint. Walk every workspace the token belongs to.
      if (!lists.length) {
        for (const tm of teams) {
          const sh = (await cu("/team/" + tm.id + "/shared")).shared || {};
          for (const fl of sh.folders || []) for (const l of fl.lists || []) lists.push({ id: l.id, name: (fl.name + " " + l.name) });
          for (const l of sh.lists || []) lists.push({ id: l.id, name: l.name });
        }
        cuDebug.sharedLists = lists.map((l) => l.name);
      }
    } catch (e7) { res.json({ ok: false, error: "ClickUp API: " + String(e7).slice(0, 120) }); return; }
    const playbook = lists.filter((l) => /playbook/i.test(l.name));
    const scanLists = playbook.length ? playbook : lists;
    const MONTHS2 = ["January","February","March","April","May","June","July","August","September","October","November","December"];
    const found = []; const skippedBig = [];
    // The list-tasks endpoint returns tasks WITHOUT their attachments — those
    // only appear on the per-task detail call, so fetch details (capped).
    let detailCalls = 0;
    for (const l of scanLists.slice(0, 20)) {
      const tasks = (await cu("/list/" + l.id + "/task?include_closed=true&page=0")).tasks || [];
      for (const t of tasks) {
        if (detailCalls >= 60) break;
        detailCalls++;
        const td = await cu("/task/" + t.id);
        for (const a of td.attachments || []) {
          if (!a.url || seen[a.id]) continue;
          found.push({ id: a.id, title: a.title || ("attachment-" + a.id), url: a.url, date: Number(a.date) || Date.now(), task: t.name });
        }
      }
    }
    let uploaded = 0;
    const folderCache = {};
    const findOrCreate2 = async (name, parent) => {
      const key2 = parent + "/" + name;
      if (folderCache[key2]) return folderCache[key2];
      const q7 = encodeURIComponent("name='" + name + "' and mimeType='application/vnd.google-apps.folder' and '" + parent + "' in parents and trashed=false");
      const fr7 = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + q7 + "&fields=files(id)&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gt } })).json();
      let id7 = fr7.files && fr7.files[0] && fr7.files[0].id;
      if (!id7) {
        const cr7 = await (await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true", { method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": "application/json" }, body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: [parent] }) })).json();
        id7 = cr7.id;
      }
      folderCache[key2] = id7;
      return id7;
    };
    for (const a of found.slice(0, 5)) {
      try {
        const fr8 = await fetch(a.url, { headers: { Authorization: ct } });
        const len = Number(fr8.headers.get("content-length") || 0);
        if (len > 80 * 1024 * 1024) { skippedBig.push(a.title); seen[a.id] = "too-big"; continue; }
        const buf = Buffer.from(await fr8.arrayBuffer());
        if (buf.length > 80 * 1024 * 1024) { skippedBig.push(a.title); seen[a.id] = "too-big"; continue; }
        const d8 = new Date(a.date);
        const monthFolder = await findOrCreate2(MONTHS2[d8.getMonth()] + " " + d8.getFullYear(), ASHE_DRIVE);
        const meta8 = JSON.stringify({ name: a.title, parents: [monthFolder] });
        const boundary8 = "cuup" + Date.now();
        const head8 = Buffer.from("--" + boundary8 + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + meta8 + "\r\n--" + boundary8 + "\r\nContent-Type: " + (fr8.headers.get("content-type") || "application/octet-stream") + "\r\n\r\n");
        const tail8 = Buffer.from("\r\n--" + boundary8 + "--");
        const up8 = await (await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true", { method: "POST", headers: { Authorization: "Bearer " + gt, "Content-Type": "multipart/related; boundary=" + boundary8 }, body: Buffer.concat([head8, buf, tail8]) })).json();
        if (up8.id) { seen[a.id] = up8.id; uploaded++; }
      } catch (e8) {}
    }
    await kvSet("clickup_seen", seen);
    res.json({ ok: true, listsScanned: scanLists.length, playbookLists: playbook.map((l) => l.name), newAttachments: found.length, uploaded, skippedTooBig: skippedBig, remaining: Math.max(0, found.length - 5), debug: cuDebug });
    return;
  }
  const auth = await getAuth(req);
  if (!auth) { res.status(401).json({ error: "Locked" }); return; }

  // Slack: recent messages for the header bell + connection status.
  // OWNER ONLY — these are Kiabeth's private workspace conversations, so staff
  // accounts never see the bell or reach the feed, even by URL.
  if (op === "slack_feed" || op === "slack_status" || op === "slack_clear" || op === "slack_draft" || op === "slack_send" || op === "slack_discard") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
  }
  if (req.method === "GET" && op === "slack_feed") {
    const feed = (await kvGet("slack_feed")) || [];
    const since = parseFloat(req.query.since || "0") || 0;
    const drafts = ((await kvGet("slack_drafts")) || []).filter((d) => d.status === "pending");
    // ?check=1 (sent when she opens the panel) asks Slack whether each pending
    // draft has been overtaken by a real reply, so a stale one is flagged before
    // she can tap Send. Kept off the 60s poll — it costs a Slack call per draft.
    if (req.query.check === "1" && drafts.length) {
      const map = (await kvGet("slack_oauth")) || {};
      for (const d of drafts) {
        const answered = await alreadyAnswered(map[d.teamId], d);
        if (answered) d.answered = answered;
      }
    }
    res.json({ feed: feed.slice(0, 60), drafts, latest: feed.length ? parseFloat(feed[0].ts) : 0, unread: since ? feed.filter((f) => parseFloat(f.ts) > since).length : feed.length });
    return;
  }
  if (req.method === "GET" && op === "slack_status") {
    const map = (await kvGet("slack_oauth")) || {};
    res.json({ teams: Object.values(map).map((t) => ({ team: t.team, teamId: t.teamId, installedAt: t.installedAt })) });
    return;
  }
  // Why isn't this posting? Replays the sweep's gating logic read-only and
  // reports the verdict per card — no claims taken, nothing published.
  if (req.method === "GET" && op === "publish_check") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const data = await kvGet("lavalle_data");
    const blob = Array.isArray(data) ? data[0] : data;
    const ledger = (await kvGet("lavalle_published")) || {};
    const tokens = Object.values(igAccounts(await kvGet("instagram_oauth")));
    const now = Date.now();
    const out = [];
    for (const [bKey, board] of Object.entries((blob && blob.boards) || {})) {
      if (bKey.startsWith("_") || !board || !board.cards) continue;
      for (const card of board.cards) {
        const p = card.pub;
        if (!p || !p.status || p.status === "published") continue;
        const lk = "card:" + bKey + ":" + card.id;
        const claimKey = "claim:" + lk;
        const claimRaw = await kvGet(claimKey);
        const claimHeld = claimRaw !== null && claimRaw !== undefined;
        let verdict = "would attempt";
        if (ledger[lk]) verdict = "ledger says already published";
        else if (p.status !== "scheduled" && p.status !== "processing" && p.status !== "converting") verdict = "status not publishable: " + p.status;
        else if (card.dest && card.dest.ig === false) verdict = "dest.ig is false — TikTok only";
        else if (p.status === "scheduled" && (!p.auto || !p.at)) verdict = "not armed (auto=" + p.auto + ", at=" + p.at + ")";
        else if (p.status === "scheduled" && new Date(p.at).getTime() > now) verdict = "scheduled in the future";
        else if (!tokens.find((t) => (t.username || "").toLowerCase() === (p.account || "").toLowerCase())) verdict = "no Instagram token for @" + p.account;
        else if (claimHeld) verdict = "CLAIM HELD — a previous run locked it and never released";
        out.push({ board: board.name, card: card.name, status: p.status, at: p.at, auto: !!p.auto, account: p.account, claimKey, claimRaw, containerId: p.containerId || null, mp4Url: p.mp4Url ? "set" : null, verdict });
      }
    }
    res.json({ now: new Date().toISOString(), cards: out });
    return;
  }
  // Release a stuck publish lock so a post can be retried immediately instead
  // of waiting out the expiry. The ledger still prevents a double post.
  if (op === "publish_unlock" && req.method === "POST") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const b = req.body || {};
    if (!b.boardKey || !b.cardId) { res.status(400).json({ error: "boardKey + cardId required." }); return; }
    await kvDel("claim:card:" + b.boardKey + ":" + b.cardId);
    res.json({ ok: true, released: "card:" + b.boardKey + ":" + b.cardId });
    return;
  }
  // Does the publish lock actually work? Exercises kvClaim on a scratch key and
  // returns Upstash's raw reply.
  if (req.method === "GET" && op === "claim_probe") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    // Exercise the REAL kvClaim: first call must win, second must be refused.
    const key = "claimprobe:" + Date.now();
    const first = await kvClaim(key, 30);
    const second = await kvClaim(key, 30);
    await kvDel(key);
    res.json({ firstClaimWins: first, secondIsBlocked: second === false, healthy: first === true && second === false });
    return;
  }
  if (req.method === "GET" && op === "cover_probe") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const data = await kvGet("lavalle_data");
    const blob = Array.isArray(data) ? data[0] : data;
    const card = blob && blob.boards && blob.boards[req.query.board] && (blob.boards[req.query.board].cards || []).find((x) => x.id === req.query.card);
    if (!card) { res.status(404).json({ error: "card not found" }); return; }
    const raw = cardCoverUrl(card, req.query.board, "vertical");
    const baked = await bakeCover(raw);
    let fetchInfo = null;
    if (baked) {
      const t0 = Date.now();
      const r = await fetch(baked);
      const buf = Buffer.from(await r.arrayBuffer());
      fetchInfo = { status: r.status, ms: Date.now() - t0, type: r.headers.get("content-type"), bytes: buf.length, jpegMagic: buf[0] === 0xFF && buf[1] === 0xD8 };
    }
    res.json({ raw, baked, fetchInfo });
    return;
  }
  // Communications: email a recorded-call link to someone. The contact book
  // lives client-side in dbState.comms; this just delivers the email.
  if (op === "comm_send_recording" && req.method === "POST") {
    const b = req.body || {};
    const to = String(b.to || "").trim().toLowerCase();
    const url2 = String(b.url || "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { res.status(400).json({ error: "Valid email required." }); return; }
    if (!/^https?:\/\//.test(url2)) { res.status(400).json({ error: "Recording link must be a full URL." }); return; }
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) { res.status(500).json({ error: "RESEND_API_KEY not set" }); return; }
    const from = process.env.RESEND_FROM || "Lavalle Haus OS <onboarding@resend.dev>";
    const title = String(b.title || "Meeting recording").slice(0, 140);
    const chan = String(b.channel || "").slice(0, 80);
    const html = '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;padding:24px">'
      + '<p style="font-size:15px;color:#1A1A1A">Here is the recording' + (chan ? " from our meeting (" + chan + ")" : "") + ":</p>"
      + '<p><a href="' + url2 + '" style="display:inline-block;background:#1A1A1A;color:#fff;text-decoration:none;padding:12px 22px;letter-spacing:2px;font-family:Arial,sans-serif;font-size:12px;text-transform:uppercase">▶ ' + title + "</a></p>"
      + '<p style="font-size:12px;color:#71716C">Sent from Lavalle Haus.</p></div>';
    const r2 = await fetch("https://api.resend.com/emails", {
      method: "POST", headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject: title + " — recording", html }),
    });
    const d2 = await r2.json().catch(() => ({}));
    if (!r2.ok) { res.status(400).json({ error: "Resend refused: " + JSON.stringify(d2).slice(0, 160) }); return; }
    res.json({ ok: true, id: d2.id });
    return;
  }
  // Live Shopify products for the calendar's product timeline — title, current
  // featured image, status. Cached 6h in KV so browsing the calendar doesn't
  // hammer the Shopify API; images stay current because Shopify serves them
  // from the product's CDN URL (an image swap in Shopify shows up here).
  // The Fold's live catalog — read off the public storefront (products.json
  // only lists products PUBLISHED on thefoldlabel.com), cached 6h. The fold
  // runs its own Shopify store, separate from the LH admin token above.
  if (req.method === "GET" && op === "fold_products") {
    const cachedF = await kvGet("fold_products_cache");
    if (cachedF && cachedF.at && Date.now() - new Date(cachedF.at).getTime() < 6 * 3600 * 1000 && req.query.fresh !== "1") { res.json(cachedF); return; }
    let productsF = [];
    try {
      const ctlF = new AbortController(); const tmF = setTimeout(() => ctlF.abort(), 15000);
      const rF = await fetch("https://thefoldlabel.com/products.json?limit=250", { signal: ctlF.signal }); clearTimeout(tmF);
      const dF = await rF.json();
      productsF = (dF.products || []).map((p) => ({ id: p.id, title: p.title, image: (p.images && p.images[0] && p.images[0].src) || null, url: "https://thefoldlabel.com/products/" + p.handle }));
    } catch (e) {}
    const outF = { at: new Date().toISOString(), products: productsF };
    if (productsF.length) await kvSet("fold_products_cache", outF);
    res.json(outF);
    return;
  }
  // R&D mockup images per brand — the launch pipeline pulls its project images
  // from these Drive folders when a card has no cover (her ask Oct 5 2026).
  if (req.method === "GET" && op === "rnd_images") {
    const cachedR = await kvGet("rnd_images_cache");
    if (cachedR && cachedR.at && Date.now() - new Date(cachedR.at).getTime() < 3600 * 1000 && req.query.fresh !== "1") { res.json(cachedR); return; }
    const tokR = await googleToken();
    if (!tokR) { res.json({ folders: {} }); return; }
    const RND_FOLDERS = { "lavalle-haus": "1OCtIUTKjcJNeQVRAyax6-Js6QWMk053N", "the-fold": "1Bbn0NEhjDXyKxvlIP4V8FWcr3U6e0z5h" };
    const folders = {};
    for (const [bk, fid] of Object.entries(RND_FOLDERS)) {
      try {
        // one level deep: the LH R&D folder files mockups under supplier subfolders
        const rSub = await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(`'${fid}' in parents and trashed=false and mimeType='application/vnd.google-apps.folder'`) + "&fields=files(id)&pageSize=25&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + tokR } });
        const subs = (((await rSub.json()).files) || []).map((f) => f.id);
        const parents = [fid, ...subs].slice(0, 20).map((x) => `'${x}' in parents`).join(" or ");
        const rR = await fetch("https://www.googleapis.com/drive/v3/files?q=" + encodeURIComponent(`(${parents}) and trashed=false and mimeType contains 'image/'`) + "&fields=files(id,name)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + tokR } });
        const dR = await rR.json();
        folders[bk] = (dR.files || []).map((f) => ({ id: f.id, name: f.name }));
      } catch (e) { folders[bk] = []; }
    }
    const outR = { at: new Date().toISOString(), folders };
    await kvSet("rnd_images_cache", outR);
    res.json(outR);
    return;
  }
  if (req.method === "GET" && op === "shop_products") {
    const cached = await kvGet("shop_products_cache");
    if (cached && cached.at && Date.now() - new Date(cached.at).getTime() < 6 * 3600 * 1000 && req.query.fresh !== "1") { res.json(cached); return; }
    const so = (await kvGet("shopify_oauth")) || {};
    const stok = so.accessToken || so.token;
    if (!stok || !so.shop) { res.json({ products: [], error: "shopify_not_connected" }); return; }
    const q = `query { products(first: 100, query: "status:active") { edges { node { id title status onlineStoreUrl featuredImage { url(transform: { maxWidth: 360 }) } totalInventory } } } }`;
    const r3 = await fetch(`https://${so.shop}/admin/api/2025-10/graphql.json`, {
      method: "POST", headers: { "Content-Type": "application/json", "X-Shopify-Access-Token": stok },
      body: JSON.stringify({ query: q }),
    });
    const d3 = await r3.json().catch(() => ({}));
    const products = (((d3.data || {}).products || {}).edges || []).map((e) => ({
      id: e.node.id, title: e.node.title, image: (e.node.featuredImage || {}).url || null,
      url: e.node.onlineStoreUrl || null, inventory: e.node.totalInventory,
    }));
    const out = { at: new Date().toISOString(), products };
    if (products.length) await kvSet("shop_products_cache", out);
    res.json(out);
    return;
  }
  // ── Grid intelligence ────────────────────────────────────────────────────────
  // Classify covers the way an art director reads a feed: who is in frame,
  // what KIND of tile it is, its color family and tone. Claude vision does the
  // reading; results are cached by cover URL so a grid re-run costs nothing.
  if (op === "grid_classify" && req.method === "POST") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const akey = process.env.ANTHROPIC_API_KEY;
    if (!akey) { res.status(500).json({ error: "ANTHROPIC_API_KEY not set" }); return; }
    const b = req.body || {};
    const items = (b.items || []).slice(0, 24);
    const refs = b.refs || {}; // { kiabeth: url, kiaredza: url } — pulled from her own FTC-tagged covers
    const out = {};
    const todo = [];
    for (const it of items) {
      const ck = "gclass_" + createHash("sha1").update(String(it.url)).digest("hex").slice(0, 20);
      const cached = await kvGet(ck);
      if (cached && cached.k) out[it.key] = cached; else todo.push({ ...it, ck });
    }
    // batches of 7 tiles per call keeps requests comfortably sized
    for (let i = 0; i < todo.length; i += 7) {
      const batch = todo.slice(i, i + 7);
      const content = [];
      if (refs.kiabeth) content.push({ type: "text", text: "Reference — this person is KIABETH:" }, { type: "image", source: { type: "url", url: refs.kiabeth } });
      if (refs.kiaredza) content.push({ type: "text", text: "Reference — this person is KIAREDZA:" }, { type: "image", source: { type: "url", url: refs.kiaredza } });
      batch.forEach((it, j) => content.push({ type: "text", text: "TILE " + (j + 1) + ":" }, { type: "image", source: { type: "url", url: it.url } }));
      content.push({ type: "text", text:
        "These are Instagram grid tiles for a quiet-luxury brand (The Row / Toteme editorial standard). For EACH tile return strict JSON in an array, one object per tile in order: " +
        '{"w": who is prominently in frame — "kiabeth"|"kiaredza"|"both"|"other"|"none", ' +
        '"k": tile kind — "face" (a person is the subject), "product" (product is the subject), "detail" (close texture/material/crop), "lifestyle" (scene/interior/place, no prominent person), ' +
        '"c": dominant color family — one of "cream","brown","black","white","green","blue","red","pink","grey","tan", ' +
        '"t": overall tone — "light"|"mid"|"dark"}. ' +
        "Respond with ONLY the JSON array, no prose." });
      const r = await fetch("https://api.anthropic.com/v1/messages", {
        method: "POST",
        headers: { "x-api-key": akey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 1200, messages: [{ role: "user", content }] }),
      });
      const d = await r.json();
      if (!r.ok) { res.status(400).json({ error: "vision: " + JSON.stringify(d.error || d).slice(0, 200), partial: out }); return; }
      let arr = [];
      try { arr = JSON.parse(((d.content || [])[0] || {}).text.replace(/^[^\[]*/, "").replace(/[^\]]*$/, "")); } catch (e) {}
      for (let j = 0; j < batch.length; j++) {
        const c2 = arr[j];
        if (c2 && c2.k) { out[batch[j].key] = c2; await kvSet(batch[j].ck, c2); }
      }
    }
    res.json({ classes: out });
    return;
  }
  // Read a REFERENCE grid (screenshot of a feed she admires) and extract its
  // editorial rhythm — the top-to-bottom, left-to-right sequence of tile kinds.
  if (op === "grid_template" && req.method === "POST") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const akey = process.env.ANTHROPIC_API_KEY;
    if (!akey) { res.status(500).json({ error: "ANTHROPIC_API_KEY not set" }); return; }
    const b = req.body || {};
    const m = /^data:(image\/[\w+.-]+);base64,(.+)$/.exec(String(b.dataUrl || ""));
    if (!m) { res.status(400).json({ error: "Send the reference grid as an image data URL." }); return; }
    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "x-api-key": akey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 900, messages: [{ role: "user", content: [
        { type: "image", source: { type: "base64", media_type: m[1], data: m[2] } },
        { type: "text", text: 'This is a screenshot of an Instagram grid used as an editorial reference. Reading top-left to bottom-right, classify every visible tile as one of "face","product","detail","lifestyle". Also describe the grid\'s editorial logic in one sentence. Return ONLY strict JSON: {"pattern": ["face","product",...], "logic": "..."}' },
      ] }] }),
    });
    const d = await r.json();
    if (!r.ok) { res.status(400).json({ error: "vision: " + JSON.stringify(d.error || d).slice(0, 200) }); return; }
    try {
      const txt = ((d.content || [])[0] || {}).text || "";
      const parsed = JSON.parse(txt.slice(txt.indexOf("{"), txt.lastIndexOf("}") + 1));
      res.json({ pattern: (parsed.pattern || []).slice(0, 42), logic: String(parsed.logic || "").slice(0, 240) });
    } catch (e) { res.status(400).json({ error: "couldn't parse the reference grid" }); }
    return;
  }
  // Owner-only: the two URLs she pastes — webhook into Fathom, ICS into GCal.
  if (req.method === "GET" && op === "meetings_urls") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const k = process.env.PUBLISH_KEY || "";
    res.json({ webhook: APP_ORIGIN + "/api/fathom-webhook?key=" + k, ics: APP_ORIGIN + "/api/meetings.ics?key=" + k });
    return;
  }
  if (req.method === "GET" && op === "publish_last") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    res.json((await kvGet("publish_last")) || { note: "no sweep recorded yet" });
    return;
  }
  // What does Mux actually say about a stuck conversion?
  if (req.method === "GET" && op === "mux_status") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const job = String(req.query.job || "").replace(/[^a-zA-Z0-9]/g, "");
    const mid = MUX_ID(), msec = MUX_SECRET();
    if (!mid || !msec) { res.json({ error: "Mux not configured" }); return; }
    const r = await fetch("https://api.mux.com/video/v1/assets/" + job, {
      headers: { Authorization: "Basic " + Buffer.from(mid + ":" + msec).toString("base64") },
    });
    const d = await r.json();
    const a = d.data || {};
    res.json({
      http: r.status, status: a.status, errors: a.errors || null,
      duration: a.duration, created_at: a.created_at,
      mp4_support: a.mp4_support || null,
      static_renditions: a.static_renditions || null,
      playback_ids: (a.playback_ids || []).map((x) => ({ id: x.id, policy: x.policy })),
    });
    return;
  }
  if (op === "slack_clear") {
    await kvSet("slack_feed", []);
    res.json({ ok: true });
    return;
  }
  // Which Shopify permissions the stored token actually carries. Shopify can
  // complete an OAuth redirect without re-prompting, so "it said connected" is
  // not proof the new scope was granted — this reads it back. Names only.
  if (req.method === "GET" && op === "shopify_scopes") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const s = (await kvGet("shopify_oauth")) || {};
    const tok = s.accessToken || s.token; // callback stores it as accessToken
    if (!tok || !s.shop) { res.json({ connected: false }); return; }
    try {
      const r = await (await fetch(`https://${s.shop}/admin/oauth/access_scopes.json`, { headers: { "X-Shopify-Access-Token": tok } })).json();
      const scopes = (r.access_scopes || []).map((x) => x.handle).sort();
      res.json({ connected: true, shop: s.shop, grantedAt: s.connectedAt, scopes, canDraftOrders: scopes.includes("write_draft_orders") });
    } catch (e) { res.status(500).json({ error: String(e).slice(0, 200) }); }
    return;
  }
  // ── Replying on Kiabeth's behalf, with her hand on the trigger ──────────────
  // A draft is only ever QUEUED here; it sits in the bell until she taps Send.
  // Nothing in this file posts to Slack without that explicit approval step.
  //
  // A queued draft also goes STALE the moment the conversation moves on. She
  // often answers Sarah in Slack directly, and a draft written before that would
  // make her reply to her own business partner twice. So before a draft is shown
  // as actionable — and again, authoritatively, at send time — we ask Slack
  // whether anyone on her side has already answered since the message it replies
  // to. Checked at send, not just on display, because the panel can sit open.
  async function alreadyAnswered(team, d) {
    if (!team || !d || !d.channelId) return null;
    // No anchor = nothing to measure "since" against. Scanning from the top of
    // the channel would pair the draft with whatever was said most recently and
    // present a stranger's message as the answer to it — which is exactly the
    // false alarm this guard is supposed to prevent. Better to report nothing.
    if (!d.threadTs && !d.sinceTs) return null;
    try {
      const since = d.threadTs || d.sinceTs;
      const url = d.threadTs
        ? `https://slack.com/api/conversations.replies?channel=${encodeURIComponent(d.channelId)}&ts=${encodeURIComponent(d.threadTs)}&limit=50`
        : `https://slack.com/api/conversations.history?channel=${encodeURIComponent(d.channelId)}&oldest=${encodeURIComponent(since || "0")}&limit=50`;
      const r = await (await fetch(url, { headers: { Authorization: "Bearer " + team.token } })).json();
      if (!r.ok || !Array.isArray(r.messages)) return null;
      const after = parseFloat(since || "0") || 0;
      // Anyone who isn't the original author and isn't our own bot counts as an
      // answer — she may reply as herself, or a teammate may have covered it.
      const reply = r.messages.find((m) => parseFloat(m.ts) > after && m.user && m.user !== team.botUserId && m.user !== d.fromUserId && !m.bot_id && m.text);
      if (!reply) return null;
      let who = reply.user;
      try {
        const ur = await (await fetch("https://slack.com/api/users.info?user=" + reply.user, { headers: { Authorization: "Bearer " + team.token } })).json();
        if (ur.ok) who = ur.user.profile.display_name || ur.user.real_name || ur.user.name;
      } catch {}
      return { by: who, text: String(reply.text).slice(0, 300), ts: reply.ts };
    } catch { return null; }
  }
  if (op === "slack_draft" && req.method === "POST") {
    const b = req.body || {};
    if (!b.teamId || !b.channelId || !String(b.text || "").trim()) { res.status(400).json({ error: "teamId, channelId and text are required." }); return; }
    const drafts = (await kvGet("slack_drafts")) || [];
    const draft = {
      id: "d" + randomBytes(6).toString("hex"),
      teamId: b.teamId, team: b.team || "", channelId: b.channelId, channel: b.channel || "",
      threadTs: b.threadTs || null, sinceTs: b.threadTs || b.sinceTs || null,
      fromUserId: b.fromUserId || "", replyTo: b.replyTo || "",
      text: String(b.text).slice(0, 2000), status: "pending", createdAt: new Date().toISOString(),
    };
    drafts.unshift(draft);
    await kvSet("slack_drafts", drafts.slice(0, 50));
    res.json({ ok: true, draft });
    return;
  }
  if (op === "slack_send" && req.method === "POST") {
    const b = req.body || {};
    const drafts = (await kvGet("slack_drafts")) || [];
    const d = drafts.find((x) => x.id === b.id && x.status === "pending");
    if (!d) { res.status(404).json({ error: "That draft is no longer waiting to be sent." }); return; }
    const text = String(b.text || d.text).trim(); // she can edit right before it goes
    if (!text) { res.status(400).json({ error: "Nothing to send." }); return; }
    const map = (await kvGet("slack_oauth")) || {};
    const team = map[d.teamId];
    if (!team) { res.status(400).json({ error: "That workspace is no longer connected." }); return; }
    // Last line of defence against double-replying to a real person.
    if (!b.force) {
      const answered = await alreadyAnswered(team, d);
      if (answered) {
        d.status = "stale"; d.answered = answered;
        await kvSet("slack_drafts", drafts);
        res.status(409).json({ error: "already_answered", answered });
        return;
      }
    }
    const post = await (await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { Authorization: "Bearer " + team.token, "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ channel: d.channelId, text, ...(d.threadTs ? { thread_ts: d.threadTs } : {}) }),
    })).json();
    if (!post.ok) {
      const hint = post.error === "missing_scope" ? "Reconnect the workspace — the bot needs the newer chat:write permission." : post.error;
      res.status(400).json({ error: "Slack refused the message: " + hint });
      return;
    }
    d.status = "sent"; d.text = text; d.sentAt = new Date().toISOString();
    await kvSet("slack_drafts", drafts);
    res.json({ ok: true });
    return;
  }
  if (op === "slack_discard" && req.method === "POST") {
    const drafts = (await kvGet("slack_drafts")) || [];
    const d = drafts.find((x) => x.id === (req.body || {}).id);
    if (d) { d.status = "discarded"; await kvSet("slack_drafts", drafts); }
    res.json({ ok: true });
    return;
  }

  // Who am I — restores name/role on the client after a reload.
  if (req.method === "GET" && op === "me") {
    let photoMe = null;
    try {
      if (auth.userId) { const us = (await kvGet("lavalle_users")) || []; const u0 = us.find((x) => x.id === auth.userId); photoMe = (u0 && u0.photo) || null; }
      else { photoMe = (await kvGet("owner_photo")) || null; }
    } catch (eMe) {}
    res.json({ name: auth.name, role: auth.role, email: auth.email, pages: auth.pages || null, denySegs: auth.denySegs || null, photo: photoMe });
    return;
  }

  // ── Account settings (everyone signed in): own photo + own password ────────
  // The photo lands on the user record AND the team roster entry, so every
  // Avatar chip in the app picks it up. Passwords are one-way hashes — they can
  // never be shown back — so this sets a new one for the signed-in person only.
  if (op === "account" && req.method === "POST") {
    if (!auth) { res.status(401).json({ error: "Locked." }); return; }
    const bA = req.body || {};
    const out = { ok: true };
    if (bA.photo) {
      const mA = /^data:(image\/[\w+.-]+);base64,(.+)$/.exec(String(bA.photo));
      if (!mA) { res.status(400).json({ error: "Expected an image." }); return; }
      const idA = "m" + randomBytes(10).toString("hex");
      await mediaStore(idA, mA[1], Buffer.from(mA[2], "base64"));
      const urlA = "/cover/" + idA + ".jpg";
      if (auth.userId) {
        const usersA = (await kvGet("lavalle_users")) || [];
        const uA = usersA.find((x) => x.id === auth.userId);
        if (uA) { uA.photo = urlA; await kvSet("lavalle_users", usersA); }
      } else { await kvSet("owner_photo", urlA); }
      try {
        const rawA = await kvGet("lavalle_data"); const blobA2 = Array.isArray(rawA) ? rawA[0] : rawA;
        const teamA = ((blobA2 || {}).actionsBoard || {}).team || [];
        const nameA = auth.name || "Kiabeth Cook";
        const tA = teamA.find((x) => (x.email && auth.email && x.email.toLowerCase() === auth.email.toLowerCase()) || (x.name || "").toLowerCase() === nameA.toLowerCase());
        if (tA) { tA.avatar = urlA; await kvSet("lavalle_data", blobA2); }
      } catch (eA) {}
      out.photo = urlA;
    }
    if (bA.password) {
      const pwA = String(bA.password);
      if (pwA.length < 8) { res.status(400).json({ error: "Password must be at least 8 characters." }); return; }
      if (!auth.userId) { res.status(400).json({ error: "The house/admin password lives in the server settings — ask Claude to rotate APP_PASSWORD in Vercel." }); return; }
      const usersP = (await kvGet("lavalle_users")) || [];
      const uP = usersP.find((x) => x.id === auth.userId);
      if (!uP) { res.status(404).json({ error: "No account record." }); return; }
      uP.salt = randomBytes(16).toString("hex");
      uP.hash = hashPassword(pwA, uP.salt);
      await kvSet("lavalle_users", usersP);
      out.password = true;
    }
    res.json(out);
    return;
  }

  // ── TikTok connection status + sandbox test post (owner-only) ───────────────
  if (op === "tiktok_status" && req.method === "GET") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can view TikTok connection status." }); return; }
    const fmt = (v) => {
      const accounts = Object.values(tiktokAccounts(v)).map((t) => ({ open_id: t.open_id, display_name: t.display_name || null, scope: t.scope, savedAt: t.savedAt }));
      return { connected: accounts.length > 0, accounts };
    };
    res.json({ sandbox: fmt(await kvGet("tiktok_oauth_sandbox")), production: fmt(await kvGet("tiktok_oauth")) });
    return;
  }
  if (op === "instagram_status" && req.method === "GET") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can view Instagram connection status." }); return; }
    const accounts = Object.values(igAccounts(await kvGet("instagram_oauth"))).map((t) => ({ user_id: t.user_id, username: t.username || null, savedAt: t.savedAt }));
    res.json({ connected: accounts.length > 0, accounts });
    return;
  }
  if (op === "ig_insights" && req.method === "GET") {
    // Live channel analytics for the Content → Analytics tab (owner-only).
    // saved/reach/retention need the insights scope — accounts connected before
    // that scope was added return likes/comments/followers only.
    if (!ownerRole(auth)) { res.status(403).json({ error: "Analytics are only available to the owner." }); return; }
    const accts = Object.values(igAccounts(await kvGet("instagram_oauth")));
    const base = "https://graph.instagram.com/v23.0";
    const out = [];
    for (const t of accts) {
      try {
        const prof = await (await fetch(`${base}/me?fields=username,followers_count,media_count&access_token=${encodeURIComponent(t.access_token)}`)).json();
        const media = await (await fetch(`${base}/me/media?fields=id,caption,media_type,media_product_type,like_count,comments_count,timestamp,permalink&limit=15&access_token=${encodeURIComponent(t.access_token)}`)).json();
        const light = req.query.light === "1"; // brain view: skip per-media insight calls
        // Friendly post kind — what she asked for instead of "feed".
        const kindOf = (m) => m.media_type === "CAROUSEL_ALBUM" ? "Carousel"
          : (m.media_product_type === "REELS" || m.media_type === "VIDEO") ? "Reel"
          : m.media_type === "IMAGE" ? "Static post" : (m.media_product_type || m.media_type || "Post");
        const items = [];
        for (const m of (media.data || []).slice(0, 12)) {
          const fullCaption = m.caption || "";
          const tags = (fullCaption.match(/#[\wÀ-ɏ]+/g) || []);
          const captionNoTags = fullCaption.replace(/#[\wÀ-ɏ]+/g, "").replace(/\s+/g, " ").trim();
          if (light) { items.push({ id: m.id, likes: m.like_count ?? null, comments: m.comments_count ?? null, at: m.timestamp }); continue; }
          let ins = null;
          const fetchIns = async (metrics) => {
            const d = await (await fetch(`${base}/${m.id}/insights?metric=${metrics.join(",")}&access_token=${encodeURIComponent(t.access_token)}`)).json();
            if (d.error) throw new Error(d.error.message || "insights");
            const o = {}; (d.data || []).forEach((x) => { o[x.name] = x.values && x.values[0] ? x.values[0].value : null; });
            return o;
          };
          try {
            const base2 = m.media_type === "VIDEO" || m.media_product_type === "REELS" ? ["saved", "reach", "views", "ig_reels_avg_watch_time"] : ["saved", "reach", "views"];
            try { ins = await fetchIns(base2); }
            catch { ins = await fetchIns(base2.filter((x) => x !== "views")); } // older accounts: no unified views metric
          } catch {}
          items.push({
            id: m.id, kind: kindOf(m), caption: captionNoTags.slice(0, 110), hashtags: tags, hashtagCount: tags.length,
            likes: m.like_count ?? null, comments: m.comments_count ?? null, at: m.timestamp, permalink: m.permalink || null,
            saved: ins ? (ins.saved ?? null) : null, reach: ins ? (ins.reach ?? null) : null, views: ins ? (ins.views ?? null) : null,
            avgWatchSec: ins && ins.ig_reels_avg_watch_time != null ? Math.round(ins.ig_reels_avg_watch_time / 1000) : null,
          });
        }
        out.push({
          username: prof.username || t.username, followers: prof.followers_count ?? null, mediaCount: prof.media_count ?? null,
          insightsAvailable: items.some((i) => i.saved != null || i.reach != null),
          items, error: prof.error ? (prof.error.message || "profile fetch failed").slice(0, 140) : null,
        });
      } catch (e) {
        out.push({ username: t.username, error: String(e).slice(0, 140), items: [] });
      }
    }
    res.json({ accounts: out, tiktok: "pending_review" });
    return;
  }
  if (op === "ig_grid" && req.method === "GET") {
    // The account's real, currently-live Instagram grid — for the Schedule
    // tab's "Live" view (owner-only).
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can view the live grid." }); return; }
    const accts = Object.values(igAccounts(await kvGet("instagram_oauth")));
    const tok = accts.find((t) => (t.username || "").toLowerCase() === (req.query.account || "").toLowerCase()) || accts[0];
    if (!tok) { res.status(400).json({ error: "No connected account." }); return; }
    try {
      const d = await (await fetch(`https://graph.instagram.com/v23.0/me/media?fields=id,media_type,media_product_type,media_url,thumbnail_url,permalink,caption,timestamp&limit=18&access_token=${encodeURIComponent(tok.access_token)}`)).json();
      if (d.error) { res.status(400).json({ error: d.error.message || "media" }); return; }
      res.json({ posts: (d.data || []).map((m) => ({ id: m.id, img: m.media_type === "VIDEO" ? (m.thumbnail_url || m.media_url) : m.media_url, permalink: m.permalink, caption: (m.caption || "").slice(0, 60), at: m.timestamp, kind: m.media_type === "CAROUSEL_ALBUM" ? "Carousel" : (m.media_product_type === "REELS" || m.media_type === "VIDEO") ? "Reel" : "Static" })) });
    } catch (e) { res.status(500).json({ error: String(e).slice(0, 200) }); }
    return;
  }
  if (op === "ig_comments" && req.method === "GET") {
    // Comments on one post, for the Analytics reply dropdown (owner-only).
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can read comments." }); return; }
    const accts = Object.values(igAccounts(await kvGet("instagram_oauth")));
    const tok = accts.find((t) => (t.username || "").toLowerCase() === (req.query.account || "").toLowerCase()) || accts[0];
    if (!tok) { res.status(400).json({ error: "No connected account." }); return; }
    try {
      // `from{id,username}` returns the commenter identity where the platform
      // allows it; `username` is the older/simpler field. Use whichever fills.
      const d = await (await fetch(`https://graph.instagram.com/v23.0/${req.query.media}/comments?fields=id,text,username,from{id,username},timestamp,like_count,replies{id,text,username,from{id,username},timestamp}&access_token=${encodeURIComponent(tok.access_token)}`)).json();
      if (d.error) { res.status(400).json({ error: d.error.message || "comments" }); return; }
      const name = (x) => (x.from && x.from.username) || x.username || null;
      res.json({ comments: (d.data || []).map((cc) => ({ id: cc.id, text: cc.text, username: name(cc), at: cc.timestamp, likes: cc.like_count ?? null, replies: ((cc.replies && cc.replies.data) || []).map((r) => ({ id: r.id, text: r.text, username: name(r), at: r.timestamp })) })) });
    } catch (e) { res.status(500).json({ error: String(e).slice(0, 200) }); }
    return;
  }
  if (op === "ig_reply" && req.method === "POST") {
    // Reply to a comment — posts straight to Instagram (manage_comments scope).
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can reply." }); return; }
    const b = req.body || {};
    if (!b.commentId || !(b.message || "").trim()) { res.status(400).json({ error: "commentId and message are required." }); return; }
    const accts = Object.values(igAccounts(await kvGet("instagram_oauth")));
    const tok = accts.find((t) => (t.username || "").toLowerCase() === (b.account || "").toLowerCase()) || accts[0];
    if (!tok) { res.status(400).json({ error: "No connected account." }); return; }
    try {
      const r = await fetch(`https://graph.instagram.com/v23.0/${b.commentId}/replies`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ message: b.message.trim(), access_token: tok.access_token }),
      });
      const d = await r.json();
      if (!d.id) { res.status(400).json({ error: (d.error && d.error.message) || "reply failed" }); return; }
      res.json({ ok: true, id: d.id });
    } catch (e) { res.status(500).json({ error: String(e).slice(0, 200) }); }
    return;
  }
  if (op === "publish_item" && req.method === "POST") {
    // "Post now" from the Grid drawer — publishes one item immediately.
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can publish posts." }); return; }
    const b = req.body || {};
    if (!(b.feedId || b.boardKey) || !b.cardId) { res.status(400).json({ error: "feedId (grid) or boardKey (boards) plus cardId are required." }); return; }
    try { res.json(await publishDueItems(b.boardKey ? { boardKey: b.boardKey, cardId: b.cardId, account: b.account, noCover: !!b.noCover } : { feedId: b.feedId, cardId: b.cardId })); }
    catch (e) { res.status(500).json({ error: String(e).slice(0, 300) }); }
    return;
  }
  // Re-post: clear the dedupe ledger entry + re-arm a board card so it can post
  // again (e.g. after deleting the old post on Instagram). Owner only.
  if (op === "repost" && req.method === "POST") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const b = req.body || {};
    if (!b.boardKey || !b.cardId) { res.status(400).json({ error: "boardKey + cardId required." }); return; }
    const data = await kvGet("lavalle_data");
    const blob = Array.isArray(data) ? data[0] : data;
    const card = blob && blob.boards && blob.boards[b.boardKey] && (blob.boards[b.boardKey].cards || []).find((x) => x.id === b.cardId);
    if (!card) { res.status(404).json({ error: "card not found" }); return; }
    const ledger = (await kvGet("lavalle_published")) || {};
    delete ledger[`card:${b.boardKey}:${b.cardId}`];
    await kvSet("lavalle_published", ledger);
    card.pub = { ...(card.pub || {}), status: "scheduled", error: null, mediaId: undefined, publishedAt: undefined, containerId: undefined, convId: undefined, mp4Url: undefined };
    card.done = false;
    await kvSet("lavalle_data", Array.isArray(data) ? [blob] : blob);
    res.json({ ok: true });
    return;
  }

  // Resolve the creator @handle behind a TikTok/IG link. Full URLs already
  // carry the handle; short links (tiktok.com/t/…, vm.tiktok.com) get followed
  // server-side to their canonical @handle URL. Best-effort — returns
  // { handle: null } if the platform blocks the fetch. Powers PR/UGC auto-titles.
  if (op === "resolve_handle" && req.method === "POST") {
    const url = String((req.body || {}).url || "").trim();
    const grab = (u) => {
      let m = u.match(/tiktok\.com\/@([A-Za-z0-9._]+)/i);
      if (m) return "@" + m[1];
      // Instagram: only a /@handle or /handle profile path carries a handle.
      // /p/ and /reel/ links are post shortcodes — no handle available.
      m = u.match(/instagram\.com\/@?([A-Za-z0-9._]+)/i);
      if (m && !/^(p|reel|reels|tv|stories|explore|s)$/i.test(m[1])) return "@" + m[1];
      return null;
    };
    if (!/^https?:\/\//i.test(url)) { res.status(400).json({ error: "bad url" }); return; }
    let handle = grab(url);
    if (!handle) {
      try {
        const r = await fetch(url, { redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1" } });
        handle = grab(r.url || "");
      } catch (e) { /* platform blocked the fetch — leave handle null */ }
    }
    res.json({ handle: handle || null });
    return;
  }

  // Text-to-speech for the dashboard "Chief" voice. Returns MP3 from a free
  // neural voice (Amazon Polly via StreamElements) — far better than the Mac
  // voice. Chunks long text at sentence boundaries (the endpoint caps length).
  if (op === "tts" && req.method === "POST") {
    const raw = String((req.body || {}).text || "").replace(/\s+/g, " ").trim();
    if (!raw) { res.status(400).send("no text"); return; }
    const voice = (req.body || {}).lang === "es" ? "Miguel" : "Matthew";
    const chunks = []; let cur = "";
    raw.split(/(?<=[.!?])\s+/).forEach((s) => {
      if ((cur + " " + s).length > 480) { if (cur) chunks.push(cur); cur = s.slice(0, 480); }
      else cur = cur ? cur + " " + s : s;
    });
    if (cur) chunks.push(cur);
    try {
      const bufs = [];
      for (const ch of chunks.slice(0, 10)) {
        const r = await fetch("https://api.streamelements.com/kappa/v2/speech?voice=" + voice + "&text=" + encodeURIComponent(ch));
        if (!r.ok) throw new Error("tts upstream " + r.status);
        bufs.push(Buffer.from(await r.arrayBuffer()));
      }
      res.setHeader("Content-Type", "audio/mpeg");
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.send(Buffer.concat(bufs));
    } catch (e) { res.status(502).send("tts_failed"); }
    return;
  }

  // Send a UGC outreach email from info@lavallehaus.com with the brand-brief PDF
  // attached. Owner-only. Requires RESEND_API_KEY and a verified sender/domain —
  // until info@lavallehaus.com is verified in Resend this returns a clear error.
  if (op === "send_outreach_email" && req.method === "POST") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const b = req.body || {};
    const to = String(b.to || "").trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(to)) { res.status(400).json({ error: "A valid creator email is required." }); return; }
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) { res.status(400).json({ error: "RESEND_API_KEY is not set in Vercel." }); return; }
    const from = process.env.OUTREACH_FROM || "Lavalle Haus <info@lavallehaus.com>";
    const subject = String(b.subject || "Lavalle Haus — Collaboration Details").slice(0, 200);
    const bodyText = String(b.body || "");
    const html = "<div style=\"font-family:Georgia,serif;font-size:15px;line-height:1.6;color:#2b2a28;white-space:pre-wrap\">" +
      bodyText.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;") + "</div>";
    const attachments = [{ filename: "Lavalle Haus — Creator Brief.pdf", path: "https://lavalle-haus-os.vercel.app/lavalle-haus-ugc-brief.pdf" }];
    try {
      const id = await sendResendEmail({ apiKey, from, to, subject, html, attachments });
      res.json({ ok: true, id });
    } catch (e) {
      res.status(400).json({ error: String(e.message || e).slice(0, 240) });
    }
    return;
  }
  if (op === "tiktok_revoke" && req.method === "POST") {
    // Disconnect: revoke the grant with TikTok and clear the stored token.
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can disconnect TikTok." }); return; }
    const b = req.body || {};
    const sb = !b.production;
    const kvKey = sb ? "tiktok_oauth_sandbox" : "tiktok_oauth";
    const map = tiktokAccounts(await kvGet(kvKey));
    for (const t of Object.values(map)) {
      if (b.open_id && t.open_id !== b.open_id) continue; // no open_id = disconnect all
      await fetch("https://open.tiktokapis.com/v2/oauth/revoke/", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_key: (sb ? process.env.TIKTOK_SANDBOX_KEY : process.env.TIKTOK_CLIENT_KEY) || "",
          client_secret: (sb ? process.env.TIKTOK_SANDBOX_SECRET : process.env.TIKTOK_CLIENT_SECRET) || "",
          token: t.access_token,
        }),
      }).catch(() => {});
      delete map[t.open_id];
    }
    await kvSet(kvKey, map);
    res.json({ ok: true });
    return;
  }
  if (op === "tiktok_test_post" && req.method === "POST") {
    // Sends a draft to the sandbox account's TikTok inbox via the Content
    // Posting API (video.upload scope) — used for the app-review demo.
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can post to TikTok." }); return; }
    const b = req.body || {};
    const accts = Object.values(tiktokAccounts(await kvGet("tiktok_oauth_sandbox")));
    const tok = b.open_id ? accts.find((t) => t.open_id === b.open_id) : accts[0];
    if (!tok) { res.status(400).json({ error: "No sandbox token yet — run /api/tiktok-auth?sandbox=1 first." }); return; }
    if (b.check) {
      const r = await fetch("https://open.tiktokapis.com/v2/post/publish/status/fetch/", {
        method: "POST",
        headers: { Authorization: "Bearer " + tok.access_token, "Content-Type": "application/json" },
        body: JSON.stringify({ publish_id: b.check }),
      });
      res.status(r.status).json(await r.json());
      return;
    }
    // FILE_UPLOAD (not PULL_FROM_URL): the sandbox app has no verified URL
    // properties of its own, so we stream the bytes up ourselves.
    const vid = await fetch(b.video_url || "https://lavalle-haus-os.vercel.app/tiktok-sample.mp4");
    if (!vid.ok) { res.status(400).json({ error: "Could not fetch the sample video (" + vid.status + ")." }); return; }
    const buf = Buffer.from(await vid.arrayBuffer());
    const init = await fetch("https://open.tiktokapis.com/v2/post/publish/inbox/video/init/", {
      method: "POST",
      headers: { Authorization: "Bearer " + tok.access_token, "Content-Type": "application/json" },
      body: JSON.stringify({ source_info: { source: "FILE_UPLOAD", video_size: buf.length, chunk_size: buf.length, total_chunk_count: 1 } }),
    });
    const initD = await init.json();
    const uploadUrl = initD.data && initD.data.upload_url;
    if (!uploadUrl) { res.status(init.status).json(initD); return; }
    const put = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": "video/mp4", "Content-Range": "bytes 0-" + (buf.length - 1) + "/" + buf.length },
      body: buf,
    });
    res.json({ data: { publish_id: initD.data.publish_id, upload_status: put.status } });
    return;
  }

  // ── Team access (owner-only ops) ─────────────────────────────────────────────
  if (op === "invite" || op === "reset" || op === "revoke" || op === "users" || op === "set_pages" || op === "set_role" || op === "set_password") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Only the owner can manage team access." }); return; }
    const users = (await kvGet("lavalle_users")) || [];

    if (req.method === "GET" && op === "users") {
      res.json({ users: users.map((u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, invitedAt: u.invitedAt || null, acceptedAt: u.acceptedAt || null, pages: u.pages || null, denySegs: u.denySegs || null, revoked: !!u.revoked, inviteExpired: !!(u.inviteToken && u.inviteExp && Date.now() > u.inviteExp) })) });
      return;
    }

    if (req.method === "POST" && op === "invite") {
      const b = req.body || {};
      const name = (b.name || "").trim();
      const email = (b.email || "").trim().toLowerCase();
      const role = ["Owner / Admin", "Manager", "Team Member", "Viewer"].includes(b.role) ? b.role : "Team Member";
      if (!name || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { res.status(400).json({ error: "A name and a valid email are required." }); return; }
      let u = users.find((x) => (x.email || "").toLowerCase() === email);
      if (!u) { u = { id: "usr_" + randomBytes(8).toString("hex") }; users.push(u); }
      u.name = name; u.email = email; u.role = role;
      if (b.pages !== undefined) u.pages = cleanPages(b.pages);
      u.revoked = false;
      u.inviteToken = randomBytes(24).toString("hex");
      u.inviteExp = Date.now() + 14 * 86400000;
      u.invitedAt = new Date().toISOString();
      await kvSet("lavalle_users", users);
      const host = req.headers["x-forwarded-host"] || req.headers.host || "";
      const link = "https://" + host + "/?invite=" + u.inviteToken;
      let sent = false, sendError = null;
      const apiKey = process.env.RESEND_API_KEY;
      if (apiKey) {
        const from = process.env.RESEND_FROM || "Lavalle Haus OS <onboarding@resend.dev>";
        const html =
          '<div style="font-family:Georgia,serif;color:#1a1714;max-width:560px">' +
            '<p style="font-size:11px;letter-spacing:2px;color:#a07848;text-transform:uppercase">Lavalle Haus OS</p>' +
            '<h2 style="font-weight:400;margin:6px 0">You&rsquo;re invited, ' + name.replace(/[&<>"]/g, "") + '.</h2>' +
            '<p style="line-height:1.6">You now have your own access to the Lavalle Haus operating system as <b>' + role + '</b>. Open the private link below and choose your password &mdash; the link is yours alone and expires in 14 days.</p>' +
            '<p style="margin:22px 0"><a href="' + link + '" style="background:#1a1714;color:#ffffff;text-decoration:none;padding:12px 26px;font-size:12px;letter-spacing:2px;text-transform:uppercase">Set your password</a></p>' +
            '<p style="font-size:12px;color:#8c7d6b;line-height:1.5">If the button doesn&rsquo;t work, copy this link:<br/>' + link + '</p>' +
            '<hr style="border:none;border-top:1px solid #c8c2b8;margin:14px 0"/>' +
            '<p style="font-size:12px;color:#8c7d6b">Sent from Lavalle Haus OS</p>' +
          '</div>';
        try { await sendResendEmail({ apiKey, from, to: email, subject: "Your access to Lavalle Haus OS", html }); sent = true; }
        catch (e) { sendError = String(e).slice(0, 200); }
      } else { sendError = "RESEND_API_KEY not set"; }
      res.json({ ok: true, sent, sendError, link, user: { id: u.id, name, email, role } });
      return;
    }

    // Password reset for an already-active member — re-issues a fresh
    // set-password link (their old password keeps working until they pick a
    // new one). No new account is created; acceptedAt stays.
    if (req.method === "POST" && op === "reset") {
      const u = users.find((x) => x.id === (req.body || {}).id);
      if (!u) { res.status(404).json({ error: "No such member." }); return; }
      if (u.revoked) { res.status(400).json({ error: "That member's access is revoked — re-invite them instead." }); return; }
      u.inviteToken = randomBytes(24).toString("hex");
      u.inviteExp = Date.now() + 14 * 86400000;
      await kvSet("lavalle_users", users);
      const host = req.headers["x-forwarded-host"] || req.headers.host || "";
      const link = "https://" + host + "/?invite=" + u.inviteToken;
      let sent = false, sendError = null;
      const apiKey = process.env.RESEND_API_KEY;
      if (apiKey && u.email) {
        const from = process.env.RESEND_FROM || "Lavalle Haus OS <onboarding@resend.dev>";
        const html =
          '<div style="font-family:Georgia,serif;color:#1a1714;max-width:560px">' +
            '<p style="font-size:11px;letter-spacing:2px;color:#a07848;text-transform:uppercase">Lavalle Haus OS</p>' +
            '<h2 style="font-weight:400;margin:6px 0">Reset your password, ' + (u.name || "").replace(/[&<>"]/g, "") + '.</h2>' +
            '<p style="line-height:1.6">Use the private link below to choose a new password for your Lavalle Haus OS login. It&rsquo;s yours alone and expires in 14 days. Your current password keeps working until you set a new one.</p>' +
            '<p style="margin:22px 0"><a href="' + link + '" style="background:#1a1714;color:#ffffff;text-decoration:none;padding:12px 26px;font-size:12px;letter-spacing:2px;text-transform:uppercase">Set a new password</a></p>' +
            '<p style="font-size:12px;color:#8c7d6b;line-height:1.5">If the button doesn&rsquo;t work, copy this link:<br/>' + link + '</p>' +
            '<hr style="border:none;border-top:1px solid #c8c2b8;margin:14px 0"/>' +
            '<p style="font-size:12px;color:#8c7d6b">If you didn&rsquo;t ask for this, you can ignore it &mdash; nothing changes until the link is used.</p>' +
          '</div>';
        try { await sendResendEmail({ apiKey, from, to: u.email, subject: "Reset your Lavalle Haus OS password", html }); sent = true; }
        catch (e) { sendError = String(e).slice(0, 200); }
      } else { sendError = u.email ? "RESEND_API_KEY not set" : "This member has no email on the roster."; }
      res.json({ ok: true, sent, sendError, link });
      return;
    }

    // Role edits on the roster reach the live login (getAuth reads the store
    // per request, so this applies on the member's next page load).
    if (req.method === "POST" && op === "set_role") {
      const b = req.body || {};
      const u = users.find((x) => x.id === b.id);
      if (!u) { res.status(404).json({ error: "No such user." }); return; }
      if (!["Owner / Admin", "Manager", "Team Member", "Viewer"].includes(b.role)) { res.status(400).json({ error: "Unknown role." }); return; }
      u.role = b.role;
      await kvSet("lavalle_users", users);
      res.json({ ok: true });
      return;
    }

    // Per-person pages: exactly these tabs for this user; null = role default.
    if (req.method === "POST" && op === "set_pages") {
      const b = req.body || {};
      const u = users.find((x) => x.id === b.id);
      if (!u) { res.status(404).json({ error: "No such user." }); return; }
      u.pages = cleanPages(b.pages);
      // Sub-tab denials ("content:pr") — a page grant can still hide segments.
      if (b.denySegs !== undefined) {
        u.denySegs = Array.isArray(b.denySegs)
          ? b.denySegs.map((x) => String(x).toLowerCase().replace(/[^a-z0-9:_-]/g, "")).filter(Boolean).slice(0, 40)
          : null;
        if (u.denySegs && !u.denySegs.length) u.denySegs = null;
      }
      await kvSet("lavalle_users", users);
      res.json({ ok: true, pages: u.pages, denySegs: u.denySegs || null });
      return;
    }

    // Owner sets a member's password directly (no email round-trip): used when
    // Kiabeth hands someone their login herself. Clears any pending invite link.
    if (req.method === "POST" && op === "set_password") {
      const b = req.body || {};
      const u = users.find((x) => x.id === b.id);
      if (!u) { res.status(404).json({ error: "No such member." }); return; }
      const pw = String(b.password || "");
      if (pw.length < 8) { res.status(400).json({ error: "Password must be at least 8 characters." }); return; }
      u.salt = randomBytes(16).toString("hex");
      u.hash = hashPassword(pw, u.salt);
      u.revoked = false; u.inviteToken = null; u.inviteExp = null;
      if (!u.acceptedAt) u.acceptedAt = new Date().toISOString();
      await kvSet("lavalle_users", users);
      res.json({ ok: true, email: u.email });
      return;
    }

    if (req.method === "POST" && op === "revoke") {
      const id = (req.body || {}).id;
      const u = users.find((x) => x.id === id);
      if (!u) { res.status(404).json({ error: "No such user." }); return; }
      u.revoked = true; u.hash = null; u.salt = null; u.inviteToken = null; u.inviteExp = null;
      await kvSet("lavalle_users", users);
      res.json({ ok: true });
      return;
    }
  }

  // ── Drive folder listing (Grid planner sync) ────────────────────────────────
  // Lists image files in a Drive folder using the stored Google OAuth token.
  // Needs the drive.readonly scope — if Google was connected before that scope
  // was added, the query legally succeeds but only sees app-created files, so
  // the UI treats an empty result as "reconnect Google".
  // Find folders/files by name — the Drive tree is deep and hand-walking it
  // by parent id is hopeless for tasks like "the Loft folder for The Fold".
  if (op === "drive_search" && req.method === "POST") {
    const auth0b = await getAuthEarly(req);
    if (!ownerRole(auth0b)) { res.status(403).json({ error: "Owner only." }); return; }
    const name = String((req.body || {}).name || "").replace(/'/g, "");
    if (!name) { res.status(400).json({ error: "name required" }); return; }
    const gt = await googleToken();
    if (!gt) { res.status(400).json({ error: "google_not_connected" }); return; }
    const q = encodeURIComponent("name contains '" + name + "' and trashed = " + ((req.body || {}).trashed ? "true" : "false"));
    const fr = await (await fetch("https://www.googleapis.com/drive/v3/files?q=" + q + "&fields=files(id,name,mimeType,parents,modifiedTime,trashed)&pageSize=50&supportsAllDrives=true&includeItemsFromAllDrives=true", { headers: { Authorization: "Bearer " + gt } })).json();
    res.json({ files: fr.files || [] });
    return;
  }
  if (op === "drive_list" && req.method === "POST") {
    const folderId = ((req.body || {}).folderId || "").replace(/[^a-zA-Z0-9_-]/g, "");
    if (!folderId) { res.status(400).json({ error: "No folder id." }); return; }
    const gstate = (await kvGet("google_oauth")) || {};
    if (!gstate.refresh_token) { res.status(400).json({ error: "google_not_connected" }); return; }
    try {
      const tr = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID || "", client_secret: process.env.GOOGLE_CLIENT_SECRET || "", refresh_token: gstate.refresh_token, grant_type: "refresh_token" }),
      });
      const td = await tr.json();
      if (!td.access_token) { res.status(400).json({ error: "google_token_failed" }); return; }
      const q = encodeURIComponent(`'${folderId}' in parents and trashed = false`);
      const fr = await fetch(`https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,mimeType)&pageSize=200&supportsAllDrives=true&includeItemsFromAllDrives=true`, { headers: { Authorization: "Bearer " + td.access_token } });
      const fd = await fr.json();
      if (!fr.ok) { res.status(400).json({ error: (fd.error && fd.error.message) || "drive_error" }); return; }
      const wantAll = !!(req.body || {}).all; // asset linking needs folders + videos too
      const files = (fd.files || [])
        .filter((f) => wantAll || (f.mimeType || "").startsWith("image/"))
        .map((f) => ({ id: f.id, name: f.name, folder: (f.mimeType || "") === "application/vnd.google-apps.folder", mime: f.mimeType || null }));
      res.json({ files });
    } catch (e) {
      res.status(500).json({ error: String(e).slice(0, 200) });
    }
    return;
  }

  // ── Sync covers from Drive (owner-only) ───────────────────────────────────
  // For each month-named column on a brand board, pull that month's subfolder
  // from the brand's "Cover Photos" root and set each "Post N" card's cover to
  // the matching numbered file (1–21). Re-runnable: drop a new cover in the
  // folder, hit sync, and it lands on the right card. Also refreshes the
  // Schedule grid feed for that account.
  if (op === "sync_covers" && req.method === "POST") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const boardKey = String((req.body || {}).boardKey || "");
    const data = await kvGet("lavalle_data");
    const blob = Array.isArray(data) ? data[0] : data;
    const board = blob && blob.boards && blob.boards[boardKey];
    if (!board) { res.status(404).json({ error: "No such board." }); return; }
    const root = board.coverPhotosFolder || COVER_ROOTS[boardKey];
    if (!root) { res.status(400).json({ error: "No Cover Photos folder is set for this board yet." }); return; }
    const token = await googleToken();
    if (!token) { res.status(400).json({ error: "google_not_connected" }); return; }
    try {
      const monthLists = (board.lists || []).filter((l) => MONTH_RX.test(String(l.name || "").trim()));
      if (!monthLists.length) { res.status(400).json({ error: "This board has no month-named columns to sync." }); return; }
      const rootChildren = await driveListFolder(root, token);
      const report = [];
      for (const list of monthLists) {
        const mname = String(list.name).trim().toLowerCase();
        const sub = rootChildren.find((f) => f.folder && f.name.trim().toLowerCase() === mname);
        if (!sub) { report.push({ month: list.name, status: "no folder in Drive" }); continue; }
        const files = await driveListFolder(sub.id, token);
        const byN = {};
        files.filter((f) => !f.folder).forEach((f) => { const mm = /^(\d+)\b/.exec(f.name); if (mm) byN[+mm[1]] = f.id; });
        const cards = (board.cards || []).filter((c) => c.listId === list.id);
        let covered = 0;
        for (const c of cards) {
          const mm = /post\s*(\d+)/i.exec(c.name || "");
          if (!mm) continue;
          const n = +mm[1];
          if (byN[n]) {
            c.cover = "/api/data?op=drive_img&id=" + byN[n];
            // Also set the "Open cover photo in Drive" button's target so assets
            // are one tap away (alongside the reel/carousel button from Link assets).
            c.coverUrl = "https://drive.google.com/file/d/" + byN[n] + "/view";
            covered++;
          }
        }
        report.push({ month: list.name, files: Object.keys(byN).length, covered });
      }
      await kvSet("lavalle_data", Array.isArray(data) ? [blob] : blob);
      res.json({ report });
    } catch (e) {
      res.status(500).json({ error: String(e).slice(0, 200) });
    }
    return;
  }

  // ── Drive write ops (owner-only) — build the numbered cover folders without
  // 40 manual copy/rename clicks. drive.readonly reads the source, drive.file
  // owns the copies + the new folder, so files.copy / files.create both work.
  if (op === "drive_meta" || op === "drive_shortcut" || op === "drive_move" || op === "drive_mkdir" || op === "drive_copy" || op === "drive_upload_url" || op === "drive_trash" || op === "drive_rename" || op === "drive_upload_session" || op === "drive_revisions" || op === "drive_access_token") {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Owner only." }); return; }
    const gstate = (await kvGet("google_oauth")) || {};
    if (!gstate.refresh_token) { res.status(400).json({ error: "google_not_connected" }); return; }
    try {
      const tr = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ client_id: process.env.GOOGLE_CLIENT_ID || "", client_secret: process.env.GOOGLE_CLIENT_SECRET || "", refresh_token: gstate.refresh_token, grant_type: "refresh_token" }),
      });
      const td = await tr.json();
      if (!td.access_token) { res.status(400).json({ error: "google_token_failed" }); return; }
      const AUTH = { Authorization: "Bearer " + td.access_token };
      const b = req.body || {};
      // short-lived Drive token for the owner's own tooling (expires ~1h)
      if (op === "drive_access_token") { res.json({ token: td.access_token, expires_in: td.expires_in }); return; }
      if (op === "drive_meta") {
        const id = (b.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?fields=id,name,parents,mimeType,thumbnailLink&supportsAllDrives=true`, { headers: AUTH });
        const d = await r.json();
        if (!r.ok) { res.status(400).json({ error: (d.error && d.error.message) || "drive_error" }); return; }
        res.json(d); return;
      }
      if (op === "drive_shortcut") {
        const target = (b.targetId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const parent = (b.parentId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const nameSc = String(b.name || "").slice(0, 120);
        if (!target || !parent) { res.status(400).json({ error: "targetId and parentId required." }); return; }
        const rC = await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,mimeType", {
          method: "POST", headers: { ...AUTH, "Content-Type": "application/json" },
          body: JSON.stringify({ name: nameSc || undefined, mimeType: "application/vnd.google-apps.shortcut", parents: [parent], shortcutDetails: { targetId: target } }),
        });
        const dC = await rC.json();
        if (!rC.ok) { res.status(400).json({ error: (dC.error && dC.error.message) || "drive_error" }); return; }
        res.json(dC); return;
      }
      if (op === "drive_move") {
        const idM = (b.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const toM = (b.parentId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        if (!idM || !toM) { res.status(400).json({ error: "id and parentId required." }); return; }
        const mM = await (await fetch(`https://www.googleapis.com/drive/v3/files/${idM}?fields=parents&supportsAllDrives=true`, { headers: AUTH })).json();
        const fromM = (mM.parents || []).join(",");
        const rM = await fetch(`https://www.googleapis.com/drive/v3/files/${idM}?addParents=${toM}${fromM ? "&removeParents=" + fromM : ""}&supportsAllDrives=true&fields=id,name,parents`, { method: "PATCH", headers: { ...AUTH, "Content-Type": "application/json" }, body: "{}" });
        const dM = await rM.json();
        if (!rM.ok) { res.status(400).json({ error: (dM.error && dM.error.message) || "drive_error" }); return; }
        res.json(dM); return;
      }
      if (op === "drive_revisions") {
        // List a Drive file's revisions, or fetch one as base64 — built Aug 26
        // to recover Monday-evening Strategy Outline builds (Drive keeps binary
        // revisions ~30 days; the outline prints every post's caption).
        const id = (b.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
        if (!id) { res.status(400).json({ error: "id required" }); return; }
        if (b.rev) {
          const rev = String(b.rev).replace(/[^a-zA-Z0-9_-]/g, "");
          if (b.export) {
            // native Google Docs have no binary revision media — the legacy
            // export endpoint is the only per-revision text path
            const rX = await fetch(`https://docs.google.com/feeds/download/documents/export/Export?id=${id}&revision=${rev}&exportFormat=` + (b.export === true ? "txt" : String(b.export).replace(/[^a-z]/g, "")), { headers: AUTH });
            if (!rX.ok) { res.status(400).json({ error: "revision export failed: " + rX.status }); return; }
            const bufX = Buffer.from(await rX.arrayBuffer());
            res.json({ ok: true, b64: bufX.toString("base64"), bytes: bufX.length });
            return;
          }
          const rR = await fetch(`https://www.googleapis.com/drive/v3/files/${id}/revisions/${rev}?alt=media`, { headers: AUTH });
          if (!rR.ok) { res.status(400).json({ error: "revision fetch failed: " + rR.status }); return; }
          const buf = Buffer.from(await rR.arrayBuffer());
          res.json({ ok: true, b64: buf.toString("base64"), bytes: buf.length });
          return;
        }
        // paginate to the END — Drive lists oldest-first and the Sep 7 recovery
        // needed revisions past the first 100
        let allRevs = [], pt = "";
        for (let i = 0; i < 10; i++) {
          const rL = await fetch(`https://www.googleapis.com/drive/v3/files/${id}/revisions?fields=nextPageToken,revisions(id,modifiedTime,originalFilename,size)&pageSize=200${pt ? "&pageToken=" + encodeURIComponent(pt) : ""}`, { headers: AUTH });
          const dL = await rL.json();
          if (!rL.ok) { res.status(400).json({ error: (dL.error && dL.error.message) || "drive_error" }); return; }
          allRevs = allRevs.concat(dL.revisions || []);
          if (!dL.nextPageToken) break;
          pt = dL.nextPageToken;
        }
        res.json({ revisions: allRevs }); return;
      }
      if (op === "drive_mkdir") {
        const name = String(b.name || "").slice(0, 120);
        const parent = (b.parentId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const r = await fetch("https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,parents", {
          method: "POST", headers: { ...AUTH, "Content-Type": "application/json" },
          body: JSON.stringify({ name, mimeType: "application/vnd.google-apps.folder", parents: parent ? [parent] : undefined }),
        });
        const d = await r.json();
        if (!r.ok) { res.status(400).json({ error: (d.error && d.error.message) || "drive_error", detail: d.error }); return; }
        res.json(d); return;
      }
      if (op === "drive_rename") {
        // Rename and/or move a file. Move (addParents/removeParents) lets us pull
        // the numbered grid images into a clean folder as 1-9 without colliding
        // with the source archive's own 1-N.
        const id = (b.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const qs = [];
        if (b.parentAdd) qs.push("addParents=" + (b.parentAdd || "").replace(/[^a-zA-Z0-9_-]/g, ""));
        if (b.parentRemove) qs.push("removeParents=" + (b.parentRemove || "").replace(/[^a-zA-Z0-9_-]/g, ""));
        qs.push("supportsAllDrives=true", "fields=id,name,parents");
        const body = {};
        if (b.name != null) body.name = String(b.name).slice(0, 120);
        const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?${qs.join("&")}`, {
          method: "PATCH", headers: { ...AUTH, "Content-Type": "application/json" }, body: JSON.stringify(body),
        });
        const d = await r.json();
        if (!r.ok) { res.status(400).json({ error: (d.error && d.error.message) || "drive_error", detail: d.error }); return; }
        res.json(d); return;
      }
      if (op === "drive_trash") {
        const id = (b.id || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const r = await fetch(`https://www.googleapis.com/drive/v3/files/${id}?supportsAllDrives=true&fields=id,name,trashed`, {
          method: "PATCH", headers: { ...AUTH, "Content-Type": "application/json" },
          body: JSON.stringify({ trashed: true }),
        });
        const d = await r.json();
        if (!r.ok) { res.status(400).json({ error: (d.error && d.error.message) || "drive_error", detail: d.error }); return; }
        res.json(d); return;
      }
      if (op === "drive_copy") {
        const src = (b.sourceId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const parent = (b.parentId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const name = String(b.name || "").slice(0, 120);
        const r = await fetch(`https://www.googleapis.com/drive/v3/files/${src}/copy?supportsAllDrives=true&fields=id,name,parents`, {
          method: "POST", headers: { ...AUTH, "Content-Type": "application/json" },
          body: JSON.stringify({ name, parents: parent ? [parent] : undefined }),
        });
        const d = await r.json();
        if (!r.ok) { res.status(400).json({ error: (d.error && d.error.message) || "drive_error", detail: d.error }); return; }
        res.json(d); return;
      }
      if (op === "drive_upload_session") {
        // Mint a Google resumable-upload session: the returned session URI
        // accepts the file bytes WITHOUT auth, so large local files (Playbook
        // reels) can be PUT straight from the laptop into Drive.
        const nameS = String(b.name || "upload.bin").slice(0, 120);
        const parentS = (b.parentId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const rS = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true", {
          method: "POST", headers: { ...AUTH, "Content-Type": "application/json", "X-Upload-Content-Type": b.mime || "video/mp4" },
          body: JSON.stringify({ name: nameS, parents: parentS ? [parentS] : undefined }),
        });
        if (!rS.ok) { res.status(400).json({ error: "session " + rS.status, detail: (await rS.text()).slice(0, 200) }); return; }
        res.json({ ok: true, sessionUrl: rS.headers.get("location") });
        return;
      }
      if (op === "drive_upload_url") {
        // Fetch an image by URL (e.g. a live IG grid image — an already-edited,
        // logo-overlaid crop) and store a durable copy in Drive, numbered by grid
        // position. Lets us persist covers that only exist as posted edits.
        const url = String(b.url || "");
        const parent = (b.parentId || "").replace(/[^a-zA-Z0-9_-]/g, "");
        const name = String(b.name || "cover.jpg").slice(0, 120);
        let ct, buf;
        if (b.dataB64) { // inline bytes (e.g. a built spreadsheet) instead of a fetchable URL
          buf = Buffer.from(String(b.dataB64), "base64");
          ct = String(b.contentType || "application/octet-stream");
        } else {
          if (!/^https?:\/\//.test(url)) { res.status(400).json({ error: "bad url" }); return; }
          const ir = await fetch(url);
          if (!ir.ok) { res.status(400).json({ error: "fetch_image_failed " + ir.status }); return; }
          ct = ir.headers.get("content-type") || "image/jpeg";
          buf = Buffer.from(await ir.arrayBuffer());
        }
        const boundary = "lhb" + buf.length.toString(36);
        // b.googleType (e.g. application/vnd.google-apps.spreadsheet) makes
        // Drive CONVERT the upload into a native Google file
        const meta = JSON.stringify(b.fileId ? {} : { name, parents: parent ? [parent] : undefined, mimeType: b.googleType ? String(b.googleType) : undefined });
        const pre = `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${ct}\r\n\r\n`;
        const body = Buffer.concat([Buffer.from(pre, "utf8"), buf, Buffer.from(`\r\n--${boundary}--`, "utf8")]);
        // b.fileId → replace that file's CONTENT in place (same id, same links)
        const upUrl = b.fileId
          ? "https://www.googleapis.com/upload/drive/v3/files/" + String(b.fileId).replace(/[^a-zA-Z0-9_-]/g, "") + "?uploadType=multipart&supportsAllDrives=true&fields=id,name,md5Checksum,size"
          : "https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&supportsAllDrives=true&fields=id,name";
        const r = await fetch(upUrl, {
          method: b.fileId ? "PATCH" : "POST", headers: { ...AUTH, "Content-Type": `multipart/related; boundary=${boundary}` }, body,
        });
        const d = await r.json();
        if (!r.ok) { res.status(400).json({ error: (d.error && d.error.message) || "upload_error", detail: d.error }); return; }
        res.json(d); return;
      }
    } catch (e) {
      res.status(500).json({ error: String(e).slice(0, 200) });
    }
    return;
  }

  // ── Plaid ops (bank balances → cash runway) — owner-only financials ─────────
  if (PLAID_OPS.includes(op)) {
    if (!ownerRole(auth)) { res.status(403).json({ error: "Bank data is only available to the owner." }); return; }
    if (!PLAID_CLIENT_ID || !PLAID_SECRET) {
      res.status(400).json({ error: "Plaid credentials not set in Vercel (PLAID_CLIENT_ID, PLAID_SECRET)." });
      return;
    }
    try {
      if (op === "link_token") {
        const body = {
          user: { client_user_id: "lavalle-haus" },
          client_name: "Lavalle Haus OS",
          products: ["transactions"],
          country_codes: ["US"],
          language: "en",
        };
        if (PLAID_REDIRECT_URI) body.redirect_uri = PLAID_REDIRECT_URI;
        const d = await plaid("/link/token/create", body);
        res.status(200).json({ link_token: d.link_token });
        return;
      }
      if (op === "exchange") {
        const { public_token, institution } = req.body || {};
        if (!public_token) { res.status(400).json({ error: "Missing public_token" }); return; }
        const d = await plaid("/item/public_token/exchange", { public_token });
        const items = (await kvGet("plaid_items")) || [];
        if (!items.some((x) => x.item_id === d.item_id)) {
          items.push({ item_id: d.item_id, access_token: d.access_token, institution: institution || "Bank", addedAt: new Date().toISOString() });
        }
        await kvSet("plaid_items", items.slice(-10));
        res.status(200).json({ ok: true, item_id: d.item_id });
        return;
      }
      if (op === "balances") {
        const items = (await kvGet("plaid_items")) || [];
        const accounts = [];
        let totalCash = 0;
        for (const it of items) {
          try {
            const d = await plaid("/accounts/balance/get", { access_token: it.access_token });
            for (const a of d.accounts || []) {
              const bal = (a.balances && (a.balances.available != null ? a.balances.available : a.balances.current)) || 0;
              if (a.type === "depository") totalCash += Number(bal) || 0;
              accounts.push({
                item_id: it.item_id, institution: it.institution,
                name: a.name, mask: a.mask || null, type: a.type, subtype: a.subtype,
                available: a.balances ? a.balances.available : null,
                current: a.balances ? a.balances.current : null,
                currency: a.balances ? a.balances.iso_currency_code : "USD",
              });
            }
          } catch (e) {
            accounts.push({ item_id: it.item_id, institution: it.institution, error: String(e).slice(0, 160) });
          }
        }
        res.status(200).json({ connected: items.length > 0, accounts, totalCash, updatedAt: new Date().toISOString() });
        return;
      }
      if (op === "transactions") {
        const items = (await kvGet("plaid_items")) || [];
        if (!items.length) { res.status(200).json({ connected: false, transactions: [] }); return; }
        const all = [];
        for (const it of items) {
          try {
            let cursor = null, has_more = true, pages = 0;
            while (has_more && pages < 5) {
              const d = await plaid("/transactions/sync", { access_token: it.access_token, cursor: cursor || undefined, count: 100 });
              (d.added || []).forEach((t) => all.push(t));
              cursor = d.next_cursor; has_more = d.has_more; pages += 1;
            }
          } catch (e) {
            if (String(e).indexOf("PRODUCT_NOT_READY") >= 0) { res.status(200).json({ connected: true, pending: true, message: "Your bank is still preparing transactions. Try again in a minute." }); return; }
          }
        }
        const mapped = all.map((t) => ({
          id: "plaid_" + t.transaction_id,
          date: t.date,
          description: t.name || "",
          merchant: t.merchant_name || t.name || "",
          amount: Math.abs(Number(t.amount) || 0),
          type: (Number(t.amount) || 0) >= 0 ? "expense" : "income",
          plaidCategory: (t.personal_finance_category && t.personal_finance_category.primary) || "",
        })).sort((a, b) => (a.date < b.date ? 1 : -1)).slice(0, 200);
        res.status(200).json({ connected: true, transactions: mapped, count: mapped.length });
        return;
      }
      if (op === "items") {
        const items = (await kvGet("plaid_items")) || [];
        res.status(200).json({ items: items.map((i) => ({ item_id: i.item_id, institution: i.institution, addedAt: i.addedAt })) });
        return;
      }
      if (op === "remove") {
        const { item_id } = req.body || {};
        const items = (await kvGet("plaid_items")) || [];
        const it = items.find((x) => x.item_id === item_id);
        if (it) { try { await plaid("/item/remove", { access_token: it.access_token }); } catch (e) { /* drop locally anyway */ } }
        await kvSet("plaid_items", items.filter((x) => x.item_id !== item_id));
        res.status(200).json({ ok: true });
        return;
      }
    } catch (e) {
      res.status(500).json({ error: String(e).slice(0, 400) });
    }
    return;
  }

  // ── Email notify (Resend) — sends an action-item notification to an assignee ──
  if (op === "notify" && req.method === "POST") {
    const apiKey = process.env.RESEND_API_KEY;
    if (!apiKey) { res.status(400).json({ error: "RESEND_API_KEY is not set in Vercel (Project Settings -> Environment Variables)." }); return; }
    const b = req.body || {};
    if (!b.to) { res.status(400).json({ error: "No recipient email." }); return; }
    const esc = (x) => String(x == null ? "" : x).replace(/[&<>"]/g, (m) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[m]));
    const from = process.env.RESEND_FROM || "Lavalle Haus OS <onboarding@resend.dev>";
    const sev = String(b.severity || "").toUpperCase();
    const subject = b.subject || ("Action item: " + (b.itemTitle || ""));
    const html =
      '<div style="font-family:Georgia,serif;color:#1a1714;max-width:560px">' +
        '<p style="font-size:11px;letter-spacing:2px;color:#a07848;text-transform:uppercase">Lavalle Haus OS &middot; Action Item</p>' +
        '<h2 style="font-weight:400;margin:6px 0">' + esc(b.itemTitle) + '</h2>' +
        (b.itemDetail ? '<p style="line-height:1.5">' + esc(b.itemDetail) + '</p>' : '') +
        (b.productName ? '<p style="color:#8c7d6b;margin:4px 0"><b>Product:</b> ' + esc(b.productName) + '</p>' : '') +
        (sev ? '<p style="color:#8c7d6b;margin:4px 0"><b>Urgency:</b> ' + sev + '</p>' : '') +
        (b.assignedBy ? '<p style="color:#8c7d6b;margin:4px 0">Assigned by ' + esc(b.assignedBy) + '</p>' : '') +
        '<hr style="border:none;border-top:1px solid #c8c2b8;margin:14px 0"/>' +
        '<p style="font-size:12px;color:#8c7d6b">Sent from Lavalle Haus OS</p>' +
      '</div>';
    try {
      const r = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: { Authorization: "Bearer " + apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ from, to: [b.to], subject, html }),
      });
      const text = await r.text();
      if (!r.ok) { res.status(502).json({ error: "Resend " + r.status + ": " + text.slice(0, 300) }); return; }
      let id = null; try { id = JSON.parse(text).id; } catch (e) {}
      res.json({ sent: true, id });
    } catch (e) {
      res.status(500).json({ error: String(e).slice(0, 300) });
    }
    return;
  }

  // ── App data store (unchanged) ───────────────────────────────────────────────
  const url = process.env.KV_REST_API_URL;
  const token = process.env.KV_REST_API_TOKEN;

  // Role-aware data boundary. Hiding tabs client-side is presentation; THIS is
  // the lock: a non-owner session never receives the financial keys (and a
  // Manager never receives bank/cash), never receives boards their access list
  // excludes, and their saves can never overwrite what they never received.
  const FIN_KEYS = ["pnl", "bankCash", "margins", "cogs", "profitMatrix", "wholesale", "googleAds", "metaAds", "b2bAds", "emailRetention", "weekly", "competitors", "retail"];
  const protectedKeysFor = (a) => (ownerRole(a) ? [] : /^manager/i.test(a.role || "") ? ["bankCash"] : FIN_KEYS.slice());
  const segDenied = (a, seg) => Array.isArray(a && a.denySegs) && a.denySegs.includes(seg);
  const canSeeBoard = (a, bd) => { if (ownerRole(a)) return true; const acc = bd && bd.access; if (!acc || !acc.length) return true; return acc.some((n) => n === a.name || (a.email && String(n).toLowerCase() === a.email.toLowerCase())); };
  const scopeBlob = (a, blob) => {
    if (!blob || ownerRole(a)) return blob;
    const out = { ...blob };
    for (const k of protectedKeysFor(a)) delete out[k];
    if (segDenied(a, "content:pr")) delete out.prHub;
    if (segDenied(a, "content:comms")) delete out.comms;
    if (segDenied(a, "content:meetings")) delete out.teamMeetings;
    if (out.boards) { const bs = {}; for (const [k, bd] of Object.entries(out.boards)) { if (k.startsWith("_") || canSeeBoard(a, bd)) bs[k] = bd; } out.boards = bs; }
    return out;
  };
  if (req.method === "GET") {
    const r = await fetch(`${url}/get/lavalle_data`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    const d = await r.json();
    let data = d.result ? JSON.parse(d.result) : null;
    // Fix: if data is an array (old bug), unwrap it
    if (Array.isArray(data)) data = data[0];
    res.json(scopeBlob(auth, data) || { products: [], materials: [], weekly: [] });
  } else if (req.method === "POST") {
    // GUARDRAIL. This branch replaces the ENTIRE dataset, and it used to catch
    // any POST that fell through — so a request to an op that didn't exist yet
    // (a typo, or a deploy that hadn't landed) overwrote all 14 boards with its
    // own little JSON body. That happened for real. Two locks now:
    //   1. an unrecognised ?op= never reaches the writer
    //   2. the body must actually look like the full app state
    const body = req.body;
    if (op) {
      res.status(400).json({ error: `Unknown op "${op}" — refusing to treat this as a full-state save.` });
      return;
    }
    const looksLikeState = body && typeof body === "object" && !Array.isArray(body)
      && (body.boards || body.products || body.gridPlanner);
    if (!looksLikeState) {
      res.status(400).json({ error: "Refusing to save: body doesn't look like the app state (no boards/products/gridPlanner)." });
      return;
    }
    // Non-owner saves are MERGED over the stored state: protected keys and
    // boards outside the sender's access keep their stored values, so a member
    // client that never received them can't blank them out on save.
    //
    // Per-board staleness guard (Aug 26 2026 incident: a weeks-stale member tab
    // saved and its July copy of lavalle-sisters replaced the live board —
    // board-by-board replace has no age check). Every stored board carries
    // _rev; a save whose copy of a board is older than the stored one keeps
    // the STORED board and reports it in staleBoards instead of reverting it.
    // Staleness is judged by AGE, not by exact revision (her Aug 26 report:
    // exact-rev matching blocked a tab's second same-day save whenever any
    // other writer had touched the board). A copy under a day behind saves
    // normally (last edit wins, the app's long-standing behavior); a copy more
    // than STALE_MS behind the board's last change is refused — that is the
    // weeks-old-tab disaster this guard exists for. A stamp-less copy of a
    // stamped board is undatable and also refused (reload once to stamp it).
    const STALE_MS = 24 * 3600 * 1000;
    const mergeBoard = (bs, bk, bd, storedBoards, staleBoards) => {
      const sb = (storedBoards || {})[bk];
      const sRev = (sb && sb._rev) || 0;
      const sStamp = (sb && sb._stamp) || 0, iStamp = (bd && bd._stamp) || 0;
      if (sb && sStamp && (!iStamp || sStamp - iStamp > STALE_MS)) { staleBoards.push(bk); return; }
      // Per-CARD merge, SERVER-CLOCK ONLY (her rule, Sep 7: "time should have
      // nothing to do with this" — a teammate's wrong device clock must never
      // block or lose her edits). The server assigns every _touched itself at
      // store time; a client's clock is never consulted. The incoming card's
      // _touched is used only as a BASELINE ECHO — "which version of this card
      // did the client last see":
      //   · content unchanged            → keep stored (no-op)
      //   · baseline matches stored      → informed edit → accept, stamp now
      //   · baseline differs ("blind")   → a real person edits 1-3 cards at a
      //     time, so a few blind changes are accepted (arrival order wins,
      //     stamp now); MANY blind changes in one save is a stale copy or the
      //     shell generator replaying over unseen state → those cards keep the
      //     stored version and the board is reported stale (client alerts and
      //     auto-reloads).
      let bdM = bd;
      try {
        if (sb && bd && Array.isArray(bd.cards) && Array.isArray(sb.cards)) {
          const sMap = new Map(sb.cards.map((c0) => [c0.id, c0]));
          let kept = 0;
          // Mass tombstone-and-replace of Post cards = the shell generator on a
          // CURRENT bundle (Sep 7, 4th strike: it deleted the schedule cards
          // with real tombstones and recreated blank shells under new ids —
          // legitimately passing every per-card rule). No human deletes >3
          // posts AND recreates post-numbered cards in the same save; her own
          // past-due cleanups are deletes WITHOUT recreations and pass fine.
          const tombPostN = bd.cards.filter((c0) => { if (!c0 || !c0._deleted) return false; const s0 = sMap.get(c0.id); return s0 && /^post\s*\d+\b/i.test(s0.name || ""); }).length;
          const newPostN = bd.cards.filter((c0) => c0 && !c0._deleted && !sMap.has(c0.id) && /^post\s*\d+\b/i.test(c0.name || "")).length;
          if (tombPostN > 3 && newPostN > 3) { staleBoards.push(bk); guardHits.push("tombstone-replace:" + tombPostN + "/" + newPostN); return; }
          // OWNER-ONLY STRUCTURE on the sisters schedule (Sep 7, after the 4th
          // shell strike): only Kiabeth's login can CREATE or DELETE Post-
          // numbered cards on lavalle-sisters. Everyone edits them freely;
          // nobody else (and no rogue device) can add or remove them.
          if (bk === "lavalle-sisters" && !ownerRole(auth)) {
            const dropped = [];
            bd = { ...bd, cards: bd.cards.filter((c0) => {
              if (!c0) return true;
              if (c0._deleted) { const s0 = sMap.get(c0.id); if (s0 && /^post\s*\d+\b/i.test(s0.name || "")) { dropped.push("del:" + c0.id); return false; } return true; }
              if (!sMap.has(c0.id) && /^post\s*\d+\b/i.test(c0.name || "")) { dropped.push("new:" + c0.id); return false; }
              return true;
            }) };
            if (dropped.length) guardHits.push("owner-only-structure:" + dropped.length);
          }
          const nowMs = Date.now();
          const cnorm = (x) => { const { _touched, _deleted, ...rest } = x || {}; return JSON.stringify(rest); };
          const blind = [];
          let mc = bd.cards.map((c0) => {
            if (!c0) return c0;
            const sc = sMap.get(c0.id);
            if (!sc) return c0._deleted ? c0 : { ...c0, _touched: nowMs }; // new card — stamped on arrival
            if (cnorm(c0) === cnorm(sc)) return sc; // unchanged → keep stored (and its stamp)
            // The auto Grid card's COVER + ATTACHMENTS are server-owned (Nov 9
            // 2026 — Courtney re-ordering Fold covers watched the grid revert
            // every time she saved). sisters_grid_card re-renders them between a
            // tab's load and its next save, so that tab always holds the
            // PREVIOUS render; with matching _touched the merge read it as an
            // informed edit and accepted it. Nobody hand-edits these two fields.
            // Everything else on the card (name, list, position) still wins.
            // Only the RENDERED images are protected (/cover/gw…) — a cover a
            // person set by hand is still theirs to change.
            if (/^grid\b/i.test(sc.name || "") && !c0._deleted) {
              const isRender = (u) => /^\/cover\/gw/.test(String(u || ""));
              const imgOf = (x) => JSON.stringify([x.cover || "", ((x.attachments || []).map((a) => (a && a.url) || ""))]);
              const storedIsRender = isRender(sc.cover) || (sc.attachments || []).some((a) => isRender(a && a.url));
              if (storedIsRender && imgOf(c0) !== imgOf(sc)) {
                c0 = { ...c0, cover: isRender(sc.cover) ? sc.cover : c0.cover, attachments: sc.attachments };
                if (cnorm(c0) === cnorm(sc)) return sc;
              }
            }
            // an EMPTY card never replaces one that has content — no real edit
            // blanks caption, hashtags, cover, labels and done in one stroke;
            // that shape is the shell generator
            const cEmpty = !(c0.desc || "").trim() && !(c0.tags || "").trim() && !c0.cover && !((c0.labels || []).length) && !c0.done;
            const sHas = (sc.desc || "").trim() || sc.cover;
            if (cEmpty && sHas && !c0._deleted) { kept++; return sc; }
            if ((c0._touched || 0) === (sc._touched || 0)) return { ...c0, _touched: nowMs }; // informed edit
            blind.push(c0.id); return c0; // decided below by how many there are
          });
          const acceptBlind = blind.length > 0 && blind.length <= 3;
          if (blind.length) {
            const blindSet = new Set(blind);
            mc = mc.map((c0) => { if (!c0 || !blindSet.has(c0.id)) return c0; if (acceptBlind) return { ...c0, _touched: nowMs }; kept++; return sMap.get(c0.id); });
            if (!acceptBlind) { staleBoards.push(bk); guardHits.push("mass-blind:" + blind.length); }
          }
          // legacy stamps from the wrong-clock incident: clamp anything future
          mc = mc.map((c0) => (c0 && c0._touched > nowMs + 60000 ? { ...c0, _touched: nowMs } : c0));
          // Cards can't disappear by OMISSION (Sep 3: a glitched local view
          // nearly saved a board missing Posts 1-21) — a save that simply
          // lacks a card the server has keeps the server's copy. Real deletes
          // arrive as {_deleted:true} tombstones (deleteCard, list delete,
          // cross-board move) and are dropped here.
          const inIds = new Set(bd.cards.map((c0) => c0 && c0.id));
          const back = sb.cards.filter((sc) => sc && sc.id && !inIds.has(sc.id) && !sc._deleted);
          const hadTomb = mc.some((c0) => c0 && c0._deleted);
          if (hadTomb) mc = mc.filter((c0) => !(c0 && c0._deleted));
          // Blank Post-shell shield (Sep 5: an unidentified client generated 21
          // empty "Post N <weekday> <date>" cards TWICE — Sep 3 it replaced the
          // real cards, Sep 5 the omission guard kept the real ones but the
          // shells landed as duplicates): an incoming post-numbered card with a
          // NEW id, duplicating a stored post number in the same list, carrying
          // no content at all, is dropped rather than stored.
          let shells = 0;
          const postKey = (c0) => { const m0 = /^post\s*(\d+)\b/i.exec((c0 && c0.name) || ""); return m0 ? c0.listId + "#" + m0[1] : null; };
          const storedPosts = new Set(sb.cards.map(postKey).filter(Boolean));
          mc = mc.filter((c0) => {
            if (!c0 || sMap.has(c0.id)) return true;
            const k0 = postKey(c0); if (!k0 || !storedPosts.has(k0)) return true;
            const empty = !(c0.desc || "").trim() && !(c0.tags || "").trim() && !c0.cover && !(c0.labels || []).length;
            if (empty) { shells++; return false; }
            return true;
          });
          bdM = { ...bd, cards: back.length ? [...mc, ...back] : mc }; // mc always carries server-assigned stamps
        }
      } catch (eMC) {
        // FAIL CLOSED: if the merge itself errors, keep the stored board — an
        // exception must never become a raw-overwrite path
        if (sb) { staleBoards.push(bk); return; }
      }
      const norm = (x) => JSON.stringify({ ...x, _rev: 0, _stamp: 0 });
      const changed = !sb || !sb._rev || !sb._stamp || norm(bdM) !== norm(sb);
      bs[bk] = changed ? { ...bdM, _rev: sRev + 1, _stamp: Date.now() } : sb;
    };
    const staleBoards = [], staleKeys = [];
    const guardHits = []; // which shell/replay guards fired this save — logged with WHO sent it
    let toStore = body;
    let keyStamps = {};
    let sistersCapsChanged = false;
    const coverSyncKick = new Set(); // brand boards whose post covers changed this save — synced NOW, not on the next sweep (her rule Oct 5 2026)
    {
      const r0 = await fetch(`${url}/get/lavalle_data`, { headers: { Authorization: `Bearer ${token}` } });
      const d0 = await r0.json();
      let stored = d0.result ? JSON.parse(d0.result) : null;
      if (Array.isArray(stored)) stored = stored[0];
      // Every OTHER top-level key (team roster, PR hub, grid planner…) gets the
      // same age guard as boards (the Aug 26 roster wipe: only boards were
      // protected, so a stale save could still rewind everything else). Values
      // aren't all objects, so stamps live in a _keyStamps side table that
      // clients echo back and adopt from the save response.
      keyStamps = { ...((stored && stored._keyStamps) || {}) };
      const iStamps = (body && body._keyStamps) || {};
      const nowKS = Date.now();
      const guardKey = (stored0, k, v) => {
        if (!stored0 || !(k in stored0)) { keyStamps[k] = nowKS; return v; }
        const sv = stored0[k];
        if (JSON.stringify(v) === JSON.stringify(sv)) { if (!keyStamps[k]) keyStamps[k] = nowKS; return sv; } // bootstrap-stamp untouched keys
        const sStamp = keyStamps[k] || 0, iStamp = iStamps[k] || 0;
        if (sStamp && (!iStamp || sStamp - iStamp > STALE_MS)) { staleKeys.push(k); return sv; }
        keyStamps[k] = nowKS; return v;
      };
      if (stored && !ownerRole(auth)) {
        toStore = { ...stored };
        const prot = new Set([...protectedKeysFor(auth), ...(segDenied(auth, "content:pr") ? ["prHub"] : []), ...(segDenied(auth, "content:comms") ? ["comms"] : []), ...(segDenied(auth, "content:meetings") ? ["teamMeetings"] : [])]);
        for (const [k, v] of Object.entries(body)) {
          if (prot.has(k) || k === "_keyStamps") continue;
          if (k === "boards" && v && typeof v === "object") {
            const bs = { ...(stored.boards || {}) };
            for (const [bk, bd] of Object.entries(v)) { if (bk.startsWith("_") || canSeeBoard(auth, (stored.boards || {})[bk] || bd)) mergeBoard(bs, bk, bd, stored.boards, staleBoards); }
            toStore.boards = bs;
          } else toStore[k] = guardKey(stored, k, v);
        }
        toStore._keyStamps = keyStamps;
      } else if (stored) {
        // owner: keys absent from the client's copy keep their stored values
        // (the app never deletes top-level keys on purpose), boards + keys get
        // the same age guard
        toStore = { ...stored };
        for (const [k, v] of Object.entries(body)) {
          if (k === "_keyStamps") continue;
          if (k === "boards") continue;
          toStore[k] = guardKey(stored, k, v);
        }
        const bs = { ...(stored.boards || {}) };
        // Boards can't be deleted by omission (the guard keeps stored boards a
        // save doesn't mention) — an owner deletes one EXPLICITLY with a
        // {_deleted:true} tombstone in its place.
        for (const [bk, bd] of Object.entries(body.boards || {})) { if (bd && bd._deleted === true) { delete bs[bk]; continue; } mergeBoard(bs, bk, bd, stored.boards, staleBoards); }
        toStore.boards = bs;
        toStore._keyStamps = keyStamps;
      }
      // her ask (Sep 3): a caption or hashtag edit on a Sisters post card
      // shows up in the Captions + Hashtags doc right away, not on the next
      // 15-min sweep — flag it here (where the old blob is still in scope)
      // and trigger the doc sync after the store succeeds
      try {
        const sOld = ((stored && stored.boards) || {})["lavalle-sisters"], sNew = (toStore.boards || {})["lavalle-sisters"];
        if (sOld && sNew && sNew !== sOld) {
          const capSig = (b) => JSON.stringify((b.cards || []).filter((c) => /^post\s*\d+/i.test(c.name || "")).map((c) => [c.id, c.desc || "", c.tags || ""]));
          sistersCapsChanged = capSig(sOld) !== capSig(sNew);
        }
        for (const bkCS of ["lavalle-sisters", "the-fold", "refillery-haus"]) {
          const obCS = ((stored && stored.boards) || {})[bkCS], nbCS = (toStore.boards || {})[bkCS];
          if (!obCS || !nbCS || nbCS === obCS) continue;
          const covSigCS = (b) => JSON.stringify((b.cards || []).filter((cc) => /^post\s*\d+/i.test(cc.name || "")).map((cc) => [cc.id, cc.cover || ""]));
          if (covSigCS(obCS) !== covSigCS(nbCS)) coverSyncKick.add(bkCS);
        }
        if (sOld && sNew && sNew !== sOld) {
          // Rolling pre-change snapshot (Sep 3: Posts 1-21 were found replaced
          // by blank re-dated shells with no identified culprit) — before a
          // change lands, the outgoing state is kept under a hidden board key,
          // refreshed at most every 30 min. Whatever breaks the board next,
          // the state from ≤30 min before the first bad save is one copy away.
          const snapPrev = (stored.boards || {})["_snap-lavalle-sisters"];
          if (!snapPrev || !snapPrev._stamp || Date.now() - snapPrev._stamp > 30 * 60 * 1000) {
            toStore.boards["_snap-lavalle-sisters"] = { ...sOld, _stamp: Date.now(), _rev: ((snapPrev && snapPrev._rev) || 0) + 1 };
          }
        }
      } catch (eSC) {}
    }
    const rs = await fetch(`${url}/set/lavalle_data`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(toStore)
    });
    let ds = null; try { ds = await rs.json(); } catch {}
    if (!rs.ok || (ds && ds.error)) { res.status(507).json({ error: "Store refused the save: " + (ds && ds.error ? ds.error : rs.status) }); return; }
    if (guardHits.length) {
      // forensic ring: WHO tripped a shell/replay guard (finding the mystery device)
      try { const gl = (await kvGet("sisters_guard_log")) || []; await kvSet("sisters_guard_log", [{ iso: new Date().toISOString(), who: (auth && (auth.email || auth.name)) || "unknown", ua: String(req.headers["user-agent"] || "").slice(0, 120), guards: guardHits }, ...gl].slice(0, 20)); } catch (eGL) {}
    }
    // Instant cover flow (her rule, Oct 5 2026): a post card whose cover just
    // changed syncs to the grid, the Grid card, the montage and the Drive link
    // right now — the 15-min sweep stays as the safety net.
    if (coverSyncKick.size && process.env.PUBLISH_KEY) {
      for (const bkCS of coverSyncKick) {
        try { const acCS = new AbortController(); setTimeout(() => acCS.abort(), 1200); await fetch(APP_ORIGIN + "/api/data?op=sisters_card_cover_sync" + (bkCS === "lavalle-sisters" ? "" : "&board=" + bkCS), { method: "POST", headers: { "x-publish-key": process.env.PUBLISH_KEY, "Content-Type": "application/json" }, body: "{}", signal: acCS.signal }).catch(() => {}); } catch (eCS) {}
      }
    }
    // (Sep 7: the instant caption→doc push trigger was REMOVED — the doc is
    // one-way source-of-truth now and is never auto-written by the app.)
    // Hand every stored board's rev back so the SAVING tab can adopt them —
    // without this a tab's own successful save left it one rev behind and its
    // very next save read as stale (her Approved-tag report, Aug 26).
    const revs = {}, stamps = {}, cardStamps = {};
    for (const [bk, bd] of Object.entries(toStore.boards || {})) { if (bd && bd._rev) revs[bk] = bd._rev; if (bd && bd._stamp) stamps[bk] = bd._stamp; }
    // per-card server stamps for the boards this client sent — the client
    // adopts them so its next edits read as "informed" (server-clock design)
    for (const bk of Object.keys((body && body.boards) || {})) {
      const bd = (toStore.boards || {})[bk]; if (!bd || !Array.isArray(bd.cards)) continue;
      const m = {}; for (const c of bd.cards) if (c && c.id && c._touched) m[c.id] = c._touched;
      cardStamps[bk] = m;
    }
    // A refusal must be UNMISSABLE. Old app bundles (a resumed phone PWA can
    // run one for days) ignore staleBoards in a 200 body and report success —
    // that silently ate her Post 3 video (Aug 27). 409 makes every client,
    // however old, show its NOT SAVED alert; new bundles parse the body for
    // the precise message. The accepted parts of the save ARE stored.
    if (staleBoards.length || staleKeys.length) { res.status(409).json({ ok: false, staleBoards, staleKeys, revs, stamps, keyStamps, cardStamps }); return; }
    res.json({ ok: true, staleBoards, staleKeys, revs, stamps, keyStamps, cardStamps });
  }
}
