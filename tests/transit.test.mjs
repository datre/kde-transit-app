import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const codeDir = join(dirname(fileURLToPath(import.meta.url)), "..", "contents", "code");

// QML library files start with .pragma/.import directives. Strip them and inject the imports as parameters.
function load(name, imports = {}) {
    const source = readFileSync(join(codeDir, name), "utf8")
        .replace(/^\.pragma library\s*$/m, "")
        .replace(/^\.import .*$/gm, "");
    const exported = [...source.matchAll(/^function (\w+)\(/gm)].map((match) => match[1]);
    const aliases = Object.keys(imports);
    const factory = new Function(...aliases, `${source}\nreturn { ${exported.join(", ")} };`);
    return factory(...aliases.map((alias) => imports[alias]));
}

const Geo = load("geo.js");
const Transit = load("transit.js");
const Geops = load("geops.js", { Geo });
const Mvg = load("mvg.js", { Geo });
const Tiles = load("tiles.js");

test("world-pixel and EPSG:3857 conversions round-trip at Marienplatz", () => {
    const zoom = 14;
    const [mercatorX, mercatorY] = Geo.worldToMercator(
        Geo.lonToWorldX(11.575421, zoom), Geo.latToWorldY(48.137245, zoom), zoom);
    const back = Geo.mercatorToLatLon(mercatorX, mercatorY);
    assert.ok(Math.abs(back.latitude - 48.137245) < 1e-9);
    assert.ok(Math.abs(back.longitude - 11.575421) < 1e-9);
});

test("pointAlongLine and fractionAt interpolate along the route", () => {
    const line = [[0, 0], [10, 0], [10, 10]];
    assert.deepEqual(Geo.pointAlongLine(line, 0.5), [10, 0]);
    assert.deepEqual(Geo.pointAlongLine(line, 0.75), [10, 5]);

    const intervals = [[1000, 0, 0], [2000, 1, 0]];
    assert.equal(Geo.fractionAt(intervals, 1500), 0.5);
    assert.equal(Geo.fractionAt(intervals, 500), null);
    assert.equal(Geo.fractionAt(intervals, 2500), null);
});

test("geOps BBOX command and frame parsing", () => {
    assert.equal(Geops.bboxCommand({ left: 1, bottom: 2, right: 3, top: 4 }, 14), "BBOX 1 2 3 4 14 mots=rail");

    const feature = {
        type: "Feature",
        geometry: { type: "LineString", coordinates: [[0, 0], [1, 1]] },
        properties: { train_id: "sbm_1", line: { name: "S4" }, time_intervals: [[1000, 0, 0], [2000, 1, 0]] }
    };
    const frame = JSON.stringify({
        source: "buffer",
        content: [
            { source: "partial_trajectory_sbm_1_14", content: feature },
            null,
            { source: "deleted_vehicles", content: "sbm_2" }
        ]
    });
    const events = Geops.parseEvents(frame);
    assert.deepEqual(events.map((event) => [event.type, event.id]), [["vehicle", "sbm_1"], ["deleted", "sbm_2"]]);
    assert.deepEqual(Geops.parseEvents("not json"), []);
});

test("geOps vehicle position is S-Bahn only, interpolated, with delay converted to minutes", () => {
    const toMercator = (lat, lon) => [
        6378137 * lon * Math.PI / 180,
        6378137 * Math.log(Math.tan(Math.PI / 4 + lat * Math.PI / 360))
    ];
    const [x1, y1] = toMercator(48.13, 11.56);
    const [x2, y2] = toMercator(48.14, 11.58);
    const feature = {
        type: "Feature",
        geometry: { type: "LineString", coordinates: [[x1, y1], [x2, y2]] },
        properties: {
            train_id: "sbm_1",
            line: { name: "S4" },
            delay: 180000,
            state: "DRIVING",
            time_intervals: [[1000, 0, 0], [3000, 1, 0]]
        }
    };
    const position = Geops.vehiclePosition(feature, 2000);
    assert.equal(position.line, "S4");
    assert.equal(position.delayMinutes, 3);
    assert.ok(Math.abs(position.longitude - 11.57) < 1e-6);
    assert.ok(position.latitude > 48.13 && position.latitude < 48.14);

    const tram = { ...feature, properties: { ...feature.properties, line: { name: "U3" } } };
    assert.equal(Geops.vehiclePosition(tram, 2000), null);
});

test("MVG departures are normalised, sorted and de-duplicated", () => {
    const payload = [
        { label: "S4", transportType: "SBAHN", destination: "Herrsching", plannedDepartureTime: 600000,
          realtimeDepartureTime: 780000, realtime: true, delayInMinutes: 3, platform: 2,
          infos: [{ message: "Signal defect" }] },
        { label: "U3", transportType: "UBAHN", destination: "Moosach", plannedDepartureTime: 300000,
          realtimeDepartureTime: 300000, realtime: true, delayInMinutes: -1 },
        { label: "U3", transportType: "UBAHN", destination: "Moosach", plannedDepartureTime: 300000,
          realtimeDepartureTime: 300000, realtime: true, delayInMinutes: -1 },
        { label: "52", transportType: "BUS", destination: "Tierpark", plannedDepartureTime: 900000, realtime: false }
    ];
    const previousRequest = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = class {
        open(method, url) {
            this.url = url;
        }
        send() {
            this.readyState = 4;
            this.status = 200;
            this.responseText = JSON.stringify(payload);
            this.onreadystatechange();
        }
    };
    try {
        let result = null;
        Mvg.departures({ id: "de:09162:2" }, (error, list) => {
            assert.equal(error, null);
            result = list;
        });
        assert.deepEqual(result.map((departure) => departure.line), ["U3", "S4", "52"]);
        assert.equal(result[0].delayMinutes, -1);
        assert.equal(result[1].delayMinutes, 3);
        assert.equal(result[1].platform, "2");
        assert.equal(result[1].info, "Signal defect");
        assert.equal(result[2].realtime, false);
        assert.equal(result[2].delayMinutes, 0);
    } finally {
        globalThis.XMLHttpRequest = previousRequest;
    }
});

test("delay status and relative time follow live data", () => {
    const nowMs = 0;
    const late = { realtime: true, delayMinutes: 3, cancelled: false, expectedMs: 5 * 60000 };
    assert.deepEqual(Transit.delayStatus(late), { text: "+3 min", tone: "late" });
    assert.equal(Transit.relativeTime(late, nowMs), "5 min");

    const departed = { realtime: true, delayMinutes: 0, cancelled: false, expectedMs: -10000 };
    assert.equal(Transit.relativeTime(departed, nowMs), "Now");

    const cancelled = { realtime: true, delayMinutes: 0, cancelled: true, expectedMs: 60000 };
    assert.equal(Transit.delayStatus(cancelled).tone, "bad");
    assert.equal(Transit.delayStatus({ realtime: false, cancelled: false }).text, "Planned");
});

test("toBase64 matches the standard encoding used for tile data: URLs", () => {
    for (const length of [0, 1, 2, 3, 4, 50]) {
        const bytes = Uint8Array.from({ length }, (_, index) => (index * 37 + 11) % 256);
        assert.equal(Tiles.toBase64(bytes), Buffer.from(bytes).toString("base64"));
    }
});

test("nearby stations merge the probes around a stop, drop duplicates and the stop itself, nearest first", () => {
    const stop = { id: "de:09162:2", latitude: 48.137245, longitude: 11.575421 };
    const stationsPerProbe = [
        [{ globalId: "de:09162:2", name: "Marienplatz", latitude: 48.137245, longitude: 11.575421, transportTypes: ["SBAHN"] },
         { globalId: "de:09162:3", name: "Isartor", latitude: 48.1333, longitude: 11.5811, transportTypes: ["SBAHN"] }],
        [{ globalId: "de:09162:3", name: "Isartor", latitude: 48.1333, longitude: 11.5811, transportTypes: ["SBAHN"] },
         { globalId: "de:09162:1", name: "Karlsplatz (Stachus)", latitude: 48.1398, longitude: 11.5655, transportTypes: ["SBAHN"] }],
        [{ globalId: "de:09162:112", name: "Viktualienmarkt", latitude: 48.135, longitude: 11.576, transportTypes: ["BUS"] }],
        [{ globalId: "de:09162:1", name: "Karlsplatz (Stachus)", latitude: 48.1398, longitude: 11.5655, transportTypes: ["SBAHN"] }],
        [{ globalId: "de:09162:100", name: "München Hbf", latitude: 48.1402, longitude: 11.56, transportTypes: ["SBAHN"] }]
    ];
    let calls = 0;
    const previousRequest = globalThis.XMLHttpRequest;
    globalThis.XMLHttpRequest = class {
        open(method, url) {
            this.url = url;
        }
        send() {
            this.readyState = 4;
            this.status = 200;
            this.responseText = JSON.stringify(stationsPerProbe[calls++]);
            this.onreadystatechange();
        }
    };
    try {
        let result = null;
        Mvg.nearbyStations(stop, (error, list) => {
            assert.equal(error, null);
            result = list;
        });
        assert.equal(calls, 5);
        assert.deepEqual(result.map((station) => station.id),
            ["de:09162:112", "de:09162:3", "de:09162:1", "de:09162:100"]);
        assert.ok(result[0].distance < result[1].distance);
    } finally {
        globalThis.XMLHttpRequest = previousRequest;
    }
});
