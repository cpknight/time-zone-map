# Time Zones

An interactive dark-mode globe of the world's current time zones, with terrain shading and clear zone borders. It's a static site in plain JavaScript and WebGL2, with no libraries, no build tools to run it, and no API keys.

**Live demo: [cpknight.github.io/time-zone-map](https://cpknight.github.io/time-zone-map/)**

![Screenshot: a globe centred on Africa and Europe. Algeria is hovered, and every UTC+01:00 zone is highlighted in blue.](docs/screenshot.png)

## Features

- **Zone details on hover.** Hover a zone to see its place name, official IANA name (for example `America/New_York`), long name (for example "Eastern Standard Time"), local time and date, UTC offset, whether daylight saving is in effect, and the date and time of the next offset change.
- **Same-offset highlighting.** Every other zone on the same UTC offset lights up too, with an outline around the whole group.
- **Starts at your location.** The globe centres on your system's time zone and outlines it in amber. If your system is set to UTC (or another `Etc/*` zone), nothing is highlighted and you get a neutral world view.
- **UTC clock.** A large UTC clock sits at the top of the page.
- **Readable map.**
  - Alternating land shades for each whole-hour offset.
  - A warm tint on zones with :30 and :45 offsets.
  - Bright borders where the offset changes, lighter borders where neighbours share one.
  - Nautical time zones over the open ocean.
  - Slight darkening on the night side.
- **Navigation.** Drag to rotate, scroll or pinch to zoom (1–8×), double-click to fly somewhere. It works with touch and the keyboard.
- **Opens from disk.** Double-click `index.html` and it runs. Any static host works too, such as GitHub Pages.

## Run

Use the [live demo](https://cpknight.github.io/time-zone-map/), or open `index.html` in a browser. It works straight from disk (`file://`) and from any static web server. It needs WebGL2, which every current browser has.

## Controls

| Input | Action |
|---|---|
| Drag | Rotate the globe (it keeps some momentum when you let go) |
| Scroll / pinch | Zoom toward the cursor |
| Double-click | Fly to that point |
| Arrow keys | Pan |
| `+` / `−` | Zoom |
| `H` | Return home to your system's time zone |
| `0` | World view |

## Where the data comes from

| What | Source | How it stays current |
|---|---|---|
| Current time, UTC offset, DST, next change, zone names | The browser's built-in IANA tz database (`Intl`) | Updated with the browser and OS |
| Zone boundaries | [timezone-boundary-builder](https://github.com/evansiroky/timezone-boundary-builder), from © OpenStreetMap contributors | Rebuild the data (below) |
| Zone aliases (for example `Asia/Calcutta` → `Asia/Kolkata`) | [IANA tzdata](https://www.iana.org/time-zones) `Link` lines | Same rebuild |
| Terrain shading and coastline | [Natural Earth](https://www.naturalearthdata.com/) shaded relief, land and lakes | Same rebuild |

Offsets and DST rules are never stored in this project. They're always computed by the browser, so any law change reaches the map as soon as your browser or OS updates.

The zone boundaries are pre-built into `data/tzdata.js`. The page checks GitHub's public API (at most once every 12 hours) for a newer boundary release. If there is one, it says so in the bottom-right corner.

### Rebuild the data

Requires Node.js 18 or later. There are no npm dependencies.

```sh
node scripts/build-data.mjs           # downloads into .cache/ (about 140 MB), then builds
node scripts/build-data.mjs --force   # download again even if cached
```

The script:

1. Fetches the latest timezone-boundary-builder release (`timezones-with-oceans.geojson.zip`), the latest IANA tzdata, and the Natural Earth layers.
2. Rasterises the zone polygons into an 8192×4096 grid of zone IDs, run-length encoded.
3. Rasterises the coastline into a 5400×2700 land mask, and adds downsampled terrain shading.
4. Writes everything (gzipped, base64) into `data/tzdata.js`, about 3.3 MB.

That output is a plain script rather than a JSON file because browsers block `fetch()` on `file://` pages.

The script only rewrites `data/tzdata.js` when the data itself has changed. A rebuild with no upstream changes leaves the file untouched, apart from never updating its build timestamp.

### Automatic updates

A GitHub Actions workflow ([`.github/workflows/update-data.yml`](.github/workflows/update-data.yml)) runs the rebuild every Monday at 06:17 UTC. When the boundaries, tz aliases or Natural Earth data have changed, it commits the new `data/tzdata.js` and redeploys the live demo. Otherwise it does nothing. You can also start it by hand from the **Actions** tab, using **Update map data → Run workflow**.

## How it works

The globe is drawn by a single WebGL2 fragment shader:

- **Projection.** Each screen pixel is inverse-projected (orthographic) to a latitude and longitude, then looked up in an integer zone-ID texture. Nothing has to clip polygons.
- **Borders.** The shader compares each pixel's zone with eight neighbouring samples. This keeps borders sharp and smooth at every zoom level.
- **Hover.** Detecting which zone is under the mouse runs the same projection in JavaScript and does a binary search in the run-length-encoded grid.

| File | Purpose |
|---|---|
| `index.html`, `css/style.css` | Page layout and styling |
| `js/globe.js` | WebGL renderer: projection, zone and terrain textures, borders, highlights |
| `js/data.js` | Unpacks `data/tzdata.js` and finds which zone is under the cursor |
| `js/tz.js` | Offsets, DST, next transition and zone names, all from `Intl` |
| `js/sun.js` | Where the sun is overhead, for the night shading |
| `js/main.js` | View state, input, the clocks and the tooltip |
| `scripts/build-data.mjs` | Data pipeline, with its own ZIP, TAR, TIFF and polygon-fill code |

## License

- **Code:** [MIT](LICENSE).
- **Bundled data (`data/tzdata.js`):** contains zone boundaries derived from OpenStreetMap, available under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/). See [`data/LICENSE.md`](data/LICENSE.md) for that and for the other (public-domain) data sources.
