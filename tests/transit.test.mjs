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

const from48 = { name: "A", lat: 48.0, lon: 11.0 };

test("transitous entryPolyline reads the polyline string field", () => {
    const encoded = encodePolyline([[48.0, 11.0], [48.01, 11.01]], 6);
    const points = Transitous.entryPolyline({ polyline: encoded, from: from48 });
    assert.equal(points.length, 2);
    assert.ok(Math.abs(points[0][0] - 48.0) < 1e-6);
    assert.ok(Math.abs(points[1][0] - 48.01) < 1e-6);
    // Also handles legGeometry.points for /trip responses.
    const points2 = Transitous.entryPolyline({ legGeometry: { points: encoded }, from: from48 });
    assert.equal(points2.length, 2);
    // Returns null when no polyline field is present.
    assert.equal(Transitous.entryPolyline({}), null);
    assert.equal(Transitous.entryPolyline({ polyline: "" }), null);
});

test("transitous polyline precision is detected from the entry's from place", () => {
    // Transitous encodes with 5 decimals; decoding with 6 puts every point an
    // order of magnitude off the map. Both must decode onto the same track.
    const shape = [[48.0, 11.0], [48.005, 11.005], [48.01, 11.01]];
    for (const precision of [5, 6]) {
        const points = Transitous.entryPolyline({
            polyline: encodePolyline(shape, precision), from: from48
        });
        assert.equal(points.length, 3, `precision ${precision}`);
        for (let i = 0; i < shape.length; i++) {
            assert.ok(Math.abs(points[i][0] - shape[i][0]) < 1e-4, `lat at ${precision}/${i}`);
            assert.ok(Math.abs(points[i][1] - shape[i][1]) < 1e-4, `lon at ${precision}/${i}`);
        }
    }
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

function hop(from, to, dep, arr, overrides = {}) {
    return makeEntry(Object.assign({
        from: { name: from[0], stopId: "s" + from[0], lat: from[1], lon: from[2] },
        to: { name: to[0], stopId: "s" + to[0], lat: to[1], lon: to[2] },
        departure: dep,
        arrival: arr,
        scheduledDeparture: dep,
        scheduledArrival: arr,
        // The live API encodes hop shapes with 5 decimal places.
        polyline: encodePolyline([from.slice(1), to.slice(1)], 5)
    }, overrides));
}

const threeHops = () => [
    hop(["A", 48.0, 11.0], ["B", 48.005, 11.005], "2025-01-15T09:55:00Z", "2025-01-15T10:00:00Z"),
    hop(["B", 48.005, 11.005], ["C", 48.01, 11.01], "2025-01-15T10:00:00Z", "2025-01-15T10:05:00Z"),
    hop(["C", 48.01, 11.01], ["D", 48.015, 11.015], "2025-01-15T10:05:00Z", "2025-01-15T10:10:00Z")
];

test("transitous parseResponse keeps one vehicle per trip from per-hop entries", () => {
    const nowMs = Date.parse("2025-01-15T10:02:00Z");
    const result = Transitous.parseResponse(threeHops(), nowMs);
    assert.equal(result.vehicles.length, 1);
    const vehicle = result.vehicles[0];
    assert.equal(vehicle.id, "trip1");
    // The active hop is B -> C, so the vehicle sits between them, not at A or D.
    assert.ok(vehicle.latitude >= 48.005 && vehicle.latitude <= 48.01);
    assert.ok(vehicle.longitude >= 11.005 && vehicle.longitude <= 11.01);
    assert.equal(vehicle.nextStop, "C");
});

test("transitous tripRoute stitches hops into the whole track line and stop list", () => {
    const nowMs = Date.parse("2025-01-15T10:02:00Z");
    Transitous.parseResponse(threeHops(), nowMs);
    const route = Transitous.tripRoute("trip1");
    assert.notEqual(route, null);
    assert.deepEqual(route.stops.map(s => s.name), ["A", "B", "C", "D"]);
    assert.equal(route.destination, "D");
    // Times make the direction obvious: A departs 09:55, D arrives 10:10.
    assert.equal(route.stops[0].departureMs, Date.parse("2025-01-15T09:55:00Z"));
    assert.equal(route.stops[1].arrivalMs, Date.parse("2025-01-15T10:00:00Z"));
    assert.equal(route.stops[1].departureMs, Date.parse("2025-01-15T10:00:00Z"));
    assert.equal(route.stops[3].arrivalMs, Date.parse("2025-01-15T10:10:00Z"));
    // The track line covers A to D.
    assert.ok(route.polyline.length >= 4);
    const first = route.polyline[0];
    const last = route.polyline[route.polyline.length - 1];
    assert.ok(Math.abs(first[0] - 48.0) < 1e-4 && Math.abs(first[1] - 11.0) < 1e-4);
    assert.ok(Math.abs(last[0] - 48.015) < 1e-4 && Math.abs(last[1] - 11.015) < 1e-4);
    // Unknown trips are reported as such rather than throwing.
    assert.equal(Transitous.tripRoute("nope"), null);
});

function fullTripPayload(precision = 6) {
    const shape = [[48.0, 11.0], [48.005, 11.005], [48.01, 11.01], [48.015, 11.015]];
    return {
        duration: 900,
        startTime: "2025-01-15T09:55:00Z",
        endTime: "2025-01-15T10:10:00Z",
        transfers: 0,
        legs: [{
            mode: "BUS",
            tripId: "trip1",
            routeShortName: "220",
            displayName: "Bus 220",
            headsign: "Unterhaching",
            from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0,
              departure: "2025-01-15T09:55:00Z" },
            intermediateStops: [
                { name: "B", stopId: "sB", lat: 48.005, lon: 11.005,
                  arrival: "2025-01-15T10:00:00Z", departure: "2025-01-15T10:01:00Z" },
                { name: "C", stopId: "sC", lat: 48.01, lon: 11.01,
                  arrival: "2025-01-15T10:05:00Z", departure: "2025-01-15T10:06:00Z" }
            ],
            to: { name: "D", stopId: "sD", lat: 48.015, lon: 11.015,
              arrival: "2025-01-15T10:10:00Z" },
            startTime: "2025-01-15T09:55:00Z",
            endTime: "2025-01-15T10:10:00Z",
            legGeometry: {
                points: encodePolyline(shape, precision),
                precision: precision,
                length: shape.length
            }
        }]
    };
}

test("transitous parseFullTrip keeps every intermediate stop and declared geometry precision", () => {
    for (const precision of [5, 6]) {
        const route = Transitous.parseFullTrip(fullTripPayload(precision), "trip1");
        assert.notEqual(route, null);
        assert.deepEqual(route.stops.map(s => s.name), ["A", "B", "C", "D"]);
        assert.deepEqual(route.stops.map(s => s.id), ["sA", "sB", "sC", "sD"]);
        assert.equal(route.destination, "Unterhaching");
        assert.equal(route.line, "220");
        assert.equal(route.type, "BUS");
        assert.equal(route.polyline.length, 4);
        const tolerance = precision === 5 ? 1e-5 : 1e-6;
        assert.ok(Math.abs(route.polyline[3][0] - 48.015) <= tolerance);
        assert.ok(Math.abs(route.polyline[3][1] - 11.015) <= tolerance);
        assert.equal(route.stops[1].arrivalMs, Date.parse("2025-01-15T10:00:00Z"));
        assert.equal(route.stops[1].departureMs, Date.parse("2025-01-15T10:01:00Z"));
    }
});

test("transitous parseFullTrip selects only the matching leg of an interlined response", () => {
    const payload = fullTripPayload();
    const other = Object.assign({}, payload.legs[0], {
        tripId: "other",
        routeShortName: "999",
        from: { name: "X", stopId: "sX", lat: 49.0, lon: 12.0 },
        intermediateStops: [],
        to: { name: "Y", stopId: "sY", lat: 49.01, lon: 12.01 }
    });
    payload.legs.unshift(other);
    const route = Transitous.parseFullTrip(payload, "trip1");
    assert.equal(route.line, "220");
    assert.deepEqual(route.stops.map(s => s.name), ["A", "B", "C", "D"]);
    // Without an exact match, multiple possible transit legs are ambiguous.
    assert.equal(Transitous.parseFullTrip(payload, "missing"), null);
});

test("transitous fetchFullTrip requests one detailed trip and parses its itinerary", () => {
    const payload = fullTripPayload();
    payload.legs[0].tripId = "trip 1";
    const previousRequest = globalThis.XMLHttpRequest;
    let requestedUrl = "";
    globalThis.XMLHttpRequest = class {
        open(method, url) {
            this.url = url;
            requestedUrl = url;
        }
        setRequestHeader() {}
        getResponseHeader() { return null; }
        send() {
            this.readyState = 4;
            this.status = 200;
            this.responseText = JSON.stringify(payload);
            this.onreadystatechange();
        }
    };
    try {
        let result = null;
        let failure = null;
        const xhr = Transitous.fetchFullTrip("trip 1", (error, route) => {
            failure = error;
            result = route;
        });
        assert.ok(xhr);
        assert.equal(failure, null);
        assert.deepEqual(result.stops.map(s => s.name), ["A", "B", "C", "D"]);
        assert.ok(requestedUrl.includes("tripId=trip%201"));
        assert.ok(requestedUrl.includes("detailedLegs=true"));
        assert.ok(requestedUrl.includes("joinInterlinedLegs=false"));
    } finally {
        globalThis.XMLHttpRequest = previousRequest;
    }
});

test("transitous tripRoute does not merge same-name stops with different IDs", () => {
    const first = hop(["A", 48.0, 11.0], ["Central", 48.005, 11.005],
        "2025-01-15T09:55:00Z", "2025-01-15T10:00:00Z", {
            to: { name: "Central", stopId: "sCentral1", lat: 48.005, lon: 11.005 }
        });
    const second = hop(["Central", 48.005, 11.005], ["C", 48.01, 11.01],
        "2025-01-15T10:00:00Z", "2025-01-15T10:05:00Z", {
            from: { name: "Central", stopId: "sCentral2", lat: 48.005, lon: 11.005 }
        });
    Transitous.parseResponse([first, second], Date.parse("2025-01-15T10:02:00Z"));
    const route = Transitous.tripRoute("trip1");
    assert.deepEqual(route.stops.map(s => s.id), ["sA", "sCentral1", "sCentral2", "sC"]);
    assert.deepEqual(route.stops.map(s => s.name), ["A", "Central", "Central", "C"]);
});

test("transitous parseResponse drops vehicles outside the requested bounds", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const inside = hop(["A", 48.0, 11.0], ["B", 48.01, 11.01],
        "2025-01-15T09:55:00Z", "2025-01-15T10:05:00Z");
    const far = hop(["X", 49.5, 12.5], ["Y", 49.51, 12.51],
        "2025-01-15T09:55:00Z", "2025-01-15T10:05:00Z",
        { trips: [{ tripId: "trip2", displayName: "RE1" }] });
    const bounds = { minLat: 47.9, minLon: 10.9, maxLat: 48.2, maxLon: 11.2 };
    const result = Transitous.parseResponse([inside, far], nowMs, bounds);
    assert.equal(result.vehicles.length, 1);
    assert.equal(result.vehicles[0].id, "trip1");
    // Without bounds both are kept.
    assert.equal(Transitous.parseResponse([inside, far], nowMs).vehicles.length, 2);
});

test("transitous parseResponse ignores long-distance coaches", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const coach = hop(["X", 48.0, 11.0], ["Y", 48.01, 11.01],
        "2025-01-15T09:00:00Z", "2025-01-15T12:00:00Z",
        { mode: "COACH", trips: [{ tripId: "flix", displayName: "N05" }] });
    assert.equal(Transitous.parseResponse([coach], nowMs).vehicles.length, 0);
});

test("transitous parseResponse reports a delay from the scheduled hop", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const late = hop(["A", 48.0, 11.0], ["B", 48.01, 11.01],
        "2025-01-15T09:58:00Z", "2025-01-15T10:05:00Z",
        { scheduledDeparture: "2025-01-15T09:55:00Z" });
    const result = Transitous.parseResponse([late], nowMs);
    assert.equal(result.vehicles.length, 1);
    assert.equal(result.vehicles[0].delayMinutes, 3);
});

test("transitous limitBounds keeps oversized queries within one request", () => {
    const big = { minLat: 47.9, minLon: 11.2, maxLat: 48.4, maxLon: 11.9 };
    const limited = Transitous.limitBounds(big);
    assert.ok(limited.maxLat - limited.minLat <= 0.12 + 1e-9);
    assert.ok(limited.maxLon - limited.minLon <= 0.12 + 1e-9);
    // The sub-box stays centred on the view.
    assert.ok(Math.abs((limited.minLat + limited.maxLat) / 2 - 48.15) < 1e-9);
    assert.ok(Math.abs((limited.minLon + limited.maxLon) / 2 - 11.55) < 1e-9);
    // A viewport that already fits is passed through unchanged.
    const small = { minLat: 48.13, minLon: 11.57, maxLat: 48.14, maxLon: 11.58 };
    assert.deepEqual(Transitous.limitBounds(small), small);
});

test("transitous refreshPositions moves vehicles without a new response", () => {
    // One response, reused: the API must not be asked again to animate a bus.
    Transitous.parseResponse(threeHops(), Date.parse("2025-01-15T10:01:00Z"));
    const early = Transitous.refreshPositions(Date.parse("2025-01-15T10:01:00Z"));
    const late = Transitous.refreshPositions(Date.parse("2025-01-15T10:04:00Z"));
    assert.equal(early.vehicles.length, 1);
    assert.equal(late.vehicles.length, 1);
    // B (48.005) -> C (48.01): the later moment must be further along the hop.
    assert.ok(late.vehicles[0].latitude > early.vehicles[0].latitude);
    assert.ok(late.vehicles[0].longitude > early.vehicles[0].longitude);
    assert.equal(late.vehicles[0].id, early.vehicles[0].id);
    // Once every hop has ended, nothing is left to place.
    assert.equal(Transitous.refreshPositions(Date.parse("2025-01-15T10:30:00Z")).vehicles.length, 0);
});

test("transitous refreshPositions matches a fresh parse of the same response", () => {
    // The locally advanced positions must equal what the same response would
    // produce if it had been fetched at that later moment.
    const later = Date.parse("2025-01-15T10:03:00Z");
    Transitous.parseResponse(threeHops(), Date.parse("2025-01-15T10:01:00Z"));
    const advanced = Transitous.refreshPositions(later);
    const fresh = Transitous.parseResponse(threeHops(), later);
    assert.equal(advanced.vehicles.length, fresh.vehicles.length);
    assert.equal(advanced.vehicles.length, 1);
    for (let i = 0; i < fresh.vehicles.length; i++) {
        assert.equal(advanced.vehicles[i].id, fresh.vehicles[i].id);
        assert.ok(Math.abs(advanced.vehicles[i].latitude - fresh.vehicles[i].latitude) < 1e-9);
        assert.ok(Math.abs(advanced.vehicles[i].longitude - fresh.vehicles[i].longitude) < 1e-9);
    }
});

test("transitous retryAfterSeconds reads the rate-limit header", () => {
    const withSeconds = { getResponseHeader: () => "120" };
    assert.equal(Transitous.retryAfterSeconds(withSeconds), 120);
    assert.equal(Transitous.retryAfterSeconds({ getResponseHeader: () => null }), 0);
    assert.equal(Transitous.retryAfterSeconds({ getResponseHeader: () => "0" }), 0);
    // A server that throws instead of answering must not break the request path.
    assert.equal(Transitous.retryAfterSeconds({ getResponseHeader: () => { throw new Error("no"); } }), 0);
    const date = new Date(Date.now() + 60000).toUTCString();
    const fromDate = Transitous.retryAfterSeconds({ getResponseHeader: () => date });
    assert.ok(fromDate > 0 && fromDate <= 60);
});
