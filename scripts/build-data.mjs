#!/usr/bin/env node
// Builds the data bundle used by the globe.
//
//   node scripts/build-data.mjs            # fetch latest sources, build
//   node scripts/build-data.mjs --force    # ignore cached downloads
//
// Sources (no API keys needed):
//   * Zone boundaries: github.com/evansiroky/timezone-boundary-builder (latest release,
//     "timezones-with-oceans.geojson.zip"; OpenStreetMap-derived)
//   * Zone links / aliases + version: IANA tzdata (data.iana.org)
//   * Terrain: Natural Earth SR_50M shaded relief; coastline: Natural Earth 10m land,
//     50m lakes (public domain)
//
// Output: data/tzdata.js — a plain script (so index.html also works from file://)
//   defining window.TZGLOBE_DATA = { meta, map, relief }, where
//   map    = gzip+base64 run-length-encoded equirectangular zone-id raster (Uint16 LE)
//   relief = gzip+base64 planes: shade (row-delta coded) and land coverage mask

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CACHE = path.join(ROOT, ".cache");
const OUT = path.join(ROOT, "data");
const W = 8192, H = 4096;
const FORCE = process.argv.includes("--force");
const REPO = "evansiroky/timezone-boundary-builder";
const ASSET = "timezones-with-oceans.geojson.zip";
const UA = { "User-Agent": "tz-globe-build-script" };

fs.mkdirSync(CACHE, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

const log = (...a) => console.log("[build]", ...a);

async function download(url, dest) {
  if (!FORCE && fs.existsSync(dest)) { log("cached", path.basename(dest)); return; }
  log("downloading", url);
  const res = await fetch(url, { headers: UA, redirect: "follow" });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} for ${url}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(dest + ".part", buf);
  fs.renameSync(dest + ".part", dest);
  log("saved", path.basename(dest), (buf.length / 1e6).toFixed(1) + " MB");
}

// ---- minimal ZIP reader (central directory + stored/deflate) -----------------
function unzipFirst(buf, predicate) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("zip: no end-of-central-directory");
  let count = buf.readUInt16LE(eocd + 10);
  let cd = buf.readUInt32LE(eocd + 16);
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(cd) !== 0x02014b50) throw new Error("zip: bad central header");
    const method = buf.readUInt16LE(cd + 10);
    const csize = buf.readUInt32LE(cd + 20);
    const nameLen = buf.readUInt16LE(cd + 28), extraLen = buf.readUInt16LE(cd + 30), cmtLen = buf.readUInt16LE(cd + 32);
    const local = buf.readUInt32LE(cd + 42);
    const name = buf.toString("utf8", cd + 46, cd + 46 + nameLen);
    cd += 46 + nameLen + extraLen + cmtLen;
    if (!predicate(name)) continue;
    const lNameLen = buf.readUInt16LE(local + 26), lExtraLen = buf.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(start, start + csize);
    if (method === 0) return { name, data };
    if (method === 8) return { name, data: zlib.inflateRawSync(data) };
    throw new Error("zip: unsupported method " + method);
  }
  throw new Error("zip: entry not found");
}

// ---- minimal TAR reader ------------------------------------------------------
function untar(buf) {
  const files = new Map();
  let off = 0;
  while (off + 512 <= buf.length) {
    const name = buf.toString("utf8", off, off + 100).replace(/\0.*$/s, "");
    if (!name) break;
    const size = parseInt(buf.toString("utf8", off + 124, off + 136).replace(/\0.*$/s, "").trim() || "0", 8);
    const type = String.fromCharCode(buf[off + 156] || 48);
    if (type === "0" || type === "\0") files.set(name, buf.subarray(off + 512, off + 512 + size));
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

// ---- 1. fetch sources ----------------------------------------------------------
log("querying latest boundary release…");
const relRes = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: UA });
if (!relRes.ok) throw new Error("GitHub API: " + relRes.status);
const release = await relRes.json();
const asset = release.assets.find(a => a.name === ASSET);
if (!asset) throw new Error("asset not found in release " + release.tag_name);
log("boundary release", release.tag_name);
const zipPath = path.join(CACHE, `${release.tag_name}-${ASSET}`);
await download(asset.browser_download_url, zipPath);

const tzPath = path.join(CACHE, "tzdata-latest.tar.gz");
await download("https://data.iana.org/time-zones/tzdata-latest.tar.gz", tzPath);

// ---- 2. tzdata links -------------------------------------------------------------
const tz = untar(zlib.gunzipSync(fs.readFileSync(tzPath)));
const tzdataVersion = (tz.get("version")?.toString().trim()) || "unknown";
const links = {};
for (const [name, data] of tz) {
  if (/[./]/.test(name) && name !== "backward") continue; // region files have no dots
  for (const line of data.toString("utf8").split("\n")) {
    const m = line.replace(/#.*/, "").trim().split(/\s+/);
    if (m[0] === "Link" && m.length >= 3) links[m[2]] = m[1];
  }
}
log("tzdata", tzdataVersion, "links:", Object.keys(links).length);

// ---- 3. parse boundaries -----------------------------------------------------------
log("unzipping…");
const entry = unzipFirst(fs.readFileSync(zipPath), n => n.endsWith(".json") || n.endsWith(".geojson"));
log("parsing", entry.name, (entry.data.length / 1e6).toFixed(0) + " MB");
const geo = JSON.parse(entry.data.toString("utf8"));
const features = geo.features.filter(f => f.geometry);
const isOcean = id => /^Etc\//.test(id);
const ids = [...new Set(features.map(f => f.properties.tzid))].sort();
const idIndex = new Map(ids.map((id, i) => [id, i + 1])); // 0 = no data
log("zones:", ids.length);

// ---- 4. rasterize (scanline, even-odd per polygon) -------------------------------
const grid = new Uint16Array(W * H);
// Scanline polygon fill (even-odd) into any equirectangular Uint8/Uint16 grid.
function fillPolygon(rings, value, target = { grid, W, H }) {
  const { grid, W, H } = target;
  const toX = lon => (lon + 180) / 360 * W;
  const toY = lat => (90 - lat) / 180 * H;
  let ymin = Infinity, ymax = -Infinity;
  for (const ring of rings) for (const p of ring) { const y = toY(p[1]); if (y < ymin) ymin = y; if (y > ymax) ymax = y; }
  const r0 = Math.max(0, Math.ceil(ymin - 0.5)), r1 = Math.min(H - 1, Math.ceil(ymax - 0.5) - 1);
  if (r1 < r0) return 0;
  const rows = Array.from({ length: r1 - r0 + 1 }, () => []);
  for (const ring of rings) {
    for (let i = 0, n = ring.length; i < n; i++) {
      const a = ring[i], b = ring[(i + 1) % n];
      const x1 = toX(a[0]), y1 = toY(a[1]), x2 = toX(b[0]), y2 = toY(b[1]);
      if (y1 === y2) continue;
      const lo = Math.min(y1, y2), hi = Math.max(y1, y2);
      const j0 = Math.max(r0, Math.ceil(lo - 0.5)), j1 = Math.min(r1, Math.ceil(hi - 0.5) - 1);
      for (let j = j0; j <= j1; j++) {
        const yc = j + 0.5;
        rows[j - r0].push(x1 + (yc - y1) * (x2 - x1) / (y2 - y1));
      }
    }
  }
  let filled = 0;
  for (let k = 0; k < rows.length; k++) {
    const xs = rows[k].sort((p, q) => p - q);
    const base = (r0 + k) * W;
    for (let i = 0; i + 1 < xs.length; i += 2) {
      const c0 = Math.max(0, Math.ceil(xs[i] - 0.5)), c1 = Math.min(W - 1, Math.ceil(xs[i + 1] - 0.5) - 1);
      for (let c = c0; c <= c1; c++) grid[base + c] = value;
      if (c1 >= c0) filled += c1 - c0 + 1;
    }
  }
  return filled;
}

const polys = f => f.geometry.type === "Polygon" ? [f.geometry.coordinates]
  : f.geometry.type === "MultiPolygon" ? f.geometry.coordinates : [];

log("rasterizing", W + "x" + H, "…");
const pixelCount = new Map();
const ordered = [...features].sort((a, b) => isOcean(b.properties.tzid) - isOcean(a.properties.tzid)); // oceans first
for (const f of ordered) {
  const v = idIndex.get(f.properties.tzid);
  let n = 0;
  for (const p of polys(f)) n += fillPolygon(p, v);
  pixelCount.set(v, (pixelCount.get(v) || 0) + n);
}
// Zones too small to cover any pixel centre: stamp their vertices so they stay pickable.
for (const f of features) {
  const v = idIndex.get(f.properties.tzid);
  if (pixelCount.get(v)) continue;
  log("tiny zone stamped:", f.properties.tzid);
  const toX = lon => (lon + 180) / 360 * W, toY = lat => (90 - lat) / 180 * H;
  for (const p of polys(f)) for (const pt of p[0]) {
    const x = Math.min(W - 1, Math.floor(toX(pt[0]))), y = Math.min(H - 1, Math.floor(toY(pt[1])));
    grid[y * W + x] = v;
  }
}

// ---- 5. per-zone focus point (spherical mean) and angular radius ------------------
const N = ids.length + 1;
const sx = new Float64Array(N), sy = new Float64Array(N), sz = new Float64Array(N);
const cosLon = new Float64Array(W), sinLon = new Float64Array(W);
for (let i = 0; i < W; i++) { const l = ((i + 0.5) / W * 360 - 180) * Math.PI / 180; cosLon[i] = Math.cos(l); sinLon[i] = Math.sin(l); }
for (let j = 0; j < H; j++) {
  const lat = (90 - (j + 0.5) / H * 180) * Math.PI / 180, cl = Math.cos(lat), sl = Math.sin(lat);
  for (let i = 0, b = j * W; i < W; i++) {
    const v = grid[b + i]; if (!v) continue;
    sx[v] += cl * cosLon[i] * cl; sy[v] += cl * sinLon[i] * cl; sz[v] += sl * cl; // weight = cos(lat) (area)
  }
}
const cx = new Float64Array(N), cy = new Float64Array(N), cz = new Float64Array(N), minDot = new Float64Array(N).fill(1);
for (let v = 1; v < N; v++) {
  const m = Math.hypot(sx[v], sy[v], sz[v]) || 1;
  cx[v] = sx[v] / m; cy[v] = sy[v] / m; cz[v] = sz[v] / m;
}
for (let j = 0; j < H; j += 2) {
  const lat = (90 - (j + 0.5) / H * 180) * Math.PI / 180, cl = Math.cos(lat), sl = Math.sin(lat);
  for (let i = 0, b = j * W; i < W; i += 2) {
    const v = grid[b + i]; if (!v) continue;
    const d = cl * cosLon[i] * cx[v] + cl * sinLon[i] * cy[v] + sl * cz[v];
    if (d < minDot[v]) minDot[v] = d;
  }
}
const deg = r => Math.round(r * 180 / Math.PI * 100) / 100;
const zones = ids.map((id, k) => {
  const v = k + 1;
  return {
    id,
    ocean: isOcean(id) ? 1 : 0,
    lon: deg(Math.atan2(cy[v], cx[v])),
    lat: deg(Math.asin(Math.max(-1, Math.min(1, cz[v])))),
    r: deg(Math.acos(Math.max(-1, Math.min(1, minDot[v])))),
  };
});

// ---- 6. run-length encode ----------------------------------------------------------
const out = [W, H];
let runs = 0;
for (let j = 0; j < H; j++) {
  const b = j * W, row = [];
  let cur = grid[b];
  for (let i = 1; i <= W; i++) {
    const v = i < W ? grid[b + i] : -1;
    if (v !== cur) { row.push(cur, i); cur = v; }
  }
  out.push(row.length / 2, ...row);
  runs += row.length / 2;
}
const bin = Buffer.from(new Uint16Array(out).buffer);

// ---- 7. terrain shading + land mask ---------------------------------------------------
const NE = "https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/";
const landPath = path.join(CACHE, "ne_10m_land.geojson"), lakePath = path.join(CACHE, "ne_50m_lakes.geojson");
const srPath = path.join(CACHE, "SR_50M.zip");
await download(NE + "ne_10m_land.geojson", landPath);
await download(NE + "ne_50m_lakes.geojson", lakePath);
await download("https://naciscdn.org/naturalearth/50m/raster/SR_50M.zip", srPath);

const RW = 5400, RH = 2700, SS = 3;                 // relief texture size, mask supersampling
log("rasterizing land mask…");
const hi = { grid: new Uint8Array(RW * SS * RH * SS), W: RW * SS, H: RH * SS };
for (const f of JSON.parse(fs.readFileSync(landPath, "utf8")).features) for (const p of polys(f)) fillPolygon(p, 1, hi);
for (const f of JSON.parse(fs.readFileSync(lakePath, "utf8")).features) for (const p of polys(f)) fillPolygon(p, 0, hi);
const mask = new Uint8Array(RW * RH);
for (let j = 0; j < RH; j++) for (let i = 0; i < RW; i++) {
  let n = 0;
  for (let b = 0; b < SS; b++) { const row = (j * SS + b) * hi.W + i * SS; for (let a = 0; a < SS; a++) n += hi.grid[row + a]; }
  mask[j * RW + i] = Math.round(n * 255 / (SS * SS));
}

log("reading shaded relief…");
const tif = unzipFirst(fs.readFileSync(srPath), n => n.endsWith(".tif")).data;
const shade = readGrayTiff(tif, RW, RH);
const FLAT = 206;                                    // value of level ground in SR_50M
for (let k = 0; k < shade.length; k++) {
  if (mask[k] === 0) shade[k] = FLAT;                // unused under water: keep it flat
  else shade[k] = Math.min(255, Math.round(shade[k] / 3) * 3); // 85 levels: invisible after filtering, ~half the size
}
const delta = new Uint8Array(shade.length);          // row-delta coding compresses much better
for (let j = 0; j < RH; j++) for (let i = 0, b = j * RW; i < RW; i++) delta[b + i] = (shade[b + i] - (i ? shade[b + i - 1] : 0)) & 255;

const gz = buf => zlib.gzipSync(buf, { level: 9 }).toString("base64");

const meta = {
  generated: new Date().toISOString(),
  boundaryRelease: release.tag_name,
  boundarySource: `https://github.com/${REPO}`,
  tzdataVersion,
  width: W, height: H,
  zones,
  links,
};
const bundle = { meta, map: gz(bin), relief: { w: RW, h: RH, flat: FLAT, shade: gz(delta), mask: gz(mask) } };
const js = "// Generated by scripts/build-data.mjs — do not edit.\nwindow.TZGLOBE_DATA = " + JSON.stringify(bundle) + ";\n";
const outFile = path.join(OUT, "tzdata.js");
// Only rewrite when the decoded content differs. The build timestamp and gzip byte-level
// differences between zlib versions don't count, so a scheduled rebuild with no upstream
// changes leaves the file (and git) untouched.
let previous = null;
try { previous = fingerprint(JSON.parse(fs.readFileSync(outFile, "utf8").replace(/^[^{]*/, "").replace(/;\s*$/, ""))); } catch {}
if (previous && previous === fingerprint(bundle)) {
  log("data unchanged — tzdata.js left as is");
  process.exit(0);
}
fs.writeFileSync(outFile, js);
for (const old of ["zones.json", "tzmap.bin"]) fs.rmSync(path.join(OUT, old), { force: true });
log(`done: ${zones.length} zones, ${runs} runs; map ${(bundle.map.length / 1e6).toFixed(2)} MB, ` +
  `shade ${(bundle.relief.shade.length / 1e6).toFixed(2)} MB, mask ${(bundle.relief.mask.length / 1e6).toFixed(2)} MB (base64)`);

/** hash of everything that matters in a bundle: metadata (minus timestamp) + decompressed payloads */
function fingerprint(bd) {
  const h = crypto.createHash("sha256");
  const { generated, ...meta } = bd.meta;
  h.update(JSON.stringify(meta));
  h.update(JSON.stringify([bd.relief.w, bd.relief.h, bd.relief.flat]));
  for (const b64 of [bd.map, bd.relief.shade, bd.relief.mask]) h.update(zlib.gunzipSync(Buffer.from(b64, "base64")));
  return h.digest("hex");
}

/** read an 8-bit grayscale, uncompressed, strip-organised TIFF and box-downsample it to w×h */
function readGrayTiff(b, w, h) {
  const le = b[0] === 0x49, u16 = o => le ? b.readUInt16LE(o) : b.readUInt16BE(o), u32 = o => le ? b.readUInt32LE(o) : b.readUInt32BE(o);
  const ifd = u32(4), n = u16(ifd), tag = {};
  for (let k = 0; k < n; k++) {
    const e = ifd + 2 + k * 12, t = u16(e), type = u16(e + 2), count = u32(e + 4);
    if (!(type === 3 || type === 4) || ![256, 257, 258, 259, 273, 277, 278].includes(t)) continue;
    const size = type === 3 ? 2 : 4, at = count * size > 4 ? u32(e + 8) : e + 8;
    tag[t] = Array.from({ length: Math.min(count, 1e6) }, (_, i) => size === 2 ? u16(at + i * 2) : u32(at + i * 4));
  }
  const W0 = tag[256][0], H0 = tag[257][0];
  if (tag[258][0] !== 8 || tag[259][0] !== 1 || (tag[277]?.[0] ?? 1) !== 1) throw new Error("relief TIFF: expected uncompressed 8-bit gray");
  const rps = tag[278]?.[0] ?? H0, offs = tag[273];
  const px = (x, y) => b[offs[Math.floor(y / rps)] + (y % rps) * W0 + x];
  const fx = W0 / w, fy = H0 / h, out = new Uint8Array(w * h);
  for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) {
    let s = 0, c = 0;
    for (let y = Math.floor(j * fy); y < Math.floor((j + 1) * fy); y++) for (let x = Math.floor(i * fx); x < Math.floor((i + 1) * fx); x++) { s += px(x, y); c++; }
    out[j * w + i] = Math.round(s / c);
  }
  return out;
}
