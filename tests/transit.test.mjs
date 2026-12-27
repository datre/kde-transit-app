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
const Mvg = load("mvg.js", { Geo });
const Mvv = load("mvv.js");
const Transitous = load("transitous.js", { Geo });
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

test("selectDisplayDepartures picks round-robin per line+direction so infrequent lines stay visible", () => {
    const departures = [
        { line: "S3", destination: "Mammendorf", expectedMs: 300000 },
        { line: "S3", destination: "Mammendorf", expectedMs: 600000 },
        { line: "220", destination: "Unterhaching", expectedMs: 900000 },
        { line: "S3", destination: "Mammendorf", expectedMs: 900000 },
        { line: "S3", destination: "Holzkirchen", expectedMs: 1200000 },
        { line: "S3", destination: "Mammendorf", expectedMs: 1500000 },
    ];
    const selected = Transit.selectDisplayDepartures(departures, 3);
    assert.equal(selected.length, 3);
    assert.deepEqual(selected.map((d) => d.line), ["S3", "220", "S3"]);
    assert.deepEqual(selected.map((d) => d.expectedMs), [300000, 900000, 1200000]);

    const all = Transit.selectDisplayDepartures(departures, 100);
    assert.equal(all.length, 6);
    assert.deepEqual(all.map((d) => d.expectedMs), [300000, 600000, 900000, 900000, 1200000, 1500000]);

    assert.deepEqual(Transit.selectDisplayDepartures([], 12), []);
});

test("MVV EFA departures are parsed, de-duplicated and sorted", () => {
    const payload = {
        stopEvents: [
            {
                transportation: {
                    disassembledName: "220",
                    number: "220",
                    destination: { name: "Unterhaching" },
                    product: { name: "Bus" }
                },
                departureTimePlanned: "2025-01-15T10:30:00.000+01:00",
                departureTimeEstimated: "2025-01-15T10:33:00.000+01:00",
                location: { properties: { platform: "B" } }
            },
            {
                transportation: {
                    disassembledName: "220",
                    number: "220",
                    destination: { name: "Unterhaching" },
                    product: { name: "Bus" }
                },
                departureTimePlanned: "2025-01-15T10:30:00.000+01:00",
                departureTimeEstimated: "2025-01-15T10:33:00.000+01:00"
            },
            {
                transportation: {
                    disassembledName: "S3",
                    number: "S3",
                    destination: { name: "Mammendorf" },
                    product: { name: "S-Bahn" }
                },
                departureTimePlanned: "2025-01-15T10:25:00.000+01:00"
            }
        ]
    };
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
        Mvv.departures({ id: "de:09184:2376" }, (error, list) => {
            assert.equal(error, null);
            result = list;
        });
        assert.equal(result.length, 2);
        assert.equal(result[0].line, "S3");
        assert.equal(result[0].type, "SBAHN");
        assert.equal(result[0].realtime, false);
        assert.equal(result[1].line, "220");
        assert.equal(result[1].type, "BUS");
        assert.equal(result[1].realtime, true);
        assert.equal(result[1].delayMinutes, 3);
        assert.equal(result[1].platform, "B");
    } finally {
        globalThis.XMLHttpRequest = previousRequest;
    }
});

test("mergeDepartures prefers MVG lines and adds only lines MVG does not have", () => {
    const mvg = [
        { line: "S3", destination: "Mammendorf", expectedMs: 300000 },
        { line: "X204", destination: "Munich", expectedMs: 600000 },
    ];
    const efa = [
        { line: "S3", destination: "Mammendorf", expectedMs: 310000 },
        { line: "220", destination: "Unterhaching", expectedMs: 900000 },
        { line: "X204", destination: "Munich", expectedMs: 610000 },
    ];
    const merged = Mvv.mergeDepartures(mvg, efa);
    assert.equal(merged.length, 3);
    assert.deepEqual(merged.map((d) => d.line), ["S3", "X204", "220"]);
    assert.equal(merged[0].expectedMs, 300000);
    assert.equal(merged[1].expectedMs, 600000);
    assert.equal(merged[2].expectedMs, 900000);
});


// ---------------------------------------------------------------------------
// Transitous tests — matched against the live /map/trips API response format:
// flat array of entries, each {trips:[{tripId,displayName}], mode, distance,
// from:{name,stopId,lat,lon}, to:{...}, departure, arrival, scheduledDeparture,
// scheduledArrival, realTime, polyline}
// ---------------------------------------------------------------------------

// Helper: encode a polyline at the given precision (standard Google algorithm).
function encodePolyline(points, precision) {
    const factor = Math.pow(10, precision);
    let output = "";
    let prevLat = 0;
    let prevLon = 0;
    function encodeValue(value) {
        let v = value < 0 ? ~(value << 1) : value << 1;
        let out = "";
        while (v >= 0x20) {
            out += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
            v >>= 5;
        }
        out += String.fromCharCode(v + 63);
        return out;
    }
    for (const [lat, lon] of points) {
        const ilat = Math.round(lat * factor);
        const ilon = Math.round(lon * factor);
        output += encodeValue(ilat - prevLat);
        output += encodeValue(ilon - prevLon);
        prevLat = ilat;
        prevLon = ilon;
    }
    return output;
}

// Build a /map/trips entry in the actual API format.
function makeEntry(overrides = {}) {
    return Object.assign({
        trips: [{ tripId: "trip1", displayName: "S3" }],
        mode: "SUBURBAN",
        distance: 5000,
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0 },
        to: { name: "B", stopId: "sB", lat: 48.01, lon: 11.01 },
        departure: "2025-01-15T09:55:00Z",
        arrival: "2025-01-15T10:05:00Z",
        scheduledDeparture: "2025-01-15T09:55:00Z",
        scheduledArrival: "2025-01-15T10:05:00Z",
        realTime: true,
        polyline: encodePolyline([[48.0, 11.0], [48.005, 11.005], [48.01, 11.01]], 6)
    }, overrides);
}

test("transitous mapMode maps MOTIS modes to internal vehicle types", () => {
    assert.equal(Transitous.mapMode("SUBURBAN"), "SBAHN");
    assert.equal(Transitous.mapMode("REGIONAL_RAIL"), "SBAHN");
    assert.equal(Transitous.mapMode("SUBWAY"), "UBAHN");
    assert.equal(Transitous.mapMode("TRAM"), "TRAM");
    assert.equal(Transitous.mapMode("BUS"), "BUS");
    assert.equal(Transitous.mapMode("COACH"), "BUS");
    assert.equal(Transitous.mapMode("AIRPLANE"), "AIRPLANE");
});

test("transitous isDisplayMode filters to local transit modes", () => {
    assert.equal(Transitous.isDisplayMode("BUS"), true);
    assert.equal(Transitous.isDisplayMode("TRAM"), true);
    assert.equal(Transitous.isDisplayMode("SUBWAY"), true);
    assert.equal(Transitous.isDisplayMode("SUBURBAN"), true);
    assert.equal(Transitous.isDisplayMode("REGIONAL_RAIL"), true);
    assert.equal(Transitous.isDisplayMode("AIRPLANE"), false);
    assert.equal(Transitous.isDisplayMode("HIGHSPEED_RAIL"), false);
    assert.equal(Transitous.isDisplayMode("NIGHT_RAIL"), false);
});

test("transitous decodePolyline round-trips precision-6 encoded polylines", () => {
    const original = [[48.0, 11.0], [48.001, 11.002], [48.005, 11.001]];
    const encoded = encodePolyline(original, 6);
    const decoded = Transitous.decodePolyline(encoded, 6);
    assert.equal(decoded.length, 3);
    for (let i = 0; i < original.length; i++) {
        assert.ok(Math.abs(decoded[i][0] - original[i][0]) < 1e-6);
        assert.ok(Math.abs(decoded[i][1] - original[i][1]) < 1e-6);
    }
    assert.deepEqual(Transitous.decodePolyline("", 6), []);
    assert.deepEqual(Transitous.decodePolyline(null, 6), []);
});

test("transitous entryPolyline reads the polyline string field", () => {
    const encoded = encodePolyline([[48.0, 11.0], [48.01, 11.01]], 6);
    const points = Transitous.entryPolyline({ polyline: encoded });
    assert.equal(points.length, 2);
    assert.ok(Math.abs(points[0][0] - 48.0) < 1e-6);
    assert.ok(Math.abs(points[1][0] - 48.01) < 1e-6);
    // Also handles legGeometry.points for /trip responses.
    const points2 = Transitous.entryPolyline({ legGeometry: { points: encoded } });
    assert.equal(points2.length, 2);
    // Returns null when no polyline field is present.
    assert.equal(Transitous.entryPolyline({}), null);
    assert.equal(Transitous.entryPolyline({ polyline: "" }), null);
});

test("transitous cumulativeDistances computes along-path distances", () => {
    const points = [[0, 0], [0, 1], [1, 1]];
    const cum = Transitous.cumulativeDistances(points);
    assert.equal(cum.length, 3);
    assert.equal(cum[0], 0);
    assert.ok(Math.abs(cum[1] - 1.0) < 1e-9);
    assert.ok(Math.abs(cum[2] - 2.0) < 1e-9);
});

test("transitous pointAtFraction interpolates along the path", () => {
    const points = [[48.0, 11.0], [48.0, 11.01]];
    const cum = Transitous.cumulativeDistances(points);
    const start = Transitous.pointAtFraction(points, cum, 0);
    assert.ok(Math.abs(start[0] - 48.0) < 1e-9);
    assert.ok(Math.abs(start[1] - 11.0) < 1e-9);
    const mid = Transitous.pointAtFraction(points, cum, 0.5);
    assert.ok(Math.abs(mid[1] - 11.005) < 1e-9);
    const end = Transitous.pointAtFraction(points, cum, 1);
    assert.ok(Math.abs(end[1] - 11.01) < 1e-9);
});

test("transitous nearestDistanceOnPath projects points onto the path", () => {
    const points = [[48.0, 11.0], [48.0, 11.005], [48.0, 11.01]];
    const cum = Transitous.cumulativeDistances(points);
    const d = Transitous.nearestDistanceOnPath(points, cum, 48.0, 11.003);
    assert.ok(!isNaN(d));
    assert.ok(d > 0 && d < cum[cum.length - 1]);
});

test("transitous entryVehiclePosition interpolates along polyline by time", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z"); // halfway through
    const entry = makeEntry();
    const result = Transitous.entryVehiclePosition(entry, nowMs, null);
    assert.notEqual(result, null);
    const v = result.vehicle;
    assert.equal(v.id, "trip1");
    assert.equal(v.tripId, "trip1");
    assert.equal(v.line, "S3");
    assert.equal(v.type, "SBAHN");
    assert.equal(v.destination, "B");
    // Position should be on the polyline (which goes through 48.005, 11.005).
    assert.ok(v.latitude >= 48.0 && v.latitude <= 48.01);
    assert.ok(v.longitude >= 11.0 && v.longitude <= 11.01);
    // Route data includes the polyline for track drawing.
    assert.ok(result.routeData.polyline !== null);
    assert.equal(result.routeData.polyline.length, 3);
});

test("transitous entryVehiclePosition returns null for inactive trips", () => {
    const entry = makeEntry();
    // Before departure.
    assert.equal(Transitous.entryVehiclePosition(entry, Date.parse("2025-01-15T09:50:00Z"), null), null);
    // After arrival.
    assert.equal(Transitous.entryVehiclePosition(entry, Date.parse("2025-01-15T10:10:00Z"), null), null);
});

test("transitous entryVehiclePosition returns null for non-display modes", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const entry = makeEntry({ mode: "AIRPLANE" });
    assert.equal(Transitous.entryVehiclePosition(entry, nowMs, null), null);
    const entry2 = makeEntry({ mode: "HIGHSPEED_RAIL" });
    assert.equal(Transitous.entryVehiclePosition(entry2, nowMs, null), null);
});

test("transitous entryVehiclePosition computes delay from scheduled times", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const entry = makeEntry({
        departure: "2025-01-15T09:58:00Z",
        scheduledDeparture: "2025-01-15T09:55:00Z"
    });
    const result = Transitous.entryVehiclePosition(entry, nowMs, null);
    assert.notEqual(result, null);
    assert.equal(result.vehicle.delayMinutes, 3);
});

test("transitous entryVehiclePosition uses cached stops for segment-accurate positioning", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const entry = makeEntry();
    // Cached stops with intermediate stop at 48.005, 11.005.
    const cachedStops = [
        { name: "A", latitude: 48.0, longitude: 11.0, arrivalMs: NaN, departureMs: Date.parse("2025-01-15T09:55:00Z") },
        { name: "Mid", latitude: 48.005, longitude: 11.005, arrivalMs: Date.parse("2025-01-15T10:00:00Z"), departureMs: Date.parse("2025-01-15T10:01:00Z") },
        { name: "B", latitude: 48.01, longitude: 11.01, arrivalMs: Date.parse("2025-01-15T10:05:00Z"), departureMs: NaN }
    ];
    // At 10:00:00 the vehicle just arrived at Mid — it should be AT the mid stop.
    const result = Transitous.entryVehiclePosition(entry, nowMs, cachedStops);
    assert.notEqual(result, null);
    // The vehicle should be at or very near the mid stop (48.005, 11.005).
    assert.ok(Math.abs(result.vehicle.latitude - 48.005) < 0.001);
    assert.ok(Math.abs(result.vehicle.longitude - 11.005) < 0.001);
    // Segment index should point to the A→Mid segment (just arrived).
    assert.equal(result.routeData.segmentIndex, 0);
    // Stops should be the full cached sequence, not just from/to.
    assert.equal(result.routeData.stops.length, 3);
});

test("transitous parseResponse handles the flat array format", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const data = [
        makeEntry(),
        makeEntry({
            trips: [{ tripId: "trip2", displayName: "U6" }],
            mode: "SUBWAY",
            from: { name: "X", stopId: "sX", lat: 48.1, lon: 11.1 },
            to: { name: "Y", stopId: "sY", lat: 48.11, lon: 11.11 }
        }),
        makeEntry({
            trips: [{ tripId: "trip3", displayName: "BQ1943" }],
            mode: "AIRPLANE" // should be filtered out
        })
    ];
    const result = Transitous.parseResponse(data, nowMs);
    assert.equal(result.vehicles.length, 2);
    assert.equal(result.vehicles[0].id, "trip1");
    assert.equal(result.vehicles[1].id, "trip2");
    assert.equal(result.vehicles[1].type, "UBAHN");
    // routeData is keyed by tripId.
    assert.ok(result.routeData["trip1"] !== undefined);
    assert.ok(result.routeData["trip2"] !== undefined);
    assert.ok(result.routeData["trip3"] === undefined);
});

test("transitous parseResponse deduplicates by tripId", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const entry = makeEntry();
    const data = [entry, Object.assign({}, entry)];
    const result = Transitous.parseResponse(data, nowMs);
    assert.equal(result.vehicles.length, 1);
});

test("transitous parseResponse handles empty and malformed data", () => {
    assert.deepEqual(Transitous.parseResponse(null, 0).vehicles, []);
    assert.deepEqual(Transitous.parseResponse({}, 0).vehicles, []);
    assert.deepEqual(Transitous.parseResponse([], 0).vehicles, []);
    assert.deepEqual(Transitous.parseResponse({ trips: [] }, 0).vehicles, []);
});

test("transitous parseResponse skips inactive trips", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const data = [
        makeEntry({ departure: "2025-01-15T08:00:00Z", arrival: "2025-01-15T08:30:00Z" }), // past
        makeEntry({ trips: [{ tripId: "trip2", displayName: "S3" }] }) // active
    ];
    const result = Transitous.parseResponse(data, nowMs);
    assert.equal(result.vehicles.length, 1);
    assert.equal(result.vehicles[0].id, "trip2");
});

test("transitous parseTripStops flattens legs into a stop sequence", () => {
    const data = {
        legs: [
            {
                mode: "SUBURBAN",
                from: { name: "A", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
                intermediateStops: [
                    { name: "Mid", lat: 48.005, lon: 11.005, arrival: "2025-01-15T10:00:00Z", departure: "2025-01-15T10:01:00Z" }
                ],
                to: { name: "B", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" },
                departure: "2025-01-15T09:55:00Z",
                arrival: "2025-01-15T10:05:00Z"
            }
        ]
    };
    const stops = Transitous.parseTripStops(data);
    assert.equal(stops.length, 3);
    assert.equal(stops[0].name, "A");
    assert.equal(stops[1].name, "Mid");
    assert.equal(stops[2].name, "B");
    assert.equal(stops[0].departureMs, Date.parse("2025-01-15T09:55:00Z"));
    assert.equal(stops[2].arrivalMs, Date.parse("2025-01-15T10:05:00Z"));
});

test("transitous parseTripStops skips walk legs and deduplicates boundaries", () => {
    const data = {
        legs: [
            { mode: "WALK", from: { name: "Start", lat: 48.0, lon: 11.0 }, to: { name: "A", lat: 48.001, lon: 11.001 } },
            {
                mode: "BUS",
                from: { name: "A", lat: 48.001, lon: 11.001, departure: "2025-01-15T10:00:00Z" },
                to: { name: "B", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:10:00Z" }
            },
            {
                mode: "BUS",
                from: { name: "B", lat: 48.01, lon: 11.01, departure: "2025-01-15T10:10:00Z" },
                to: { name: "C", lat: 48.02, lon: 11.02, arrival: "2025-01-15T10:20:00Z" }
            }
        ]
    };
    const stops = Transitous.parseTripStops(data);
    // Walk leg skipped, B appears once (deduplicated at leg boundary).
    assert.equal(stops.length, 3);
    assert.equal(stops[0].name, "A");
    assert.equal(stops[1].name, "B");
    assert.equal(stops[2].name, "C");
});
