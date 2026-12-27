.pragma library
.import "geo.js" as Geo

// Transitous (https://transitous.org) — free, open public transport routing API.
// Provides estimated live vehicle positions for all modes (S-Bahn, U-Bahn, tram, bus)
// without requiring an API key.
//
// API: GET https://api.transitous.org/api/v5/map/trips?min={lat},{lon}&max={lat},{lon}&zoom={z}&startTime={iso}&endTime={iso}
//
// Response format (verified against live API):
//   Flat array of trip entries. Each entry is a complete trip leg:
//   {
//     trips: [{tripId, displayName}],
//     mode: "BUS" | "TRAM" | "SUBWAY" | "SUBURBAN" | ...,
//     distance: meters,
//     from: {name, stopId, lat, lon},
//     to: {name, stopId, lat, lon},
//     departure, arrival: ISO timestamps (leg level),
//     scheduledDeparture, scheduledArrival: ISO timestamps,
//     realTime: bool,
//     polyline: "encoded google polyline string"  ← full route geometry
//   }
//
// There are NO intermediateStops in this response. Each entry spans the full
// trip from origin to destination. The polyline gives the exact route shape.
//
// Position estimation: interpolate along the polyline by time fraction.
// Since intermediate stop times are unknown, this is approximate (doesn't
// account for dwell times), but the vehicle always stays ON the track shape.
// For accurate stop-level positions, trip details are fetched on demand from
// /api/v6/trip?tripId=... and cached by the caller.

var BASE_URL = "https://api.transitous.org/api/v5/map/trips"
var TRIP_URL = "https://api.transitous.org/api/v6/trip"
var USER_AGENT = "TransitBoard-KDE/1.0 (https://github.com/datre/kde-transit-app)"
// How far ahead/behind the current time to look for active trips (ms).
var TIME_WINDOW_MS = 30 * 60000
// Diagnostic info from the last parse, shown in the UI.
var lastDebugInfo = ""

// Cache of decoded polylines keyed by the encoded string. Route geometry
// doesn't change between polls (or often for weeks), so decoding once and
// reusing avoids redundant CPU work on every 20-second refresh.
// Limited to 500 entries to bound memory; oldest entries are dropped.
var polylineCache = {}
var polylineCacheKeys = []
var POLYLINE_CACHE_MAX = 500

// Cache of cumulative distances keyed by the same encoded string.
var cumDistCache = {}

// Map MOTIS transit modes to our internal vehicle type keys.
function mapMode(mode) {
    var m = String(mode || "").toUpperCase()
    if (m === "SUBURBAN" || m === "RAIL" || m === "REGIONAL_RAIL" || m === "REGIONAL"
        || m === "LONG_DISTANCE" || m === "HIGHSPEED_RAIL" || m === "NIGHT_RAIL")
        return "SBAHN"
    if (m === "SUBWAY" || m === "METRO")
        return "UBAHN"
    if (m === "TRAM" || m === "LIGHT_RAIL")
        return "TRAM"
    if (m === "BUS" || m === "COACH")
        return "BUS"
    if (m === "FERRY")
        return "FERRY"
    if (m === "AIRPLANE")
        return "AIRPLANE"
    return m
}

// Modes we actually want to show on the map (skip airplanes, etc.).
function isDisplayMode(mode) {
    var m = String(mode || "").toUpperCase()
    return m === "BUS" || m === "TRAM" || m === "SUBWAY" || m === "SUBURBAN"
        || m === "REGIONAL_RAIL" || m === "REGIONAL" || m === "COACH"
        || m === "LIGHT_RAIL" || m === "METRO" || m === "FERRY"
}

// Parse an ISO 8601 timestamp to milliseconds. Returns NaN on failure.
function parseTime(isoString) {
    if (!isoString)
        return NaN
    var ms = Date.parse(isoString)
    return isNaN(ms) ? NaN : ms
}

// Extract lat/lon from a place object. Handles lat/lon and latitude/longitude.
function placeCoords(place) {
    if (!place)
        return null
    var lat = place.lat !== undefined ? place.lat
        : (place.latitude !== undefined ? place.latitude : NaN)
    var lon = place.lon !== undefined ? place.lon
        : (place.longitude !== undefined ? place.longitude : NaN)
    lat = Number(lat)
    lon = Number(lon)
    if (isNaN(lat) || isNaN(lon))
        return null
    return { latitude: lat, longitude: lon }
}

// ---------------------------------------------------------------------------
// Polyline decoding and along-path interpolation
// ---------------------------------------------------------------------------

// Decode a Google-encoded polyline string into an array of [lat, lon] pairs.
// Transitous/MOTIS uses precision 6 (coordinates multiplied by 1e6).
function decodePolyline(encoded, precision) {
    if (!encoded || encoded.length === 0)
        return []
    var factor = Math.pow(10, precision || 6)
    var points = []
    var index = 0
    var lat = 0
    var lon = 0
    while (index < encoded.length) {
        var result = 0
        var shift = 0
        var byte = 0
        do {
            byte = encoded.charCodeAt(index++) - 63
            result |= (byte & 0x1f) << shift
            shift += 5
        } while (byte >= 0x20 && index < encoded.length)
        lat += (result & 1) ? ~(result >> 1) : (result >> 1)

        result = 0
        shift = 0
        do {
            byte = encoded.charCodeAt(index++) - 63
            result |= (byte & 0x1f) << shift
            shift += 5
        } while (byte >= 0x20 && index < encoded.length)
        lon += (result & 1) ? ~(result >> 1) : (result >> 1)

        points.push([lat / factor, lon / factor])
    }
    return points
}

// Extract the route polyline from a map/trips entry.
// The field is `polyline` (encoded string directly on the entry).
// Also handles legGeometry.points and geometry.points for /trip responses.
// Results are cached by the encoded string since route geometry is stable.
function entryPolyline(entry) {
    var encoded = null
    if (typeof entry.polyline === "string")
        encoded = entry.polyline
    else if (entry.legGeometry && entry.legGeometry.points)
        encoded = entry.legGeometry.points
    else if (entry.geometry && entry.geometry.points)
        encoded = entry.geometry.points
    if (!encoded)
        return null

    // Check cache first.
    if (polylineCache[encoded] !== undefined)
        return polylineCache[encoded]

    var points = decodePolyline(encoded, 6)
    if (points.length < 2)
        points = decodePolyline(encoded, 5)
    if (points.length < 2)
        return null

    // Store in cache, evicting oldest if full.
    if (polylineCacheKeys.length >= POLYLINE_CACHE_MAX) {
        var oldest = polylineCacheKeys.shift()
        delete polylineCache[oldest]
        delete cumDistCache[oldest]
    }
    polylineCache[encoded] = points
    polylineCacheKeys.push(encoded)
    // Precompute and cache cumulative distances too.
    cumDistCache[encoded] = cumulativeDistances(points)
    return points
}

// Get cumulative distances for an entry's polyline, using the cache.
function entryCumulativeDistances(entry, points) {
    var encoded = typeof entry.polyline === "string" ? entry.polyline : null
    if (encoded && cumDistCache[encoded] !== undefined)
        return cumDistCache[encoded]
    return cumulativeDistances(points)
}

// Compute cumulative distances along a polyline of [lat, lon] points.
function cumulativeDistances(points) {
    var cum = [0]
    for (var i = 1; i < points.length; i++) {
        var dLat = points[i][0] - points[i - 1][0]
        var dLon = (points[i][1] - points[i - 1][1]) * Math.cos(points[i][0] * Math.PI / 180)
        cum.push(cum[i - 1] + Math.sqrt(dLat * dLat + dLon * dLon))
    }
    return cum
}

// Find the [lat, lon] point at a given fraction (0..1) of total path length.
function pointAtFraction(points, cum, fraction) {
    if (points.length === 0)
        return null
    if (points.length === 1)
        return points[0]
    var total = cum[cum.length - 1]
    if (total === 0)
        return points[0]
    var target = Math.max(0, Math.min(1, fraction)) * total
    for (var i = 1; i < points.length; i++) {
        if (cum[i] >= target) {
            var segLen = cum[i] - cum[i - 1]
            var t = segLen > 0 ? (target - cum[i - 1]) / segLen : 0
            return [
                points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t,
                points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t
            ]
        }
    }
    return points[points.length - 1]
}

// Find the distance along the polyline of the point nearest to (lat, lon).
function nearestDistanceOnPath(points, cum, lat, lon) {
    var bestDist = Infinity
    var bestAlong = NaN
    var cosLat = Math.cos(lat * Math.PI / 180)
    for (var i = 1; i < points.length; i++) {
        var ax = points[i - 1][1] * cosLat
        var ay = points[i - 1][0]
        var bx = points[i][1] * cosLat
        var by = points[i][0]
        var px = lon * cosLat
        var py = lat
        var dx = bx - ax
        var dy = by - ay
        var lenSq = dx * dx + dy * dy
        var t = lenSq > 0 ? ((px - ax) * dx + (py - ay) * dy) / lenSq : 0
        t = Math.max(0, Math.min(1, t))
        var projX = ax + t * dx
        var projY = ay + t * dy
        var dist = Math.sqrt((px - projX) * (px - projX) + (py - projY) * (py - projY))
        if (dist < bestDist) {
            bestDist = dist
            var segLen = cum[i] - cum[i - 1]
            bestAlong = cum[i - 1] + t * segLen
        }
    }
    return bestAlong
}

// ---------------------------------------------------------------------------
// Vehicle position from a map/trips entry
// ---------------------------------------------------------------------------

// Estimate the position of a vehicle from a /map/trips entry at time nowMs.
// Interpolates along the entry's polyline by time fraction between departure
// and arrival. Since intermediate stops are unknown, this is approximate but
// always follows the track shape.
//
// If cached trip details (with intermediate stop times) are provided via
// `cachedStops`, uses those for segment-accurate positioning instead.
//
// Returns {vehicle, routeData} or null if the trip is not active at nowMs.
function entryVehiclePosition(entry, nowMs, cachedStops) {
    var depMs = parseTime(entry.departure || entry.startTime)
    var arrMs = parseTime(entry.arrival || entry.endTime)
    if (isNaN(depMs) || isNaN(arrMs))
        return null
    if (nowMs < depMs || nowMs > arrMs)
        return null

    var mode = mapMode(entry.mode)
    if (!isDisplayMode(entry.mode))
        return null

    var path = entryPolyline(entry)
    var from = placeCoords(entry.from)
    var to = placeCoords(entry.to)
    if (from === null || to === null)
        return null

    var fraction = (arrMs > depMs) ? (nowMs - depMs) / (arrMs - depMs) : 0
    fraction = Math.max(0, Math.min(1, fraction))

    var lat = 0
    var lon = 0
    var segIndex = 0
    var stops = null

    if (cachedStops && cachedStops.length >= 2) {
        // Use cached stop sequence for segment-accurate positioning.
        stops = cachedStops
        for (var i = 0; i < stops.length - 1; i++) {
            var sDep = stops[i].departureMs
            var sArr = stops[i + 1].arrivalMs
            if (isNaN(sDep))
                sDep = stops[i].arrivalMs
            if (isNaN(sArr))
                sArr = stops[i + 1].departureMs
            if (isNaN(sDep) || isNaN(sArr))
                continue
            if (nowMs >= sDep && nowMs <= sArr) {
                segIndex = i
                var segFrac = (sArr > sDep) ? (nowMs - sDep) / (sArr - sDep) : 0
                segFrac = Math.max(0, Math.min(1, segFrac))
                if (path !== null) {
                    // Interpolate along the polyline between the two stops.
                    var cum = entryCumulativeDistances(entry, path)
                    var fromAlong = nearestDistanceOnPath(path, cum, stops[i].latitude, stops[i].longitude)
                    var toAlong = nearestDistanceOnPath(path, cum, stops[i + 1].latitude, stops[i + 1].longitude)
                    if (!isNaN(fromAlong) && !isNaN(toAlong) && toAlong >= fromAlong) {
                        var total = cum[cum.length - 1]
                        var targetAlong = fromAlong + (toAlong - fromAlong) * segFrac
                        var pt = pointAtFraction(path, cum, total > 0 ? targetAlong / total : 0)
                        if (pt !== null) {
                            lat = pt[0]
                            lon = pt[1]
                            fraction = segFrac
                            return buildResult(entry, mode, lat, lon, depMs, arrMs,
                                path, stops, segIndex, fraction)
                        }
                    }
                }
                // Fall back to straight line between the two stops.
                lat = stops[i].latitude + (stops[i + 1].latitude - stops[i].latitude) * segFrac
                lon = stops[i].longitude + (stops[i + 1].longitude - stops[i].longitude) * segFrac
                return buildResult(entry, mode, lat, lon, depMs, arrMs,
                    path, stops, segIndex, segFrac)
            }
        }
        // Not between any stops — might be dwelling. Fall through to polyline.
    }

    // Default: interpolate along the full polyline by time fraction.
    if (path !== null) {
        var cum2 = entryCumulativeDistances(entry, path)
        var pt2 = pointAtFraction(path, cum2, fraction)
        if (pt2 !== null) {
            lat = pt2[0]
            lon = pt2[1]
        } else {
            lat = from.latitude + (to.latitude - from.latitude) * fraction
            lon = from.longitude + (to.longitude - from.longitude) * fraction
        }
    } else {
        lat = from.latitude + (to.latitude - from.latitude) * fraction
        lon = from.longitude + (to.longitude - from.longitude) * fraction
    }

    // Build a minimal 2-stop sequence from from/to for the detail view.
    stops = [
        { name: entry.from.name || "", latitude: from.latitude, longitude: from.longitude,
          arrivalMs: NaN, departureMs: depMs },
        { name: entry.to.name || "", latitude: to.latitude, longitude: to.longitude,
          arrivalMs: arrMs, departureMs: NaN }
    ]

    return buildResult(entry, mode, lat, lon, depMs, arrMs, path, stops, 0, fraction)
}

function buildResult(entry, mode, lat, lon, depMs, arrMs, path, stops, segIndex, fraction) {
    var tripId = ""
    var displayName = ""
    if (Array.isArray(entry.trips) && entry.trips.length > 0) {
        tripId = entry.trips[0].tripId || ""
        displayName = entry.trips[0].displayName || ""
    }
    var line = entry.routeShortName || displayName || ""
    var destination = entry.headsign || (entry.to && entry.to.name) || ""
    var delayMinutes = 0
    var schedDep = parseTime(entry.scheduledDeparture)
    if (!isNaN(schedDep) && !isNaN(depMs))
        delayMinutes = Math.round((depMs - schedDep) / 60000)

    var vehicle = {
        id: tripId,
        tripId: tripId,
        line: String(line),
        type: mode,
        destination: String(destination),
        latitude: lat,
        longitude: lon,
        delayMinutes: delayMinutes,
        cancelled: false,
        realtime: !!entry.realTime
    }

    var routeData = {
        polyline: path,
        stops: stops,
        segmentIndex: segIndex,
        segmentFraction: fraction
    }

    return { vehicle: vehicle, routeData: routeData }
}

// ---------------------------------------------------------------------------
// API fetch and response parsing
// ---------------------------------------------------------------------------

// Fetch vehicle positions within a bounding box.
// onDone(error, vehicles, routeData)
function fetchVehicles(bounds, zoom, onDone) {
    var now = new Date()
    var startTime = new Date(now.getTime() - TIME_WINDOW_MS / 2).toISOString()
    var endTime = new Date(now.getTime() + TIME_WINDOW_MS / 2).toISOString()

    var url = BASE_URL
        + "?min=" + bounds.minLat + "," + bounds.minLon
        + "&max=" + bounds.maxLat + "," + bounds.maxLon
        + "&zoom=" + zoom
        + "&startTime=" + encodeURIComponent(startTime)
        + "&endTime=" + encodeURIComponent(endTime)

    var xhr = new XMLHttpRequest()
    xhr.onreadystatechange = function() {
        if (xhr.readyState !== 4)
            return
        if (xhr.status !== 200) {
            onDone(new Error("HTTP " + xhr.status), [], {})
            return
        }
        try {
            var data = JSON.parse(xhr.responseText)
            var result = parseResponse(data, Date.now())
            onDone(null, result.vehicles, result.routeData)
        } catch (error) {
            onDone(error, [], {})
        }
    }
    xhr.open("GET", url)
    xhr.setRequestHeader("User-Agent", USER_AGENT)
    xhr.send()
}

// Parse the /map/trips response. The response is a flat array of trip entries.
// Also handles {trips: [...]} wrapping for robustness.
// Returns {vehicles: [...], routeData: {tripId: {...}}}.
function parseResponse(data, nowMs) {
    var vehicles = []
    var routeData = {}
    var seen = {}
    var total = 0
    var skippedMode = 0
    var skippedTime = 0
    var withPolyline = 0

    var entries = []
    if (Array.isArray(data)) {
        entries = data
    } else if (data && Array.isArray(data.trips)) {
        entries = data.trips
    } else if (data && Array.isArray(data.legs)) {
        entries = data.legs
    }

    for (var i = 0; i < entries.length; i++) {
        var entry = entries[i]
        total++
        if (entry && entry.polyline)
            withPolyline++

        // Handle nested {trips: [{legs: [...]}]} wrapping.
        if (entry && Array.isArray(entry.legs)) {
            for (var j = 0; j < entry.legs.length; j++) {
                processEntry(entry.legs[j], entry)
            }
        } else {
            processEntry(entry, null)
        }
    }

    function processEntry(entry, parentTrip) {
        if (!entry)
            return
        // Merge parent trip info if this is a nested leg.
        if (parentTrip && !entry.trips && parentTrip.trips)
            entry = Object.assign({}, parentTrip, entry)

        if (!isDisplayMode(entry.mode)) {
            skippedMode++
            return
        }

        var result = entryVehiclePosition(entry, nowMs, null)
        if (result === null) {
            skippedTime++
            return
        }

        var vehicle = result.vehicle
        // Deduplicate by tripId — each trip should appear once.
        if (vehicle.id && seen[vehicle.id])
            return
        if (vehicle.id)
            seen[vehicle.id] = true
        vehicles.push(vehicle)
        routeData[vehicle.id] = result.routeData
    }

    lastDebugInfo = total + " entries, " + vehicles.length + " shown, "
        + withPolyline + " polylines, "
        + skippedMode + " skipped-mode, "
        + skippedTime + " inactive"

    return { vehicles: vehicles, routeData: routeData }
}

// ---------------------------------------------------------------------------
// On-demand trip details (full stop sequence from /api/v6/trip)
// ---------------------------------------------------------------------------

// Fetch full details for a single trip: complete stop sequence with times.
// onDone(error, stops) where stops is [{name, latitude, longitude, arrivalMs, departureMs}].
function fetchTripDetails(tripId, onDone) {
    if (!tripId) {
        onDone(new Error("No tripId"), null)
        return
    }
    var url = TRIP_URL + "?tripId=" + encodeURIComponent(tripId)
    var xhr = new XMLHttpRequest()
    xhr.onreadystatechange = function() {
        if (xhr.readyState !== 4)
            return
        if (xhr.status !== 200) {
            onDone(new Error("HTTP " + xhr.status), null)
            return
        }
        try {
            var data = JSON.parse(xhr.responseText)
            onDone(null, parseTripStops(data))
        } catch (error) {
            onDone(error, null)
        }
    }
    xhr.open("GET", url)
    xhr.setRequestHeader("User-Agent", USER_AGENT)
    xhr.send()
}

// Parse the /trip response into a flat stop sequence.
// The response is an itinerary with legs; each leg has from/to/intermediateStops.
function parseTripStops(data) {
    var stops = []

    var legs = []
    if (data && Array.isArray(data.legs)) {
        legs = data.legs
    } else if (data && Array.isArray(data.itineraries) && data.itineraries.length > 0) {
        legs = data.itineraries[0].legs || []
    }

    for (var i = 0; i < legs.length; i++) {
        var leg = legs[i]
        var legMode = String(leg.mode || "").toUpperCase()
        if (legMode === "WALK" || legMode === "BIKE" || legMode === "CAR")
            continue

        var raw = []
        if (leg.from)
            raw.push(leg.from)
        if (Array.isArray(leg.intermediateStops))
            raw = raw.concat(leg.intermediateStops)
        if (leg.to)
            raw.push(leg.to)

        var legDepMs = parseTime(leg.departure || leg.startTime)
        var legArrMs = parseTime(leg.arrival || leg.endTime)

        for (var j = 0; j < raw.length; j++) {
            var coords = placeCoords(raw[j])
            if (coords === null)
                continue
            // Skip duplicate consecutive stops (leg boundaries overlap).
            if (stops.length > 0) {
                var last = stops[stops.length - 1]
                if (Math.abs(last.latitude - coords.latitude) < 1e-6
                    && Math.abs(last.longitude - coords.longitude) < 1e-6)
                    continue
            }
            var arrMs = parseTime(raw[j].arrival || raw[j].arrivalTime)
            var depMs = parseTime(raw[j].departure || raw[j].departureTime)
            if (j === 0 && isNaN(depMs))
                depMs = legDepMs
            if (j === raw.length - 1 && isNaN(arrMs))
                arrMs = legArrMs
            stops.push({
                name: raw[j].name || "",
                latitude: coords.latitude,
                longitude: coords.longitude,
                arrivalMs: arrMs,
                departureMs: depMs
            })
        }
    }

    return stops
}
