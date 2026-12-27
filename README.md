# Transit Board

A Plasma 6 widget with the same structure and look as [Skycast Weather](../kde-weather-app). It shows live departures and delays for Munich public transport (S-Bahn, U-Bahn, trams and buses), including regional district buses outside Munich city. It also shows a zoomable OpenStreetMap with nearby stops and live vehicle positions for all transport modes.

## Features

- Search for a stop, station or address; saved stops appear as pills.
- Departures refresh every 30 seconds; relative times update every 15 seconds.
- Up to 12 departures shown initially, picked round-robin per line and direction so infrequent buses are not crowded out by frequent S-Bahn trains. A **Show more** button expands the list in steps of 12.
- Line badges coloured by transport type, delay badges (on time / late / early / cancelled / planned), platform and disruption notes.
- Regional buses outside Munich city (e.g. lines 217/220/221 at Unterhaching) via the MVV EFA endpoint, queried directly — no proxy needed.
- Live map (toggle in settings, default on) with nearby stops, pan/zoom, a recenter button and an adjustable height.
- Live vehicle positions for **all transport modes** (S-Bahn, U-Bahn, tram, bus) via [Transitous](https://transitous.org) — free, no API key needed. Positions are estimated from realtime schedule data. Vehicles are moved along their tracks locally (1 second by default, no request at all) while the API itself is polled every two minutes, which keeps the widget well inside the API's rate limit. Both intervals and the map height are settings. Click a vehicle to see its line, destination, stop sequence and track line.

## Data sources

- **Departures, delays and stops:** the MVG (Münchner Verkehrsgesellschaft) API that mvg.de uses. It is not a documented public API, so it can change without notice.
- **Regional buses:** MVV's EFA departure monitor endpoint (`efa-alt.mvv-muenchen.de`). Same stop IDs as MVG. The endpoint is undocumented and unofficial; MVV's official API is closed beta. MVG entries win for lines it knows (they carry realtime data), and EFA adds only the lines MVG does not have.
- **Live vehicle positions:** [Transitous](https://transitous.org) (`api.transitous.org`), a free community-run MOTIS-based routing API that aggregates GTFS-RT data. No API key required. Each `/map/trips` response describes hops between consecutive stops operating in the requested viewport and time window, with each hop's track geometry, so a vehicle is placed by interpolating along its hop between the hop's stops — estimated, not raw GPS, but always on the track. Selecting a vehicle immediately stitches the available hops, then makes one cached, on-demand `/trip` request for that trip's complete stop sequence and track line. There is no background prefetch and routine map polling is unchanged. Every stop on the selected route is labelled. Covers all modes: S-Bahn, U-Bahn, tram and bus; long-distance services (ICE, FlixBus, flights) are filtered out.
- **Map:** © OpenStreetMap contributors, from tile.openstreetmap.org. Tile requests send an identifying User-Agent, as the [tile usage policy](https://operations.osmfoundation.org/policies/tiles/) requires. For a public release, use a commercial tile provider instead (see `tileUrl` in `contents/code/geo.js`).

## Settings

- **Show live map** — turn the map on or off.
- **Map height** — height of the map in pixels (140–800), independent of the rest of the widget.
- **Move vehicles every** — how often vehicle positions are advanced along their tracks (1–30 s). Costs no requests.
- **Fetch live data every** — how often the map API is queried (30–900 s, default 2 min). Keep it at 2 minutes or more; shorter intervals get rate-limited (HTTP 429) and are backed off automatically.

## Requirements

- Plasma 6.
- For previewing: `plasmoidviewer` from `plasma6-sdk`.

## Install

```sh
kpackagetool6 --type Plasma/Applet --install /path/to/kde-transit-app
```

You can also use **Install Widget From Local File...** with `transit-board.plasmoid`. Upgrade with `--upgrade`, and remove with:

```sh
kpackagetool6 --type Plasma/Applet --remove org.example.transitboard
```

To preview without installing:

```sh
plasmoidviewer -a /path/to/kde-transit-app
```

Or use the included update script to upgrade an existing installation and restart plasmashell:

```sh
./update.sh
```

## Usage

- Use the magnifier to search for a stop, station or address, then click a result to add it. Saved stops appear as pills; click one to show its departures.
- The trash icon removes the selected stop.
- Departures refresh every 30 seconds, and relative times update every 15 seconds.
- The departure list shows 12 entries initially, picked round-robin per line so infrequent buses stay visible. Click **Show more** to expand by 12 more.
- When the map is enabled (default on), drag to pan. Zoom with the mouse wheel, a double-click, or the + and − buttons. The pin button recenters on the stop. Live vehicles are interpolated locally at the configured interval (default 1 s) and refetched at the configured interval (default 2 min); a 429 from the API is honoured via its Retry-After header and slows the polling down.
- To toggle the map, right-click the widget, choose **Configure…**, and open **General**.

## Adding other networks

A network is a JavaScript module in `contents/code/` that exports three functions:

- `searchStops(query, onDone)`
- `nearbyStations(stop, onDone)`
- `departures(stop, onDone)`

Each callback is called as `onDone(error, result)`. Stops are objects with `network`, `id`, `name`, `place`, `latitude`, `longitude` and `transportTypes`. Register the module in the `networks` map in `contents/ui/main.qml`. Stored stops keep their `network` id, so existing stops keep working. Vehicle labels and colours are in `VEHICLE_STYLES` in `contents/code/transit.js`.

## Development

- `node --test tests/` runs the unit tests for the map projection, MVG/MVV/Transitous parsing, polyline decoding, and tile encoding.
- `node tools/verify-parse.mjs` replays a saved `/map/trips` response (drop one in as `sample-live.json`) through the real parser to check that vehicles land on their tracks.
- `qmllint6 -I /usr/lib64/qt6/qml contents/ui/*.qml contents/config/config.qml` lints the QML. The `Plasmoid.configuration` warnings it reports are expected, because `kcfg` keys only exist at runtime.
