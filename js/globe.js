// WebGL2 orthographic globe. Each screen pixel is inverse-projected to lon/lat in
// the fragment shader and looked up in an integer zone-id texture, so borders are
// detected per pixel (crisp at every zoom) and no polygon clipping is needed.
(() => {

const VERT = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }`;

const FRAG = `#version 300 es
precision highp float;
precision highp int;
precision highp usampler2D;

uniform vec2 uRes;          // canvas size, device px
uniform float uR;           // globe radius, device px
uniform float uPx;          // device px per css px
uniform vec3 uE, uN, uC;    // view basis: east, north, centre (unit vectors, ECEF)
uniform vec3 uSun;          // unit vector to subsolar point
uniform usampler2D uMap;    // R16UI zone ids, equirectangular, row 0 = north
uniform usampler2D uZone;   // RGBA8UI per zone: r = offset code, g = flags
uniform sampler2D uRelief;  // RG8: r = shaded relief, g = land coverage
uniform float uFlat;        // relief value of level ground (0..1)
uniform ivec2 uMapSize;
out vec4 outColor;

const float PI = 3.14159265358979;
const uint F_HOVER = 1u, F_SAME = 2u, F_LOCAL = 4u, F_OCEAN = 8u;

const vec3 OCEAN   = vec3(0.063, 0.078, 0.098);
const vec3 LAND_A  = vec3(0.180, 0.200, 0.224);
const vec3 LAND_B  = vec3(0.148, 0.165, 0.186);
const vec3 LAND_F  = vec3(0.205, 0.192, 0.160);   // :30 / :45 offsets
const vec3 LINE    = vec3(0.86, 0.89, 0.93);
const vec3 COAST   = vec3(0.36, 0.41, 0.47);
const vec3 ACCENT  = vec3(0.33, 0.62, 1.00);
const vec3 LOCAL   = vec3(1.00, 0.72, 0.30);
const vec3 EDGE    = vec3(0.24, 0.28, 0.33);

vec3 unproject(vec2 frag, out float d) {
  vec2 p = (frag - 0.5 * uRes) / uR;
  d = dot(p, p);
  if (d > 1.0) p /= sqrt(d);
  return p.x * uE + p.y * uN + sqrt(max(0.0, 1.0 - dot(p, p))) * uC;
}

uint zoneAt(vec3 P) {
  float lon = atan(P.y, P.x);
  float lat = asin(clamp(P.z, -1.0, 1.0));
  int x = clamp(int(floor((lon / (2.0 * PI) + 0.5) * float(uMapSize.x))), 0, uMapSize.x - 1);
  int y = clamp(int(floor((0.5 - lat / PI) * float(uMapSize.y))), 0, uMapSize.y - 1);
  return texelFetch(uMap, ivec2(x, y), 0).r;
}

uvec4 info(uint id) { return texelFetch(uZone, ivec2(int(id), 0), 0); }

void main() {
  vec2 frag = gl_FragCoord.xy;
  float d2;
  vec3 P = unproject(frag, d2);
  float r = sqrt(d2);
  float lon = atan(P.y, P.x), lat = asin(clamp(P.z, -1.0, 1.0));

  // ---- terrain (seam-safe gradients across the antimeridian) -----------------
  float u1 = lon / (2.0 * PI) + 0.5, u2 = fract(u1 + 0.5), v = 0.5 - lat / PI;
  vec2 gx1 = vec2(dFdx(u1), dFdx(v)), gy1 = vec2(dFdy(u1), dFdy(v));
  vec2 gx2 = vec2(dFdx(u2), dFdx(v)), gy2 = vec2(dFdy(u2), dFdy(v));
  bool seam = abs(gx1.x) + abs(gy1.x) > abs(gx2.x) + abs(gy2.x);
  vec4 rel = textureGrad(uRelief, vec2(u1, v), seam ? gx2 : gx1, seam ? gy2 : gy1);
  float mw = max(fwidth(rel.g), 0.02);
  float land = smoothstep(0.5 - mw, 0.5 + mw, rel.g);
  float relief = 1.0 + (rel.r / uFlat - 1.0) * 2.2;  // 1.0 on level ground; exaggerated slopes

  // ---- zone fill ---------------------------------------------------------------
  uint id = zoneAt(P);
  uvec4 z = info(id);
  uint flags = z.g;
  bool ocean = (flags & F_OCEAN) != 0u;
  int q = int(z.r) - 128;                          // offset in quarter hours
  bool odd = ((q + 512) / 4) % 2 == 1;
  bool frac = ((q + 512) % 4) != 0;

  vec3 landCol = frac ? LAND_F : (odd ? LAND_A : LAND_B);
  landCol *= clamp(relief, 0.35, 1.6);
  vec3 seaCol = OCEAN + (ocean && odd ? vec3(0.006, 0.008, 0.010) : vec3(0.0));
  vec3 col = mix(seaCol, landCol, land);

  if ((flags & F_SAME) != 0u)  col = mix(col, ACCENT, mix(0.10, 0.22, land));
  if ((flags & F_HOVER) != 0u) col = mix(col, ACCENT, mix(0.20, 0.40, land));
  if ((flags & F_LOCAL) != 0u) col = mix(col, LOCAL, mix(0.05, 0.12, land));

  // ---- graticule (15° = one nominal hour), very faint -------------------------
  float stepA = PI / 12.0;
  float lk = round(lon / stepA) * stepA;
  float dm = abs(dot(P, vec3(-sin(lk), cos(lk), 0.0)));
  float wm = fwidth(dm) * 0.8;
  float gm = (1.0 - smoothstep(wm * 0.5, wm * 1.5, dm)) * (1.0 - smoothstep(1.30, 1.48, abs(lat)));
  float pk = round(lat / stepA) * stepA;
  float wp = fwidth(lat) * 0.8;
  float gp = 1.0 - smoothstep(wp * 0.5, wp * 1.5, abs(lat - pk));
  col = mix(col, LINE, max(gm, gp) * 0.045);

  // ---- coastline ---------------------------------------------------------------
  float coast = 1.0 - smoothstep(mw * 0.6, mw * 1.6, abs(rel.g - 0.5));
  col = mix(col, COAST, coast * 0.8);

  // ---- day / night (subtle) ------------------------------------------------------
  float day = smoothstep(-0.10, 0.10, dot(P, uSun));
  col *= mix(0.70, 1.0, day);

  // ---- zone borders: 8 samples on a ring -> anti-aliased coverage ---------------
  float bStrong = 0.0, bWeak = 0.0, bSea = 0.0, bHover = 0.0, bLocal = 0.0, bGroup = 0.0;
  bool inGroup = (flags & (F_HOVER | F_SAME)) != 0u;
  float rad = 1.15 * uPx;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * (PI / 4.0);
    float dn;
    vec3 Q = unproject(frag + vec2(cos(a), sin(a)) * rad, dn);
    if (dn > 1.0) continue;
    uint nid = zoneAt(Q);
    if (nid == id) continue;
    uvec4 nz = info(nid);
    bool nOcean = (nz.g & F_OCEAN) != 0u;
    if (ocean && nOcean) bSea += 1.0;              // nautical zone dividers
    else if (ocean != nOcean) {}                   // territorial-sea limit: not drawn (coastline is)
    else if (nz.r != z.r) bStrong += 1.0;
    else bWeak += 1.0;
    bool nInGroup = (nz.g & (F_HOVER | F_SAME)) != 0u;
    // Hovered zone's outline: full strength on the group's outer edge, softer where it
    // borders another zone with the same offset (inside the highlighted group).
    if (((flags | nz.g) & F_HOVER) != 0u) bHover += (inGroup && nInGroup) ? 0.35 : 1.0;
    if (inGroup != nInGroup) bGroup += 1.0;   // outer edge of the same-offset group
    if (((flags | nz.g) & F_LOCAL) != 0u) bLocal += 1.0;
  }
  bStrong = min(1.0, bStrong / 3.0); bWeak = min(1.0, bWeak / 3.0); bSea = min(1.0, bSea / 3.0);
  bHover = min(1.0, bHover / 3.0); bLocal = min(1.0, bLocal / 3.0); bGroup = min(1.0, bGroup / 3.0);

  // Near the limb one pixel spans a lot of ground, so borders crowd together: fade them.
  float limb = smoothstep(0.04, 0.45, dot(P, uC));
  bStrong *= limb; bWeak *= limb; bSea *= limb;
  bHover *= mix(0.5, 1.0, limb); bLocal *= mix(0.5, 1.0, limb); bGroup *= mix(0.5, 1.0, limb);

  col = mix(col, LINE, bSea * 0.10);
  col = mix(col, LINE, bWeak * 0.13);            // same-offset borders: subdued
  col = mix(col, LINE, bStrong * 0.88);
  col = mix(col, LOCAL, bLocal);
  col = mix(col, ACCENT, bGroup * 0.65);
  col = mix(col, ACCENT, bHover);

  // ---- globe edge ------------------------------------------------------------------
  float aa = 1.0 / uR;
  float inside = 1.0 - smoothstep(1.0 - aa, 1.0 + aa, r);
  float ring = 1.0 - smoothstep(0.0, aa * 1.5, abs(r - 1.0));
  vec3 c = mix(col, EDGE, ring) * max(inside, ring);
  outColor = vec4(c, max(inside, ring));
}`;

class Globe {
  constructor(canvas) {
    this.canvas = canvas;
    const gl = canvas.getContext("webgl2", { antialias: false, alpha: true, premultipliedAlpha: true });
    if (!gl) throw new Error("WebGL2 is not available in this browser.");
    this.gl = gl;
    const sh = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
    gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, "aPos");
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.u = {};
    for (const n of ["uRes", "uR", "uPx", "uE", "uN", "uC", "uSun", "uMap", "uZone", "uRelief", "uFlat", "uMapSize"])
      this.u[n] = gl.getUniformLocation(prog, n);
    gl.uniform1i(this.u.uMap, 0);
    gl.uniform1i(this.u.uZone, 1);
    gl.uniform1i(this.u.uRelief, 2);
    this.maxTex = gl.getParameter(gl.MAX_TEXTURE_SIZE);
  }

  /** upload the zone raster in row chunks (keeps peak memory small) */
  uploadMap(zmap) {
    const gl = this.gl;
    const step = Math.max(1, Math.ceil(zmap.W / this.maxTex));
    const w = Math.floor(zmap.W / step), h = Math.floor(zmap.H / step);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.R16UI, w, h);
    setParams(gl, gl.NEAREST, gl.NEAREST, gl.CLAMP_TO_EDGE);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    const CH = 256, chunk = new Uint16Array(w * CH);
    for (let y0 = 0; y0 < h; y0 += CH) {
      const rows = Math.min(CH, h - y0);
      for (let k = 0; k < rows; k++) zmap.decodeRow((y0 + k) * step + (step >> 1), chunk, k * w, step);
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, y0, w, rows, gl.RED_INTEGER, gl.UNSIGNED_SHORT, chunk.subarray(0, w * rows));
    }
    gl.uniform2i(this.u.uMapSize, w, h);
  }

  /** shaded relief + land coverage, linearly filtered with mipmaps */
  uploadRelief({ w, h, rg, flat }) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, w, h, 0, gl.RG, gl.UNSIGNED_BYTE, rg);
    gl.generateMipmap(gl.TEXTURE_2D);
    setParams(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR, gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.uniform1f(this.u.uFlat, flat / 255);
  }

  /** per-zone data: Uint8Array RGBA, one texel per raster id */
  uploadZones(rgba, count) {
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE1);
    if (!this.zoneTex) {
      this.zoneTex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, this.zoneTex);
      gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8UI, count, 1);
      setParams(gl, gl.NEAREST, gl.NEAREST, gl.CLAMP_TO_EDGE);
    } else gl.bindTexture(gl.TEXTURE_2D, this.zoneTex);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, count, 1, gl.RGBA_INTEGER, gl.UNSIGNED_BYTE, rgba);
  }

  render(view) {
    const gl = this.gl, { canvas } = this, u = this.u;
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    const { E, N, C } = basis(view.lon, view.lat);
    gl.uniform2f(u.uRes, canvas.width, canvas.height);
    gl.uniform1f(u.uR, view.radius * view.dpr);
    gl.uniform1f(u.uPx, view.dpr);
    gl.uniform3fv(u.uE, E); gl.uniform3fv(u.uN, N); gl.uniform3fv(u.uC, C);
    gl.uniform3fv(u.uSun, lonLatToVec(view.sun.lon, view.sun.lat));
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

function setParams(gl, min, mag, wrap) {
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, min);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, mag);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
}

const RAD = Math.PI / 180;
function lonLatToVec(lon, lat) {
  const l = lon * RAD, p = lat * RAD;
  return [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)];
}
function basis(lon, lat) {
  const l = lon * RAD, p = lat * RAD;
  return {
    E: [-Math.sin(l), Math.cos(l), 0],
    N: [-Math.sin(p) * Math.cos(l), -Math.sin(p) * Math.sin(l), Math.cos(p)],
    C: [Math.cos(p) * Math.cos(l), Math.cos(p) * Math.sin(l), Math.sin(p)],
  };
}
/** screen offset (css px, y down, from globe centre) -> {lon, lat} or null */
function unprojectScreen(dx, dy, view) {
  const x = dx / view.radius, y = -dy / view.radius, d = x * x + y * y;
  if (d > 1) return null;
  const { E, N, C } = basis(view.lon, view.lat), z = Math.sqrt(1 - d);
  const P = [0, 1, 2].map(i => x * E[i] + y * N[i] + z * C[i]);
  return { lon: Math.atan2(P[1], P[0]) / RAD, lat: Math.asin(Math.max(-1, Math.min(1, P[2]))) / RAD };
}

window.TZG = window.TZG || {};
Object.assign(TZG, { Globe, unprojectScreen });
})();
