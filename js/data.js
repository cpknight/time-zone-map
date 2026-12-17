// Decodes the bundle in data/tzdata.js (window.TZGLOBE_DATA) and answers
// "which zone is at (lon, lat)?" without expanding the full grid on the CPU.
// Classic script (no modules / fetch) so the page also works from file://.
(() => {

async function gunzipBase64(b64) {
  const bin = atob(b64), bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  if (typeof DecompressionStream === "undefined") throw new Error("This browser lacks DecompressionStream; please update it.");
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function loadData() {
  const D = window.TZGLOBE_DATA;
  if (!D) throw new Error("data/tzdata.js is missing — run: node scripts/build-data.mjs");
  const [map, shadeDelta, mask] = await Promise.all([gunzipBase64(D.map), gunzipBase64(D.relief.shade), gunzipBase64(D.relief.mask)]);

  // relief: undo row-delta coding, interleave into an RG texture (R = shade, G = land coverage)
  const { w, h } = D.relief, rg = new Uint8Array(w * h * 2);
  for (let j = 0; j < h; j++) {
    let v = 0;
    for (let i = 0, k = j * w; i < w; i++, k++) {
      v = (v + shadeDelta[k]) & 255;
      rg[2 * k] = v;
      rg[2 * k + 1] = mask[k];
    }
  }
  const zm = new ZoneMap(D.meta, new Uint16Array(map.buffer, map.byteOffset, map.byteLength / 2));
  zm.relief = { w, h, flat: D.relief.flat, rg };
  return zm;
}

class ZoneMap {
  constructor(meta, rle) {
    this.meta = meta;
    this.zones = meta.zones;               // index k  ->  raster id k + 1
    this.rle = rle;
    this.W = rle[0];
    this.H = rle[1];
    this.rowStart = new Uint32Array(this.H);
    let p = 2;
    for (let j = 0; j < this.H; j++) { this.rowStart[j] = p; p += 1 + 2 * rle[p]; }
    this.byId = new Map(this.zones.map((z, k) => [z.id, k + 1]));
  }

  /** raster id (0 = none) at a geographic position in degrees */
  pick(lon, lat) {
    const { W, H, rle } = this;
    let x = Math.floor((lon + 180) / 360 * W);
    x = ((x % W) + W) % W;
    const y = Math.min(H - 1, Math.max(0, Math.floor((90 - lat) / 180 * H)));
    const p = this.rowStart[y], n = rle[p];
    let lo = 0, hi = n - 1;                // first run whose end > x
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rle[p + 2 + 2 * mid] > x) hi = mid; else lo = mid + 1;
    }
    return rle[p + 1 + 2 * lo];
  }

  zone(id) { return id > 0 ? this.zones[id - 1] : null; }

  /** decode source row j into out[offset..], sampling every `step`-th column */
  decodeRow(j, out, offset, step = 1) {
    const rle = this.rle, p = this.rowStart[j], n = rle[p];
    let x = 0, k = 0;
    for (let r = 0; r < n; r++) {
      const id = rle[p + 1 + 2 * r], end = rle[p + 2 + 2 * r];
      for (; x < end; x += step) out[offset + k++] = id;
    }
  }
}

window.TZG = window.TZG || {};
TZG.loadData = loadData;
})();
