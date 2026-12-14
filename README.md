# Transit Board

A Plasma 6 widget with the same structure and look as [Skycast Weather](../kde-weather-app). It shows live departures and delays for Munich public transport (S-Bahn, U-Bahn, trams and buses). For S-Bahn stops it also shows a zoomable OpenStreetMap preview with nearby S-Bahn stations and, if a geOps key is configured, the live position of S-Bahn trains.

## Data sources

- **Departures, delays and stops:** the MVG (Münchner Verkehrsgesellschaft) API that mvg.de uses. It is not a documented public API, so it can change without notice.
- **Live S-Bahn positions:** the geOps realtime API, which also powers the S-Bahn München live map. It needs a personal key. geOps offers free use for non-commercial purposes; request one from support@geops.io. Without a key the map still works, just without trains.
- **Map:** © OpenStreetMap contributors, from tile.openstreetmap.org. Tile requests send an identifying User-Agent, as the [tile usage policy](https://operations.osmfoundation.org/policies/tiles/) requires. For a public release, use a commercial tile provider instead (see `tileUrl` in `contents/code/geo.js`).

## Requirements

- Plasma 6.
- The Qt 6 QtWebSockets QML module (`qt6-websockets-imports` on openSUSE).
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

## Usage

- Use the magnifier to search for a stop, station or address, then click a result to add it. Saved stops appear as pills; click one to show its departures.
- The trash icon removes the selected stop.
- Departures refresh every 30 seconds, and relative times update every 15 seconds.
- On S-Bahn stops, drag the map to pan. Zoom with the mouse wheel, a double-click, or the + and − buttons. The pin button recenters on the stop.
- To add a geOps key, right-click the widget, choose **Configure…**, and open **General**.

## Adding other networks

A network is a JavaScript module in `contents/code/` that exports three functions:

- `searchStops(query, onDone)`
- `nearbyStations(stop, onDone)`
- `departures(stop, onDone)`

Each callback is called as `onDone(error, result)`. Stops are objects with `network`, `id`, `name`, `place`, `latitude`, `longitude` and `transportTypes`. Register the module in the `networks` map in `contents/ui/main.qml`. Stored stops keep their `network` id, so existing stops keep working. Vehicle labels and colours are in `VEHICLE_STYLES` in `contents/code/transit.js`.

## Development

- `node --test tests/` runs the unit tests for the map projection, geOps message handling, MVG parsing, and tile encoding.
- `qmllint6 -I /usr/lib64/qt6/qml contents/ui/*.qml contents/config/config.qml` lints the QML. The `Plasmoid.configuration` warnings it reports are expected, because `kcfg` keys only exist at runtime.
