// Classic script (no modules) so the page also works when opened from file://.
(() => {
// Time-zone rules come from the browser's own IANA database (Intl / ICU), which is
// updated with the browser and OS — so offsets and DST always follow the latest
// rules the platform knows about. Nothing here is hard-coded per zone.

const fmtCache = new Map();
let links = {};

function setLinks(l) { links = l || {}; }

/** follow tzdata Link chains to the canonical zone name */
function canonical(tz) {
  let seen = 0;
  while (links[tz] && seen++ < 8) tz = links[tz];
  return tz;
}

function formatters(tz) {
  let f = fmtCache.get(tz);
  if (f !== undefined) return f;
  f = null;
  for (const name of [tz, canonical(tz)]) {
    try {
      f = {
        name,
        offset: new Intl.DateTimeFormat("en-US", { timeZone: name, timeZoneName: "longOffset" }),
        long: new Intl.DateTimeFormat("en-US", { timeZone: name, timeZoneName: "long" }),
        generic: new Intl.DateTimeFormat("en-US", { timeZone: name, timeZoneName: "longGeneric" }),
        clock: new Intl.DateTimeFormat("en-GB", {
          timeZone: name, hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit",
          weekday: "short", day: "2-digit", month: "short", year: "numeric",
        }),
      };
      break;
    } catch { f = null; }
  }
  fmtCache.set(tz, f);
  return f;
}

function supported(tz) { return !!formatters(tz); }

/** UTC offset in minutes at `date`, or NaN if the browser does not know the zone */
function offsetMinutes(tz, date = new Date()) {
  const f = formatters(tz);
  if (!f) return NaN;
  const part = f.offset.formatToParts(date).find(p => p.type === "timeZoneName")?.value || "GMT";
  const m = /GMT([+-−])(\d{1,2})(?::?(\d{2}))?/.exec(part);
  if (!m) return 0;
  const v = Number(m[2]) * 60 + Number(m[3] || 0);
  return m[1] === "+" ? v : -v;
}

function longName(tz, date = new Date()) {
  const f = formatters(tz);
  if (!f) return "";
  const get = fmt => fmt.formatToParts(date).find(p => p.type === "timeZoneName")?.value || "";
  const n = get(f.long);
  if (!/^GMT/.test(n)) return n;
  const g = get(f.generic);              // e.g. "Syria Time" when no standard/daylight name exists
  return /^GMT/.test(g) ? "" : g;
}

function clockParts(tz, date = new Date()) {
  const f = formatters(tz);
  if (!f) return null;
  const o = {};
  for (const p of f.clock.formatToParts(date)) o[p.type] = p.value;
  return {
    time: `${o.hour}:${o.minute}:${o.second}`,
    date: `${o.weekday} ${o.day} ${o.month} ${o.year}`,
  };
}

const MINUS = "−";
function formatOffset(min, prefix = "UTC") {
  if (!Number.isFinite(min)) return `${prefix} ??`;
  const s = min < 0 ? MINUS : "+", a = Math.abs(min);
  return `${prefix}${s}${String(Math.floor(a / 60)).padStart(2, "0")}:${String(a % 60).padStart(2, "0")}`;
}

const MIL = { 0: "Z", 1: "A", 2: "B", 3: "C", 4: "D", 5: "E", 6: "F", 7: "G", 8: "H", 9: "I", 10: "K", 11: "L", 12: "M",
  "-1": "N", "-2": "O", "-3": "P", "-4": "Q", "-5": "R", "-6": "S", "-7": "T", "-8": "U", "-9": "V", "-10": "W", "-11": "X", "-12": "Y" };
const NATO = { A: "ALPHA", B: "BRAVO", C: "CHARLIE", D: "DELTA", E: "ECHO", F: "FOXTROT", G: "GOLF", H: "HOTEL", I: "INDIA",
  K: "KILO", L: "LIMA", M: "MIKE", N: "NOVEMBER", O: "OSCAR", P: "PAPA", Q: "QUEBEC", R: "ROMEO", S: "SIERRA", T: "TANGO",
  U: "UNIFORM", V: "VICTOR", W: "WHISKEY", X: "X-RAY", Y: "YANKEE", Z: "ZULU" };

/** military zone letter for whole-hour offsets, e.g. "R ROMEO" */
function militaryZone(min) {
  if (!Number.isFinite(min) || min % 60 !== 0) return null;
  const l = MIL[min / 60];
  return l ? { letter: l, word: NATO[l] } : null;
}

/** is daylight-saving (or other seasonal shift) in effect right now? */
function isDst(tz, date = new Date()) {
  const y = date.getUTCFullYear();
  const jan = offsetMinutes(tz, new Date(Date.UTC(y, 0, 1))), jul = offsetMinutes(tz, new Date(Date.UTC(y, 6, 1)));
  if (jan === jul) return false;
  return offsetMinutes(tz, date) > Math.min(jan, jul);
}

const transCache = new Map();
/** next offset change within ~13 months: { at: Date, offset } or null */
function nextTransition(tz, now = new Date()) {
  const c = transCache.get(tz);
  if (c && c.validUntil > now) return c.value;
  const DAY = 86400000, start = offsetMinutes(tz, now);
  let value = null;
  if (Number.isFinite(start)) {
    let t0 = now.getTime();
    for (let i = 0; i < 400; i++) {
      const t1 = t0 + DAY;
      if (offsetMinutes(tz, new Date(t1)) !== start) {
        let lo = Math.floor(t0 / 60000), hi = Math.ceil(t1 / 60000);   // binary search, whole minutes
        while (hi - lo > 1) {
          const mid = (lo + hi) >> 1;
          if (offsetMinutes(tz, new Date(mid * 60000)) === start) lo = mid; else hi = mid;
        }
        value = { at: new Date(hi * 60000), offset: offsetMinutes(tz, new Date(hi * 60000)) };
        break;
      }
      t0 = t1;
    }
  }
  transCache.set(tz, { value, validUntil: value ? value.at : new Date(now.getTime() + DAY) });
  return value;
}

/** a system zone name that carries no geographic meaning (UTC, Etc/GMT+3, …) */
function isNonGeographic(tz) {
  return !tz || /^(Etc\/|UTC$|UCT$|GMT|Zulu$|Universal$|Greenwich$|Z$)/i.test(tz);
}

/** "America/Argentina/Buenos_Aires" -> "AMERICA / ARGENTINA / BUENOS AIRES" */
function prettyId(tz) {
  return tz.replace(/_/g, " ").split("/").join(" / ").toUpperCase();
}

window.TZG = window.TZG || {};
TZG.tz = { setLinks, canonical, supported, offsetMinutes, longName, clockParts, formatOffset, militaryZone, isDst, nextTransition, isNonGeographic, prettyId };
})();
