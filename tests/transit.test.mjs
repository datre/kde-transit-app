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

// Helpers for the split return format: legVehiclePosition returns
// {vehicle, routeData} and parseResponse returns {vehicles, routeData}.
// These wrappers extract the lightweight vehicle list for simpler assertions.
function legPos(leg, trip, nowMs) {
    const r = Transitous.legVehiclePosition(leg, trip, nowMs);
    return r === null ? null : r.vehicle;
}
function parseResp(data, nowMs) {
    return Transitous.parseResponse(data, nowMs).vehicles;
}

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
// Transitous tests
// ---------------------------------------------------------------------------

test("transitous mapMode maps MOTIS modes to internal vehicle types", () => {
    assert.equal(Transitous.mapMode("SUBURBAN"), "SBAHN");
    assert.equal(Transitous.mapMode("RAIL"), "SBAHN");
    assert.equal(Transitous.mapMode("SUBWAY"), "UBAHN");
    assert.equal(Transitous.mapMode("METRO"), "UBAHN");
    assert.equal(Transitous.mapMode("TRAM"), "TRAM");
    assert.equal(Transitous.mapMode("BUS"), "BUS");
    assert.equal(Transitous.mapMode("FERRY"), "FERRY");
    assert.equal(Transitous.mapMode("unknown"), "UNKNOWN");
    assert.equal(Transitous.mapMode(""), "");
});

test("transitous legStopSequence builds ordered stops from from/intermediateStops/to", () => {
    const leg = {
        from: { name: "A", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
        intermediateStops: [
            { name: "B", lat: 48.005, lon: 11.005, arrival: "2025-01-15T10:00:00Z", departure: "2025-01-15T10:01:00Z" },
            { name: "C", lat: 48.008, lon: 11.008, arrival: "2025-01-15T10:03:00Z", departure: "2025-01-15T10:04:00Z" }
        ],
        to: { name: "D", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" }
    };
    const stops = Transitous.legStopSequence(leg);
    assert.equal(stops.length, 4);
    assert.equal(stops[0].latitude, 48.0);
    assert.equal(stops[1].latitude, 48.005);
    assert.equal(stops[2].latitude, 48.008);
    assert.equal(stops[3].latitude, 48.01);
    assert.equal(stops[0].departureMs, Date.parse("2025-01-15T09:55:00Z"));
    assert.equal(stops[3].arrivalMs, Date.parse("2025-01-15T10:05:00Z"));
});

test("transitous legStopSequence skips stops with missing coordinates", () => {
    const leg = {
        from: { name: "A", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
        intermediateStops: [
            { name: "NoCoords" },
            { name: "B", lat: 48.005, lon: 11.005, arrival: "2025-01-15T10:00:00Z" }
        ],
        to: { name: "C", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" }
    };
    const stops = Transitous.legStopSequence(leg);
    assert.equal(stops.length, 3);
});

test("transitous legVehiclePosition interpolates between adjacent stops, not full leg", () => {
    // Three stops: A (dep 09:55), B (arr 10:00, dep 10:01), C (arr 10:05).
    const leg = {
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z", scheduledDeparture: "2025-01-15T09:55:00Z" },
        intermediateStops: [
            { name: "B", stopId: "sB", lat: 48.005, lon: 11.005, arrival: "2025-01-15T10:00:00Z", departure: "2025-01-15T10:01:00Z" }
        ],
        to: { name: "C", stopId: "sC", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" },
        mode: "SUBURBAN",
        routeShortName: "S3"
    };
    // At 10:03, vehicle is moving between B (dep 10:01) and C (arr 10:05).
    // Fraction = (10:03 - 10:01) / (10:05 - 10:01) = 2/4 = 0.5
    // Position = midpoint of B and C, NOT somewhere along the full A→C leg.
    const movingMs = Date.parse("2025-01-15T10:03:00Z");
    const moving = legPos(leg, { id: "t1" }, movingMs);
    assert.notEqual(moving, null);
    assert.equal(moving.line, "S3");
    assert.equal(moving.type, "SBAHN");
    assert.ok(Math.abs(moving.latitude - 48.0075) < 1e-6);
    assert.ok(Math.abs(moving.longitude - 11.0075) < 1e-6);

    // At 09:57, vehicle is moving between A (dep 09:55) and B (arr 10:00).
    // Fraction = (09:57 - 09:55) / (10:00 - 09:55) = 2/5 = 0.4
    const earlyMs = Date.parse("2025-01-15T09:57:00Z");
    const early = legPos(leg, { id: "t1" }, earlyMs);
    assert.notEqual(early, null);
    assert.ok(Math.abs(early.latitude - 48.002) < 1e-6);
    assert.ok(Math.abs(early.longitude - 11.002) < 1e-6);
});

test("transitous legVehiclePosition returns null when dwellings at a stop", () => {
    const dwellMs = Date.parse("2025-01-15T10:00:30Z");
    const leg = {
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
        intermediateStops: [
            { name: "B", stopId: "sB", lat: 48.005, lon: 11.005, arrival: "2025-01-15T10:00:00Z", departure: "2025-01-15T10:01:00Z" }
        ],
        to: { name: "C", stopId: "sC", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" },
        mode: "BUS",
        routeShortName: "52"
    };
    // At 10:00:30 the vehicle is at stop B (arrived 10:00, departs 10:01).
    // No segment matches because: A.dep <= now <= B.arr fails (now > B.arr),
    // and B.dep <= now <= C.arr fails (now < B.dep).
    const vehicle = legPos(leg, null, dwellMs);
    assert.equal(vehicle, null);
});

test("transitous legVehiclePosition returns null before departure and after arrival", () => {
    const leg = {
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
        to: { name: "B", stopId: "sB", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" },
        mode: "BUS",
        routeShortName: "52"
    };
    assert.equal(legPos(leg, null, Date.parse("2025-01-15T09:50:00Z")), null);
    assert.equal(legPos(leg, null, Date.parse("2025-01-15T10:10:00Z")), null);
});

test("transitous legVehiclePosition returns null for cancelled legs and trips", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const leg = {
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
        to: { name: "B", stopId: "sB", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" },
        mode: "BUS",
        routeShortName: "52"
    };
    assert.equal(legPos({ ...leg, cancelled: true }, null, nowMs), null);
    assert.equal(legPos(leg, { id: "t1", cancelled: true }, nowMs), null);
});

test("transitous legVehiclePosition computes delay from scheduled vs realtime departure", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const leg = {
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0,
                departure: "2025-01-15T09:58:00Z", scheduledDeparture: "2025-01-15T09:55:00Z" },
        to: { name: "B", stopId: "sB", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:08:00Z" },
        mode: "TRAM",
        routeShortName: "17"
    };
    const vehicle = legPos(leg, null, nowMs);
    assert.notEqual(vehicle, null);
    assert.equal(vehicle.delayMinutes, 3);
    assert.equal(vehicle.type, "TRAM");
});

test("transitous parseResponse handles nested trips with legs using stop times", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const data = {
        trips: [
            {
                id: "trip1",
                mode: "BUS",
                cancelled: false,
                legs: [
                    {
                        from: { name: "A", stopId: "s1", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
                        to: { name: "B", stopId: "s2", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" },
                        mode: "BUS",
                        routeShortName: "52"
                    },
                    {
                        from: { name: "B", stopId: "s2", lat: 48.01, lon: 11.01, departure: "2025-01-15T10:05:00Z" },
                        to: { name: "C", stopId: "s3", lat: 48.02, lon: 11.02, arrival: "2025-01-15T10:15:00Z" },
                        mode: "BUS",
                        routeShortName: "52"
                    }
                ]
            },
            {
                id: "trip2",
                mode: "SUBWAY",
                cancelled: false,
                legs: [
                    {
                        from: { name: "X", stopId: "s4", lat: 48.1, lon: 11.1,
                                departure: "2025-01-15T09:58:00Z", scheduledDeparture: "2025-01-15T09:55:00Z" },
                        to: { name: "Y", stopId: "s5", lat: 48.11, lon: 11.11, arrival: "2025-01-15T10:02:00Z" },
                        mode: "SUBWAY",
                        routeShortName: "U3"
                    }
                ]
            }
        ]
    };
    const vehicles = parseResp(data, nowMs);
    // trip1 leg1 is active (now is between 09:55 and 10:05).
    // trip1 leg2 hasn't started yet (departs 10:05).
    // trip2 leg1 is active (now is between 09:58 and 10:02).
    assert.equal(vehicles.length, 2);
    const lines = vehicles.map((v) => v.line).sort();
    assert.deepEqual(lines, ["52", "U3"]);
    const u3 = vehicles.find((v) => v.line === "U3");
    assert.equal(u3.type, "UBAHN");
    assert.equal(u3.delayMinutes, 3);
});

test("transitous parseResponse handles flat leg arrays", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const data = [
        {
            from: { name: "A", stopId: "s1", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
            to: { name: "B", stopId: "s2", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" },
            mode: "TRAM",
            routeShortName: "17"
        }
    ];
    const vehicles = parseResp(data, nowMs);
    assert.equal(vehicles.length, 1);
    assert.equal(vehicles[0].line, "17");
    assert.equal(vehicles[0].type, "TRAM");
});

test("transitous parseResponse deduplicates vehicles at the same position", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const leg = {
        from: { name: "A", stopId: "s1", lat: 48.0, lon: 11.0, departure: "2025-01-15T09:55:00Z" },
        to: { name: "B", stopId: "s2", lat: 48.01, lon: 11.01, arrival: "2025-01-15T10:05:00Z" },
        mode: "BUS",
        routeShortName: "52"
    };
    const data = {
        trips: [
            { id: "t1", legs: [leg] },
            { id: "t2", legs: [{ ...leg }] }
        ]
    };
    const vehicles = parseResp(data, nowMs);
    assert.equal(vehicles.length, 1);
});

test("transitous parseResponse handles empty and malformed data", () => {
    assert.deepEqual(parseResp(null, 0), []);
    assert.deepEqual(parseResp({}, 0), []);
    assert.deepEqual(parseResp({ trips: [] }, 0), []);
    assert.deepEqual(parseResp([], 0), []);
});

test("transitous legVehiclePosition handles leg-level departure/arrival times", () => {
    // Times on the leg, not on the places — common in /map/trips responses.
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const leg = {
        from: { name: "A", stopId: "sA", latitude: 48.0, longitude: 11.0 },
        to: { name: "B", stopId: "sB", latitude: 48.01, longitude: 11.01 },
        departure: "2025-01-15T09:55:00Z",
        arrival: "2025-01-15T10:05:00Z",
        mode: "SUBURBAN",
        routeShortName: "S3"
    };
    const vehicle = legPos(leg, { id: "t1" }, nowMs);
    assert.notEqual(vehicle, null);
    assert.equal(vehicle.line, "S3");
    assert.equal(vehicle.type, "SBAHN");
    // Halfway between A and B.
    assert.ok(Math.abs(vehicle.latitude - 48.005) < 1e-6);
    assert.ok(Math.abs(vehicle.longitude - 11.005) < 1e-6);
});

test("transitous legVehiclePosition handles latitude/longitude coordinate names", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const leg = {
        from: { name: "A", stopId: "sA", latitude: 48.0, longitude: 11.0,
                departure: "2025-01-15T09:55:00Z" },
        to: { name: "B", stopId: "sB", latitude: 48.01, longitude: 11.01,
              arrival: "2025-01-15T10:05:00Z" },
        mode: "BUS",
        routeShortName: "52"
    };
    const vehicle = legPos(leg, null, nowMs);
    assert.notEqual(vehicle, null);
    assert.ok(Math.abs(vehicle.latitude - 48.005) < 1e-6);
    assert.ok(Math.abs(vehicle.longitude - 11.005) < 1e-6);
});

test("transitous legVehiclePosition handles startTime/endTime field names", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const leg = {
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0 },
        to: { name: "B", stopId: "sB", lat: 48.01, lon: 11.01 },
        startTime: "2025-01-15T09:55:00Z",
        endTime: "2025-01-15T10:05:00Z",
        mode: "TRAM",
        routeShortName: "17"
    };
    const vehicle = legPos(leg, null, nowMs);
    assert.notEqual(vehicle, null);
    assert.equal(vehicle.line, "17");
    assert.equal(vehicle.type, "TRAM");
});

// ---------------------------------------------------------------------------
// Transitous polyline path-following tests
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

test("transitous cumulativeDistances computes along-path distances", () => {
    // Simple L-shaped path: (0,0) -> (0,1) -> (1,1). At equator cos(lat)≈1.
    const points = [[0, 0], [0, 1], [1, 1]];
    const cum = Transitous.cumulativeDistances(points);
    assert.equal(cum.length, 3);
    assert.equal(cum[0], 0);
    assert.ok(Math.abs(cum[1] - 1.0) < 1e-9);
    assert.ok(Math.abs(cum[2] - 2.0) < 1e-9);
});

test("transitous nearestDistanceOnPath projects stops onto the path", () => {
    // Straight horizontal path along lat=48 from lon=11.0 to lon=11.01.
    const points = [[48.0, 11.0], [48.0, 11.005], [48.0, 11.01]];
    const cum = Transitous.cumulativeDistances(points);
    // A stop exactly on the path at lon=11.003 should project to ~30% along.
    const d = Transitous.nearestDistanceOnPath(points, cum, 48.0, 11.003);
    assert.ok(!isNaN(d));
    assert.ok(d > 0 && d < cum[cum.length - 1]);
    // A stop slightly off the path should still project onto the nearest segment.
    const d2 = Transitous.nearestDistanceOnPath(points, cum, 48.001, 11.007);
    assert.ok(!isNaN(d2));
    assert.ok(d2 > d); // further along the path
});

test("transitous pointAtDistance returns correct points along the path", () => {
    const points = [[48.0, 11.0], [48.0, 11.01]];
    const cum = Transitous.cumulativeDistances(points);
    const total = cum[cum.length - 1];
    // Start.
    const start = Transitous.pointAtDistance(points, cum, 0);
    assert.ok(Math.abs(start[0] - 48.0) < 1e-9);
    assert.ok(Math.abs(start[1] - 11.0) < 1e-9);
    // Middle.
    const mid = Transitous.pointAtDistance(points, cum, total / 2);
    assert.ok(Math.abs(mid[0] - 48.0) < 1e-9);
    assert.ok(Math.abs(mid[1] - 11.005) < 1e-9);
    // End.
    const end = Transitous.pointAtDistance(points, cum, total);
    assert.ok(Math.abs(end[0] - 48.0) < 1e-9);
    assert.ok(Math.abs(end[1] - 11.01) < 1e-9);
    // Beyond end clamps to last point.
    const beyond = Transitous.pointAtDistance(points, cum, total * 2);
    assert.ok(Math.abs(beyond[1] - 11.01) < 1e-9);
});

test("transitous legVehiclePosition follows polyline path between stops", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    // Stops A and B are at the ends of an L-shaped path.
    // Straight line A→B would cut the corner; the polyline goes via the corner.
    const corner = [48.0, 11.01];   // corner point
    const stopA = [48.0, 11.0];
    const stopB = [48.01, 11.01];
    const pathPoints = [stopA, corner, stopB];
    const encoded = encodePolyline(pathPoints, 6);

    const leg = {
        from: { name: "A", stopId: "sA", lat: stopA[0], lon: stopA[1],
                departure: "2025-01-15T09:55:00Z" },
        to: { name: "B", stopId: "sB", lat: stopB[0], lon: stopB[1],
              arrival: "2025-01-15T10:05:00Z" },
        legGeometry: { points: encoded },
        mode: "SUBURBAN",
        routeShortName: "S3"
    };

    // Halfway through time → halfway along the PATH (not straight line).
    // Path: A(48.0,11.0) → corner(48.0,11.01) → B(48.01,11.01).
    // Total path length ≈ 0.01 (lon) + 0.01 (lat, scaled by cos(48°)≈0.669 for lon).
    // Actually cum uses cos(lat) for lon scaling. Let me just verify the point
    // is ON the path (either on segment A→corner or corner→B), not on the
    // straight line A→B.
    const vehicle = legPos(leg, { id: "t1" }, nowMs);
    assert.notEqual(vehicle, null);

    // The straight line from A to B at fraction 0.5 would be (48.005, 11.005).
    // The path at fraction 0.5 should be at or near the corner (48.0, 11.01)
    // or on one of the two segments — definitely NOT at (48.005, 11.005)
    // unless the path happens to pass through it.
    const straightLat = 48.005;
    const straightLon = 11.005;
    const distToStraight = Math.abs(vehicle.latitude - straightLat)
        + Math.abs(vehicle.longitude - straightLon);
    // The vehicle should NOT be on the straight line (the path detours via corner).
    // Allow some tolerance since the exact midpoint depends on distance scaling.
    assert.ok(distToStraight > 0.001,
        `expected vehicle off straight line, got (${vehicle.latitude}, ${vehicle.longitude})`);

    // The vehicle should be on one of the two path segments.
    const onSegment1 = Math.abs(vehicle.latitude - 48.0) < 1e-4 &&
        vehicle.longitude >= 11.0 && vehicle.longitude <= 11.01;
    const onSegment2 = Math.abs(vehicle.longitude - 11.01) < 1e-4 &&
        vehicle.latitude >= 48.0 && vehicle.latitude <= 48.01;
    assert.ok(onSegment1 || onSegment2,
        `expected vehicle on path, got (${vehicle.latitude}, ${vehicle.longitude})`);
});

test("transitous legVehiclePosition falls back to straight line when polyline is absent", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    const leg = {
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0,
                departure: "2025-01-15T09:55:00Z" },
        to: { name: "B", stopId: "sB", lat: 48.01, lon: 11.01,
              arrival: "2025-01-15T10:05:00Z" },
        // No legGeometry.
        mode: "BUS",
        routeShortName: "52"
    };
    const vehicle = legPos(leg, null, nowMs);
    assert.notEqual(vehicle, null);
    // Straight line midpoint.
    assert.ok(Math.abs(vehicle.latitude - 48.005) < 1e-6);
    assert.ok(Math.abs(vehicle.longitude - 11.005) < 1e-6);
});

test("transitous legVehiclePosition falls back when polyline does not match stops", () => {
    const nowMs = Date.parse("2025-01-15T10:00:00Z");
    // Polyline is somewhere completely different from the stops (>2km away).
    const farAwayPath = encodePolyline([[49.0, 12.0], [49.01, 12.01]], 6);
    const leg = {
        from: { name: "A", stopId: "sA", lat: 48.0, lon: 11.0,
                departure: "2025-01-15T09:55:00Z" },
        to: { name: "B", stopId: "sB", lat: 48.01, lon: 11.01,
              arrival: "2025-01-15T10:05:00Z" },
        legGeometry: { points: farAwayPath },
        mode: "BUS",
        routeShortName: "52"
    };
    const vehicle = legPos(leg, null, nowMs);
    assert.notEqual(vehicle, null);
    // Should fall back to straight line between the actual stops.
    assert.ok(Math.abs(vehicle.latitude - 48.005) < 1e-6);
    assert.ok(Math.abs(vehicle.longitude - 11.005) < 1e-6);
});
