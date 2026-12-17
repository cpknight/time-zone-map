// Classic script (no modules) so the page also works when opened from file://.
(() => {
const { loadData, Globe, unprojectScreen, subsolarPoint } = TZG;
const TZ = TZG.tz;

const $ = s => document.querySelector(s);
const canvas = $("#globe");
const tip = $("#tip");
const DPR_CAP = 2, MIN_ZOOM = 1, MAX_ZOOM = 8;
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

const view = { lon: 0, lat: 20, zoom: 1, radius: 300, dpr: 1, sun: subsolarPoint() };
let globe, zmap, zoneData, offsets, localId = 0, hoverId = 0, dirty = true, anim = null;
let pointer = null;               // last pointer position (css px) for hover
let drag = null, inertia = null;  // active drag gesture / post-release momentum
const systemTz = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

// ---------------------------------------------------------------- boot
boot().catch(err => {
  console.error(err);
  $("#status").textContent = "Error: " + err.message;
  $("#status").classList.add("fault");
});

async function boot() {
  startClocks();
  globe = new Globe(canvas);
  resize();
  new ResizeObserver(resize).observe(canvas);

  $("#status").textContent = "Loading…";
  zmap = await loadData();
  TZ.setLinks(zmap.meta.links);
  globe.uploadMap(zmap);
  globe.uploadRelief(zmap.relief);

  zoneData = new Uint8Array((zmap.zones.length + 1) * 4);
  offsets = new Float64Array(zmap.zones.length + 1).fill(NaN);
  refreshOffsets();
  setInterval(() => { refreshOffsets(); view.sun = subsolarPoint(); dirty = true; }, 30000);

  localId = resolveLocalZone();
  writeZoneFlags();
  describeSystem();
  describeData();
  const c = TZ.clockParts(systemTz);
  if (c && $("#sys-time")) $("#sys-time").textContent = c.time;
  bindInput();
  $("#status").textContent = "";
  $("#app").classList.add("ready");

  const home = homeView();
  if (reduceMotion) Object.assign(view, home);
  else { view.lon = home.lon - 25; view.lat = home.lat * 0.6; view.zoom = Math.max(1, home.zoom * 0.7); flyTo(home, 1000); }
  requestAnimationFrame(frame);
  checkForUpdates();
}

// ---------------------------------------------------------------- zone state
function refreshOffsets() {
  const now = new Date();
  for (let k = 0; k < zmap.zones.length; k++) offsets[k + 1] = TZ.offsetMinutes(zmap.zones[k].id, now);
  writeZoneFlags();
}

function writeZoneFlags() {
  const ho = hoverId ? offsets[hoverId] : NaN;
  for (let id = 1; id <= zmap.zones.length; id++) {
    const z = zmap.zones[id - 1], o = offsets[id];
    let f = z.ocean ? 8 : 0;
    if (id === hoverId) f |= 1;
    else if (Number.isFinite(ho) && o === ho) f |= 2;
    if (id === localId) f |= 4;
    zoneData[id * 4] = Number.isFinite(o) ? Math.max(0, Math.min(255, Math.round(o / 15) + 128)) : 0;
    zoneData[id * 4 + 1] = f;
  }
  globe.uploadZones(zoneData, zmap.zones.length + 1);
  dirty = true;
}

/** map the system zone onto a zone in the boundary data (never for UTC/Etc) */
function resolveLocalZone() {
  if (TZ.isNonGeographic(systemTz)) return 0;
  if (zmap.byId.has(systemTz)) return zmap.byId.get(systemTz);
  const canon = TZ.canonical(systemTz);
  if (zmap.byId.has(canon)) return zmap.byId.get(canon);
  const same = zmap.zones.findIndex(z => !z.ocean && TZ.canonical(z.id) === canon);
  if (same >= 0) return same + 1;
  // Last resort: a zone in the same region whose offsets match over the next year.
  const region = systemTz.split("/")[0], t0 = Date.now();
  const samples = Array.from({ length: 24 }, (_, i) => new Date(t0 + i * 15.2 * 86400000));
  const sig = tz => samples.map(d => TZ.offsetMinutes(tz, d)).join();
  const mine = sig(systemTz);
  const k = zmap.zones.findIndex(z => !z.ocean && z.id.startsWith(region + "/") && sig(z.id) === mine);
  return k >= 0 ? k + 1 : 0;
}

function homeView() {
  const z = zmap.zone(localId);
  if (!z) return { lon: 0, lat: 20, zoom: 1 };
  const r = Math.max(2, z.r) * Math.PI / 180;
  return { lon: z.lon, lat: Math.max(-60, Math.min(70, z.lat)), zoom: clamp(0.38 / Math.sin(Math.min(r, 1.4)), 1, 4) };
}

// ---------------------------------------------------------------- rendering
function resize() {
  const rect = canvas.getBoundingClientRect();
  view.dpr = Math.min(window.devicePixelRatio || 1, DPR_CAP);
  canvas.width = Math.max(1, Math.round(rect.width * view.dpr));
  canvas.height = Math.max(1, Math.round(rect.height * view.dpr));
  view.w = rect.width; view.h = rect.height;
  dirty = true;
}

function frame(t) {
  if (anim) {
    const k = Math.min(1, (t - (anim.t0 ??= t)) / anim.dur), e = k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2;
    view.lon = anim.from.lon + anim.dLon * e;
    view.lat = anim.from.lat + (anim.to.lat - anim.from.lat) * e;
    view.zoom = anim.from.zoom * (anim.to.zoom / anim.from.zoom) ** e;
    if (k >= 1) anim = null;
    dirty = true;
  } else if (inertia && !drag) {
    view.lon -= inertia.vx; view.lat = clamp(view.lat + inertia.vy, -85, 85);
    inertia.vx *= 0.92; inertia.vy *= 0.92;
    if (Math.hypot(inertia.vx, inertia.vy) < 0.005) inertia = null;
    dirty = true;
  }
  if (dirty) {
    view.lon = ((view.lon + 540) % 360) - 180;
    view.radius = Math.min(view.w, view.h) * 0.42 * view.zoom;
    updateHover();                 // may change zone flags, so pick before drawing
    globe.render(view);
    $("#zoom").textContent = view.zoom.toFixed(1) + "×";
    dirty = false;
  }
  requestAnimationFrame(frame);
}

function flyTo(to, dur = 1200) {
  const dLon = ((to.lon - view.lon + 540) % 360) - 180;
  anim = { from: { lon: view.lon, lat: view.lat, zoom: view.zoom }, to, dLon, dur: reduceMotion ? 1 : dur };
  inertia = null;
}

// ---------------------------------------------------------------- hover / tooltip
function lonLatAt(x, y) { return unprojectScreen(x - view.w / 2, y - view.h / 2, view); }

function updateHover() {
  let id = 0, ll = null;
  if (pointer && !drag) {
    ll = lonLatAt(pointer.x, pointer.y);
    if (ll) id = zmap.pick(ll.lon, ll.lat);
  }
  $("#cursor").textContent = ll ? fmtLatLon(ll) : "—";
  if (id !== hoverId) { hoverId = id; writeZoneFlags(); }
  renderTip();
}

function renderTip() {
  const z = zmap.zone(hoverId);
  if (!z || !pointer) { tip.hidden = true; return; }
  const now = new Date(), o = offsets[hoverId], ok = Number.isFinite(o);
  const clock = TZ.clockParts(z.id, now);
  const local = hoverId === localId;
  const title = z.ocean ? "International waters" : z.id.split("/").pop().replace(/_/g, " ");
  const name = z.ocean ? "Nautical time zone" : TZ.longName(z.id, now);
  let html = `<div class="t-head"><span class="t-title">${esc(title)}</span>${local ? '<span class="badge">Your zone</span>' : ""}</div>
    <div class="t-id">${esc(z.id)}</div>`;
  if (!ok || !clock) {
    tip.innerHTML = html + `<div class="t-warn">This browser's time-zone database has no rules for this zone.</div>`;
  } else {
    const y = now.getUTCFullYear();
    const jan = TZ.offsetMinutes(z.id, new Date(Date.UTC(y, 0, 1))), jul = TZ.offsetMinutes(z.id, new Date(Date.UTC(y, 6, 1)));
    const next = TZ.nextTransition(z.id, now);
    const dst = jan === jul && !next ? "Not observed" : TZ.isDst(z.id, now) ? "In effect" : "Not in effect";
    const dayDiff = Math.floor((now.getTime() + o * 60000) / 86400000) - Math.floor(now.getTime() / 86400000);
    const same = zmap.zones.reduce((n, zz, k) => n + (!zz.ocean && offsets[k + 1] === o), 0);
    html += `${name ? `<div class="t-name">${esc(name)}</div>` : ""}
      <div class="t-clock">${clock.time}${dayDiff ? `<span class="t-day">${dayDiff > 0 ? "+1 day" : "−1 day"}</span>` : ""}</div>
      <div class="t-date">${clock.date}</div>
      <dl class="t-grid">
        <dt>UTC offset</dt><dd class="strong">${TZ.formatOffset(o)}</dd>
        <dt>Daylight saving</dt><dd>${dst}</dd>
        <dt>Next change</dt><dd>${next ? `${fmtUtcShort(next.at)} → ${TZ.formatOffset(next.offset)}` : "None scheduled"}</dd>
        ${z.ocean ? "" : `<dt>Same offset</dt><dd>${same} zone${same === 1 ? "" : "s"}</dd>`}
      </dl>`;
    tip.innerHTML = html;
  }
  tip.hidden = false;
  const pad = 16, tw = tip.offsetWidth, th = tip.offsetHeight;
  let x = pointer.x + pad, y = pointer.y + pad;
  if (x + tw > view.w - 8) x = pointer.x - tw - pad;
  if (y + th > view.h - 8) y = pointer.y - th - pad;
  tip.style.transform = `translate(${Math.max(8, x)}px, ${Math.max(8, y)}px)`;
}

// ---------------------------------------------------------------- input
const pointers = new Map();

function bindInput() {
  canvas.addEventListener("pointerdown", e => {
    canvas.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    anim = null; inertia = null;
    if (pointers.size === 1) drag = { x: e.offsetX, y: e.offsetY, t: performance.now(), vx: 0, vy: 0, moved: 0 };
    if (pointers.size === 2) drag = { pinch: pinchDist(), zoom: view.zoom };
    canvas.classList.add("grabbing");
  });
  canvas.addEventListener("pointermove", e => {
    pointer = { x: e.offsetX, y: e.offsetY };
    if (pointers.has(e.pointerId)) pointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    if (drag && drag.pinch) {
      view.zoom = clamp(drag.zoom * pinchDist() / drag.pinch, MIN_ZOOM, MAX_ZOOM);
    } else if (drag) {
      const now = performance.now(), dt = Math.max(1, now - drag.t);
      const dx = e.offsetX - drag.x, dy = e.offsetY - drag.y;
      const k = 180 / Math.PI / view.radius;
      view.lon -= dx * k;
      view.lat = clamp(view.lat + dy * k, -85, 85);
      drag.vx = 0.6 * drag.vx + 0.4 * (dx * k) * (16 / dt);
      drag.vy = 0.6 * drag.vy + 0.4 * (dy * k) * (16 / dt);
      drag.moved += Math.abs(dx) + Math.abs(dy);
      Object.assign(drag, { x: e.offsetX, y: e.offsetY, t: now });
    }
    dirty = true;
  });
  const end = e => {
    pointers.delete(e.pointerId);
    if (drag && !drag.pinch && pointers.size === 0 && performance.now() - drag.t < 80 && !reduceMotion)
      inertia = { vx: drag.vx, vy: drag.vy };
    drag = pointers.size === 1 ? (() => { const p = [...pointers.values()][0]; return { x: p.x, y: p.y, t: performance.now(), vx: 0, vy: 0, moved: 0 }; })() : null;
    if (!drag) canvas.classList.remove("grabbing");
    if (e.pointerType !== "mouse") pointer = null;
    dirty = true;
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => { if (!drag) { pointer = null; dirty = true; } });

  canvas.addEventListener("wheel", e => {
    e.preventDefault();
    anim = null;
    zoomAt(view.zoom * Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.0015)), e.offsetX, e.offsetY);
  }, { passive: false });

  canvas.addEventListener("dblclick", e => {
    const ll = lonLatAt(e.offsetX, e.offsetY);
    if (ll) flyTo({ lon: ll.lon, lat: clamp(ll.lat, -80, 80), zoom: clamp(view.zoom * 1.8, MIN_ZOOM, MAX_ZOOM) }, 700);
  });

  $("#btn-home").addEventListener("click", () => flyTo(homeView()));
  $("#btn-reset").addEventListener("click", () => flyTo({ lon: 0, lat: 20, zoom: 1 }));
  $("#btn-in").addEventListener("click", () => flyTo({ lon: view.lon, lat: view.lat, zoom: clamp(view.zoom * 1.5, MIN_ZOOM, MAX_ZOOM) }, 350));
  $("#btn-out").addEventListener("click", () => flyTo({ lon: view.lon, lat: view.lat, zoom: clamp(view.zoom / 1.5, MIN_ZOOM, MAX_ZOOM) }, 350));
  if (!localId) $("#btn-home").title = "No geographic system zone — returns to the reference view";

  window.addEventListener("keydown", e => {
    if (e.target.closest("input, textarea")) return;
    const s = 12 / view.zoom;
    const map = {
      ArrowLeft: () => (view.lon -= s), ArrowRight: () => (view.lon += s),
      ArrowUp: () => (view.lat = clamp(view.lat + s, -85, 85)), ArrowDown: () => (view.lat = clamp(view.lat - s, -85, 85)),
      "+": () => (view.zoom = clamp(view.zoom * 1.25, MIN_ZOOM, MAX_ZOOM)), "=": () => (view.zoom = clamp(view.zoom * 1.25, MIN_ZOOM, MAX_ZOOM)),
      "-": () => (view.zoom = clamp(view.zoom / 1.25, MIN_ZOOM, MAX_ZOOM)),
      h: () => flyTo(homeView()), "0": () => flyTo({ lon: 0, lat: 20, zoom: 1 }),
    };
    if (map[e.key]) { e.preventDefault(); anim = null; map[e.key](); dirty = true; }
  });
}

function zoomAt(zoom, x, y) {
  zoom = clamp(zoom, MIN_ZOOM, MAX_ZOOM);
  const before = lonLatAt(x, y);
  view.zoom = zoom;
  view.radius = Math.min(view.w, view.h) * 0.42 * view.zoom;
  const after = lonLatAt(x, y);
  if (before && after) {
    view.lon += ((before.lon - after.lon + 540) % 360) - 180;
    view.lat = clamp(view.lat + (before.lat - after.lat), -85, 85);
  }
  dirty = true;
}

function pinchDist() {
  const [a, b] = [...pointers.values()];
  return Math.hypot(a.x - b.x, a.y - b.y) || 1;
}

// ---------------------------------------------------------------- HUD
function startClocks() {
  const dateFmt = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });
  const tick = () => {
    const now = new Date(), iso = now.toISOString();
    $("#utc-time").textContent = iso.slice(11, 19);
    $("#utc-date").textContent = dateFmt.format(now);
    const el = $("#sys-time");
    if (el && !TZ.isNonGeographic(systemTz)) { const c = TZ.clockParts(systemTz, now); if (c) el.textContent = c.time; }
    if (zmap && hoverId && pointer) renderTip();
    setTimeout(tick, 1000 - (Date.now() % 1000) + 5);
  };
  tick();
}

function describeSystem() {
  const el = $("#sys");
  if (TZ.isNonGeographic(systemTz)) {
    el.innerHTML = `<div class="label">System time zone</div><div class="v">${esc(systemTz)}</div><div class="m">No location · showing world view</div>`;
    return;
  }
  const o = TZ.offsetMinutes(systemTz), z = zmap.zone(localId);
  el.innerHTML = `<div class="label">Your time zone</div>
    <div class="v"><span class="dot"></span>${esc(systemTz.replace(/_/g, " "))}</div>
    <div class="m"><span id="sys-time" class="num"></span> · ${TZ.formatOffset(o)}${z ? "" : " · not on map"}</div>`;
  if (z && z.id !== systemTz) el.title = `Shown on the map as ${z.id}`;
}

function describeData() {
  const m = zmap.meta;
  $("#data").innerHTML = `Boundaries ${esc(m.boundaryRelease)} · tzdb ${esc(m.tzdataVersion)}<span id="upd"></span>` +
    ` · <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">© OpenStreetMap contributors</a>`;
  $("#data").title = `Boundaries: ${m.boundarySource} (${m.boundaryRelease}), built ${m.generated}\n` +
    `Offsets and DST rules come live from this browser's own IANA time-zone database.`;
}

/** compare bundled boundary data against the latest upstream release (no key; cached 12 h) */
async function checkForUpdates() {
  const KEY = "tzglobe.latest", el = () => $("#upd");
  try {
    let c = null;
    try { c = JSON.parse(localStorage.getItem(KEY) || "null"); } catch {}
    if (!c || Date.now() - c.at > 12 * 3600e3) {
      const r = await fetch("https://api.github.com/repos/evansiroky/timezone-boundary-builder/releases/latest");
      if (!r.ok) throw new Error(r.status);
      c = { tag: (await r.json()).tag_name, at: Date.now() };
      try { localStorage.setItem(KEY, JSON.stringify(c)); } catch {}
    }
    if (c.tag && c.tag !== zmap.meta.boundaryRelease)
      el().innerHTML = ` · <span class="warn" title="Run: node scripts/build-data.mjs">${esc(c.tag)} available</span>`;
    else el().textContent = " · up to date";
  } catch { el().textContent = ""; }
}

// ---------------------------------------------------------------- utils
function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }
function esc(s) { return String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]); }
function fmtLatLon({ lon, lat }) {
  return `${Math.abs(lat).toFixed(2)}°${lat >= 0 ? "N" : "S"}, ${Math.abs(lon).toFixed(2)}°${lon >= 0 ? "E" : "W"}`;
}
function fmtUtcShort(d) {
  const s = d.toISOString();
  const mon = d.toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" });
  return `${+s.slice(8, 10)} ${mon} ${s.slice(0, 4)}, ${s.slice(11, 16)} UTC`;
}
})();
