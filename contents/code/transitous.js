.pragma library
.import "geo.js" as Geo

// Transitous (https://transitous.org) — free, open public transport routing API.
// Provides estimated live vehicle positions for all modes (S-Bahn, U-Bahn, tram, bus)
// without requiring an API key.
//
// API: GET https://api.transitous.org/api/v5/map/trips?min={lat},{lon}&max={lat},{lon}&zoom={z}&startTime={iso}&endTime={iso}
//
// Response format (verified against live API):
//   Flat array of entries. IMPORTANT: one entry is ONE HOP between two
//   consecutive stops of a trip — not the whole trip. A single trip usually
//   produces ~7 entries (one per hop) in the response:
//   {
//     trips: [{tripId, displayName}],
//     mode: "BUS" | "TRAM" | "SUBWAY" | "SUBURBAN" | ...,
//     routeColor: "325868" (hex, no leading #),
//     distance: total trip distance in meters (NOT the hop length),
//     from: {name, stopId, lat, lon},
//     to: {name, stopId, lat, lon},
//     departure, arrival: ISO timestamps of this hop,
//     scheduledDeparture, scheduledArrival: ISO timestamps,
//     realTime: bool,
//     polyline: encoded polyline of THIS HOP only
//   }
//
// The polyline is encoded with 5 decimal places (factor 1e5), not the
// Google-standard 1e6. Decoding with the wrong factor shifts every point by an
// order of magnitude, which puts all vehicles and track lines far off the map.
// `decodeWithBestPrecision` validates the decoded start point against the
// entry's `from` place, so a different precision would be detected instead of
// silently misplacing vehicles.
//
// Position estimation: exactly one hop per trip covers `now`, so filtering
// entries to `departure <= now <= arrival` yields one position per vehicle.
// Within the hop, the position is interpolated along the hop polyline between
// the projected positions of `from` and `to`, so the vehicle always stays ON
// the track shape.
//
// Selecting a vehicle first stitches the hops available in the viewport, then
// fetches that one trip's complete stop sequence and geometry on demand.

var BASE_URL = "https://api.transitous.org/api/v5/map/trips"
var TRIP_URL = "https://api.transitous.org/api/v6/trip"
var USER_AGENT = "TransitBoard-KDE/1.0 (https://github.com/datre/kde-transit-app)"
// How far ahead/behind the current time to look for active trips (ms).
var TIME_WINDOW_MS = 30 * 60000
// Zoom level asked of the API regardless of the on-screen zoom: below 12 MOTIS
// only reports long-distance services.
var MIN_API_ZOOM = 12
var MAX_API_ZOOM = 16
// Largest latitude/longitude span requested at once (degrees).
var MAX_QUERY_SPAN_DEG = 0.12
// Diagnostic info from the last parse, shown in the UI.
var lastDebugInfo = ""

// Accessor for tooling and tests; the UI reads `lastDebugInfo` directly.
function debugInfo() {
    return lastDebugInfo
}

// Cache of decoded polylines keyed by the encoded string. Route geometry
// doesn't change between polls (or often for weeks), so decoding once and
// reusing avoids redundant CPU work on every 20-second refresh.
// Limited to 500 entries to bound memory; oldest entries are dropped.
var polylineCache = {}
var polylineCacheKeys = []
var POLYLINE_CACHE_MAX = 500

// Cache of cumulative distances keyed by the same encoded string.
var cumDistCache = {}

// Decimal places a polyline may have been encoded with, most likely first.
// Transitous/MOTIS uses 5; 6 is the Google default and kept as a fallback so a
// feed change cannot silently push every vehicle off the map.
var POLYLINE_PRECISIONS = [5, 6, 7]
var PREFERRED_PRECISION = 5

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

// Modes we actually want to show on the map. Long-distance services (coaches,
// high-speed and night trains, planes) are excluded: they run for hours, so
// they always pass the time filter and would dominate the map with vehicles
// far outside the viewport.
function isDisplayMode(mode) {
    var m = String(mode || "").toUpperCase()
    return m === "BUS" || m === "TRAM" || m === "SUBWAY" || m === "SUBURBAN"
        || m === "REGIONAL_RAIL" || m === "REGIONAL" || m === "LIGHT_RAIL"
        || m === "METRO" || m === "FERRY"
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

// Decode a polyline trying every plausible precision and keeping the one whose
// first point best matches the reference place (`entry.from`). Transitous uses
// 5 decimals while Google's reference implementation uses 6, and decoding with
// the wrong factor is silent — every point lands thousands of kilometres away.
// Returns the points array, or null when nothing decodes.
var lastPolylinePrecision = 0

function decodeWithBestPrecision(encoded, ref) {
    var best = null
    var bestGap = Infinity
    for (var i = 0; i < POLYLINE_PRECISIONS.length; i++) {
        var precision = POLYLINE_PRECISIONS[i]
        var points = decodePolyline(encoded, precision)
        if (points.length < 2)
            continue
        var gap
        if (ref !== null) {
            var dLat = points[0][0] - ref.latitude
            var dLon = (points[0][1] - ref.longitude) * Math.cos(ref.latitude * Math.PI / 180)
            gap = Math.sqrt(dLat * dLat + dLon * dLon)
        } else {
            // Without a reference point, prefer the documented precision.
            gap = precision === PREFERRED_PRECISION ? 0 : 1
        }
        if (gap < bestGap) {
            bestGap = gap
            best = points
            lastPolylinePrecision = precision
        }
    }
    return best
}

// Extract the route polyline from a map/trips entry.
// `polyline` is an encoded string directly on the entry and covers the hop
// between `from` and `to`. Also handles legGeometry.points and geometry.points
// for /trip responses. Results are cached by the encoded string since route
// geometry is stable between polls.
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

    var points = decodeWithBestPrecision(encoded, placeCoords(entry.from))
    if (points === null)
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
// Per-trip hop index
// ---------------------------------------------------------------------------
//
// A /map/trips response lists the hops of trips that operate in the requested
// area and time window. Depending on the viewport, this can be only part of a
// trip. The index stitches those hops for immediate display and positioning;
// fetchFullTrip() completes the selected trip's full stop sequence on demand.

// tripId -> {mode, line, color, hops: [{...,encoded}]}, sorted by departure.
var tripIndex = {}
// tripId -> {polyline, stops}; bounded, built on demand by tripRoute().
var tripRouteCache = {}
var tripRouteCacheKeys = []
var TRIP_ROUTE_CACHE_MAX = 60
// Bounds of the last parsed response, so positions can be recomputed later.
var lastBounds = null

function hopKey(entry) {
    var tripId = ""
    if (Array.isArray(entry.trips) && entry.trips.length > 0)
        tripId = entry.trips[0].tripId || ""
    if (tripId.length > 0)
        return tripId
    // No trip id: fall back to the line plus its endpoints.
    return String(entry.mode) + "|" + String(entry.routeShortName || "")
        + "|" + ((entry.from && entry.from.name) || "")
        + "|" + ((entry.to && entry.to.name) || "")
}

// Build the hop index for one /map/trips response. Entries that cannot be
// placed (no times or no coordinates) are dropped here.
function buildTripIndex(entries) {
    var index = {}
    for (var i = 0; i < entries.length; i++) {
        var entry = entries[i]
        if (!entry || !isDisplayMode(entry.mode))
            continue
        var depMs = parseTime(entry.departure)
        var arrMs = parseTime(entry.arrival)
        if (isNaN(depMs) || isNaN(arrMs))
            continue
        var from = placeCoords(entry.from)
        var to = placeCoords(entry.to)
        if (from === null || to === null)
            continue
        var encoded = ""
        if (typeof entry.polyline === "string")
            encoded = entry.polyline
        else if (entry.legGeometry && entry.legGeometry.points)
            encoded = entry.legGeometry.points

        var key = hopKey(entry)
        if (index[key] === undefined) {
            index[key] = {
                tripId: key,
                mode: mapMode(entry.mode),
                line: String(entry.routeShortName
                    || (entry.trips && entry.trips[0] && entry.trips[0].displayName) || ""),
                color: entry.routeColor ? "#" + String(entry.routeColor) : "",
                hops: []
            }
        }
        index[key].hops.push({
            depMs: depMs,
            arrMs: arrMs,
            schedDepMs: parseTime(entry.scheduledDeparture),
            realtime: !!entry.realTime,
            fromName: (entry.from && entry.from.name) || "",
            fromId: (entry.from && entry.from.stopId) || "",
            fromLat: from.latitude,
            fromLon: from.longitude,
            toName: (entry.to && entry.to.name) || "",
            toId: (entry.to && entry.to.stopId) || "",
            toLat: to.latitude,
            toLon: to.longitude,
            encoded: encoded
        })
    }
    // Hops must be in travel order for stitching and stop times.
    for (var tripId in index) {
        index[tripId].hops.sort(function (a, b) {
            return a.depMs - b.depMs
        })
    }
    return index
}

// Position of a vehicle on one hop at time nowMs. Interpolates along the hop
// polyline between the projected positions of the hop's two stops.
function vehicleForHop(group, hop, nowMs) {
    var span = hop.arrMs - hop.depMs
    var fraction = span > 0 ? (nowMs - hop.depMs) / span : 0
    fraction = Math.max(0, Math.min(1, fraction))

    var path = hop.encoded ? entryPolyline({ polyline: hop.encoded, from: {
        lat: hop.fromLat, lon: hop.fromLon } }) : null

    var lat = hop.fromLat
    var lon = hop.fromLon
    if (path !== null) {
        var cum = entryCumulativeDistances({ polyline: hop.encoded }, path)
        var total = cum[cum.length - 1]
        // Where the hop's stops sit on its polyline never changes, and this runs
        // once per second per vehicle, so compute it once per hop.
        if (hop.fromAlong === undefined) {
            hop.fromAlong = nearestDistanceOnPath(path, cum, hop.fromLat, hop.fromLon)
            hop.toAlong = nearestDistanceOnPath(path, cum, hop.toLat, hop.toLon)
        }
        var fromAlong = hop.fromAlong
        var toAlong = hop.toAlong
        var target = (!isNaN(fromAlong) && !isNaN(toAlong) && toAlong > fromAlong)
            ? fromAlong + (toAlong - fromAlong) * fraction
            : total * fraction
        var pt = pointAtFraction(path, cum, total > 0 ? target / total : 0)
        if (pt !== null) {
            lat = pt[0]
            lon = pt[1]
        }
    } else {
        lat = hop.fromLat + (hop.toLat - hop.fromLat) * fraction
        lon = hop.fromLon + (hop.toLon - hop.fromLon) * fraction
    }

    var vehicle = {
        id: group.tripId,
        tripId: group.tripId,
        line: group.line,
        type: group.mode,
        // This hop only knows the next stop; tripRoute() fills in the terminus.
        destination: hop.toName,
        nextStop: hop.toName,
        color: group.color,
        latitude: lat,
        longitude: lon,
        delayMinutes: isNaN(hop.schedDepMs) ? 0 : Math.round((hop.depMs - hop.schedDepMs) / 60000),
        cancelled: false,
        realtime: hop.realtime
    }

    var routeData = {
        polyline: path,
        stops: [
            { id: hop.fromId, name: hop.fromName, latitude: hop.fromLat, longitude: hop.fromLon,
              arrivalMs: NaN, departureMs: hop.depMs },
            { id: hop.toId, name: hop.toName, latitude: hop.toLat, longitude: hop.toLon,
              arrivalMs: hop.arrMs, departureMs: NaN }
        ],
        segmentIndex: 0,
        segmentFraction: fraction
    }
    return { vehicle: vehicle, routeData: routeData }
}

// Stop identity must use stopId when available: two platforms can share a
// name and coordinates while still being separate stops in the sequence.
function sameStop(a, b) {
    if (a.id && b.id)
        return a.id === b.id
    return a.name === b.name
        && Math.abs(a.latitude - b.latitude) < 1e-7
        && Math.abs(a.longitude - b.longitude) < 1e-7
}

// Track line and stop sequence of one trip, stitched from the hops in the
// current viewport response. This can be only the part of the trip returned for
// that viewport; selectVehicle() completes it on demand with fetchFullTrip().
function tripRoute(tripId) {
    var group = tripIndex[tripId]
    if (group === undefined)
        return null
    if (tripRouteCache[tripId] !== undefined)
        return tripRouteCache[tripId]

    var points = []
    var stops = []
    for (var i = 0; i < group.hops.length; i++) {
        var hop = group.hops[i]
        var hopPoints = hop.encoded
            ? entryPolyline({ polyline: hop.encoded, from: { lat: hop.fromLat, lon: hop.fromLon } })
            : null
        if (hopPoints === null)
            hopPoints = [[hop.fromLat, hop.fromLon], [hop.toLat, hop.toLon]]
        for (var k = 0; k < hopPoints.length; k++) {
            var point = hopPoints[k]
            if (points.length > 0) {
                var last = points[points.length - 1]
                if (Math.abs(last[0] - point[0]) < 1e-7 && Math.abs(last[1] - point[1]) < 1e-7)
                    continue
            }
            points.push([point[0], point[1]])
        }

        var fromStop = {
            id: hop.fromId, name: hop.fromName,
            latitude: hop.fromLat, longitude: hop.fromLon,
            arrivalMs: NaN, departureMs: hop.depMs
        }
        var toStop = {
            id: hop.toId, name: hop.toName,
            latitude: hop.toLat, longitude: hop.toLon,
            arrivalMs: hop.arrMs, departureMs: NaN
        }
        if (stops.length === 0 || !sameStop(stops[stops.length - 1], fromStop)) {
            // The first stop, or the start of a gap in the viewport response.
            stops.push(fromStop)
        } else {
            // Departure from this stop is when this hop leaves it.
            stops[stops.length - 1].departureMs = hop.depMs
        }
        if (sameStop(stops[stops.length - 1], toStop)) {
            stops[stops.length - 1].arrivalMs = hop.arrMs
        } else {
            stops.push(toStop)
        }
    }

    var route = {
        polyline: points,
        stops: stops,
        destination: (stops.length > 0 ? stops[stops.length - 1].name : ""),
        type: group.mode,
        line: group.line
    }

    if (tripRouteCacheKeys.length >= TRIP_ROUTE_CACHE_MAX) {
        var oldest = tripRouteCacheKeys.shift()
        delete tripRouteCache[oldest]
    }
    tripRouteCache[tripId] = route
    tripRouteCacheKeys.push(tripId)
    return route
}

// ---------------------------------------------------------------------------
// Complete trip details (on demand, only for the selected vehicle)
// ---------------------------------------------------------------------------

// Decode one itinerary leg's geometry. /trip returns an EncodedPolyline object
// with its own precision; older responses may only provide the points string.
function tripLegPolyline(leg) {
    var geometry = leg && leg.legGeometry
    if (!geometry)
        return null
    var encoded = typeof geometry === "string" ? geometry : geometry.points
    if (!encoded)
        return null
    var precision = typeof geometry === "object" ? Number(geometry.precision) : NaN
    var points = !isNaN(precision) && precision > 0
        ? decodePolyline(encoded, precision)
        : decodeWithBestPrecision(encoded, placeCoords(leg.from))
    if (!points || points.length < 2)
        return null

    // A wrong precision is silent and catastrophic, so validate the start
    // against the leg's origin and retry with detection when necessary.
    var from = placeCoords(leg.from)
    if (from !== null) {
        var dLat = points[0][0] - from.latitude
        var dLon = (points[0][1] - from.longitude) * Math.cos(from.latitude * Math.PI / 180)
        if (Math.sqrt(dLat * dLat + dLon * dLon) > 0.02) {
            var detected = decodeWithBestPrecision(encoded, from)
            if (detected !== null)
                points = detected
        }
    }
    return points
}

// Build [from, ...intermediateStops, to] with the times supplied on each Place.
function tripLegStops(leg) {
    var raw = []
    if (leg.from)
        raw.push(leg.from)
    if (Array.isArray(leg.intermediateStops))
        raw = raw.concat(leg.intermediateStops)
    if (leg.to)
        raw.push(leg.to)

    var legDepMs = parseTime(leg.startTime || leg.departure || leg.scheduledStartTime)
    var legArrMs = parseTime(leg.endTime || leg.arrival || leg.scheduledEndTime)
    var stops = []
    for (var i = 0; i < raw.length; i++) {
        var place = raw[i]
        var coords = placeCoords(place)
        if (coords === null)
            continue
        var arrMs = parseTime(place.arrival || place.scheduledArrival)
        var depMs = parseTime(place.departure || place.scheduledDeparture)
        if (i === 0 && isNaN(depMs))
            depMs = legDepMs
        if (i === raw.length - 1 && isNaN(arrMs))
            arrMs = legArrMs
        var stop = {
            id: place.stopId || "", name: place.name || "",
            latitude: coords.latitude, longitude: coords.longitude,
            arrivalMs: arrMs, departureMs: depMs
        }
        if (stops.length > 0 && sameStop(stops[stops.length - 1], stop)) {
            var previous = stops[stops.length - 1]
            if (!isNaN(stop.arrivalMs))
                previous.arrivalMs = stop.arrivalMs
            if (!isNaN(stop.departureMs))
                previous.departureMs = stop.departureMs
        } else {
            stops.push(stop)
        }
    }
    return stops
}

// Parse the documented MOTIS Itinerary response. If interlining produces more
// than one transit leg, only the leg matching the selected tripId is used;
// flattening every leg would show stops belonging to a different service.
function parseFullTrip(data, tripId) {
    var legs = []
    if (data && Array.isArray(data.legs))
        legs = data.legs
    else if (data && Array.isArray(data.itineraries) && data.itineraries.length > 0)
        legs = data.itineraries[0].legs || []

    var transitLegs = []
    var matched = null
    for (var i = 0; i < legs.length; i++) {
        var leg = legs[i]
        if (!leg || !isDisplayMode(leg.mode))
            continue
        transitLegs.push(leg)
        if (tripId && String(leg.tripId || "") === String(tripId))
            matched = leg
    }
    var selected = matched
    if (selected === null && transitLegs.length === 1)
        selected = transitLegs[0]
    if (selected === null)
        return null

    var stops = tripLegStops(selected)
    if (stops.length < 2)
        return null
    var destination = selected.headsign
        || (selected.tripTo && selected.tripTo.name)
        || (selected.to && selected.to.name)
        || stops[stops.length - 1].name
    return {
        polyline: tripLegPolyline(selected),
        stops: stops,
        destination: destination || "",
        line: String(selected.routeShortName || selected.displayName || ""),
        type: mapMode(selected.mode)
    }
}

// Fetch one complete trip only when the user selects it. There is deliberately
// no background prefetch: routine map polling and its rate-limit budget are
// independent of this request. onDone(error, route), and the xhr is returned.
function fetchFullTrip(tripId, onDone) {
    if (!tripId) {
        onDone(new Error("No tripId"), null)
        return null
    }
    var url = TRIP_URL + "?tripId=" + encodeURIComponent(tripId)
        + "&detailedLegs=true&joinInterlinedLegs=false"
    var xhr = new XMLHttpRequest()
    var finished = false

    function fail(message) {
        if (finished)
            return
        finished = true
        var error = new Error(message)
        error.retryAfterSeconds = retryAfterSeconds(xhr)
        onDone(error, null)
    }

    xhr.onreadystatechange = function() {
        if (xhr.readyState !== 4 || finished)
            return
        if (xhr.status !== 200) {
            var detail = ""
            try {
                detail = String(xhr.responseText || "").replace(/\s+/g, " ").slice(0, 90)
            } catch (ignored) {
                detail = ""
            }
            var message = "HTTP " + xhr.status + (xhr.statusText ? " " + xhr.statusText : "")
            if (detail.length > 0)
                message += ": " + detail
            fail(message)
            return
        }
        try {
            var route = parseFullTrip(JSON.parse(xhr.responseText), tripId)
            if (route === null) {
                fail("No matching transit leg in response")
                return
            }
            finished = true
            onDone(null, route)
        } catch (error) {
            fail("Bad response: " + String(error && error.message ? error.message : error))
        }
    }
    xhr.open("GET", url)
    xhr.setRequestHeader("User-Agent", USER_AGENT)
    xhr.send()
    return xhr
}

// ---------------------------------------------------------------------------
// API fetch and response parsing
// ---------------------------------------------------------------------------

// Fetch vehicle positions within a bounding box.
// onDone(error, vehicles, routeData)
function fetchVehicles(bounds, zoom, onDone) {
    var now = new Date()
    // Never ask for more area than one request can handle.
    var query = limitBounds(bounds)
    var startTime = new Date(now.getTime() - TIME_WINDOW_MS / 2).toISOString()
    var endTime = new Date(now.getTime() + TIME_WINDOW_MS / 2).toISOString()

    // MOTIS filters by zoom level: low zoom returns only long-distance
    // services, which this map does not display. Ask for local detail even
    // when the map itself is zoomed far out.
    var apiZoom = Math.max(MIN_API_ZOOM, Math.min(MAX_API_ZOOM, Math.round(zoom)))

    var url = BASE_URL
        + "?min=" + query.minLat + "," + query.minLon
        + "&max=" + query.maxLat + "," + query.maxLon
        + "&zoom=" + apiZoom
        + "&startTime=" + encodeURIComponent(startTime)
        + "&endTime=" + encodeURIComponent(endTime)

    var xhr = new XMLHttpRequest()
    var finished = false

    function fail(message, waitSeconds) {
        if (finished)
            return
        finished = true
        var error = new Error(message)
        if (waitSeconds > 0)
            error.retryAfterSeconds = waitSeconds
        onDone(error, [], {})
    }

    xhr.onreadystatechange = function() {
        if (xhr.readyState !== 4 || finished)
            return
        if (xhr.status !== 200) {
            // Keep the server's own words: "too many trips", "429", ...
            // They are what tells a rate limit apart from a bad bounding box.
            var detail = ""
            try {
                detail = String(xhr.responseText || "").replace(/\s+/g, " ").slice(0, 90)
            } catch (ignored) {
                detail = ""
            }
            var message = xhr.status === 0
                ? "network error"
                : "HTTP " + xhr.status + (xhr.statusText ? " " + xhr.statusText : "")
            if (detail.length > 0)
                message += ": " + detail
            fail(message, retryAfterSeconds(xhr))
            return
        }
        try {
            var data = JSON.parse(xhr.responseText)
            // MOTIS sometimes explains a refusal in a 200 body, e.g.
            // {"error": "..."}. Showing that beats an unexplained empty map.
            if (data && typeof data === "object" && !Array.isArray(data) && data.error) {
                fail("API says: " + String(data.error))
                return
            }
            var result = parseResponse(data, Date.now(), bounds)
            finished = true
            onDone(null, result.vehicles, result.routeData)
        } catch (error) {
            fail("bad response: " + String(error && error.message ? error.message : error))
        }
    }
    xhr.open("GET", url)
    xhr.setRequestHeader("User-Agent", USER_AGENT)
    xhr.send()
    // Returned so the caller can abort a superseded request.
    return xhr
}

// How long the server asked us to wait, in seconds (0 when it did not say).
// Sent on 429 and 503 as either a number of seconds or an HTTP date.
function retryAfterSeconds(xhr) {
    var header = ""
    try {
        header = xhr.getResponseHeader("Retry-After")
    } catch (ignored) {
        return 0
    }
    if (!header)
        return 0
    var seconds = Number(header)
    if (!isNaN(seconds))
        return Math.max(0, seconds)
    var when = Date.parse(header)
    if (!isNaN(when))
        return Math.max(0, Math.round((when - Date.now()) / 1000))
    return 0
}

// Largest area asked for in one request. The widget's own viewport at zoom 12
// spans about 0.1 degrees; anything larger makes MOTIS return an error or a
// payload too big to parse comfortably, so query a centred sub-box instead of
// failing. Returns `bounds` unchanged when it already fits.
function limitBounds(bounds) {
    var latSpan = bounds.maxLat - bounds.minLat
    var lonSpan = bounds.maxLon - bounds.minLon
    if (latSpan <= MAX_QUERY_SPAN_DEG && lonSpan <= MAX_QUERY_SPAN_DEG)
        return bounds
    var centerLat = (bounds.minLat + bounds.maxLat) / 2
    var centerLon = (bounds.minLon + bounds.maxLon) / 2
    var halfLat = Math.min(latSpan, MAX_QUERY_SPAN_DEG) / 2
    var halfLon = Math.min(lonSpan, MAX_QUERY_SPAN_DEG) / 2
    return {
        minLat: centerLat - halfLat,
        maxLat: centerLat + halfLat,
        minLon: centerLon - halfLon,
        maxLon: centerLon + halfLon
    }
}

// Parse the /map/trips response. The response is a flat array of trip entries.
// Also handles {trips: [...]} wrapping for robustness.
// Returns {vehicles: [...], routeData: {tripId: {...}}}.
function parseResponse(data, nowMs, bounds) {
    var vehicles = []
    var routeData = {}
    var total = 0
    var withPolyline = 0
    var skippedMode = 0
    var skippedTime = 0
    var skippedOutside = 0
    var inView = 0

    var entries = []
    if (Array.isArray(data)) {
        entries = data
    } else if (data && Array.isArray(data.trips)) {
        entries = data.trips
    } else if (data && Array.isArray(data.legs)) {
        entries = data.legs
    }

    // Flatten nested {trips: [{legs: [...]}]} wrappers if the API ever uses them.
    var flat = []
    for (var i = 0; i < entries.length; i++) {
        var entry = entries[i]
        if (!entry)
            continue
        total++
        if (entry.polyline)
            withPolyline++
        if (Array.isArray(entry.legs)) {
            for (var j = 0; j < entry.legs.length; j++)
                flat.push(Object.assign({}, entry.legs[j], { trips: entry.legs[j].trips || entry.trips }))
        } else {
            flat.push(entry)
        }
    }

    var index = buildTripIndex(flat)
    tripIndex = index
    lastBounds = bounds || null
    // Route geometries cached for the previous response are still valid
    // (geometry is stable), but stop times are not, so drop the stitched
    // routes and rebuild them from the fresh hops.
    tripRouteCache = {}
    tripRouteCacheKeys = []

    for (var key in index) {
        var group = index[key]
        var hops = group.hops
        var active = null
        for (var h = 0; h < hops.length; h++) {
            if (nowMs >= hops[h].depMs && nowMs <= hops[h].arrMs) {
                active = hops[h]
                break
            }
        }
        if (active === null) {
            // Between hops (dwell) or the trip is not running now.
            skippedTime++
            continue
        }
        var result = vehicleForHop(group, active, nowMs)
        var vehicle = result.vehicle

        if (bounds) {
            var positional = insideBounds(vehicle.latitude, vehicle.longitude, bounds, 0.25)
            if (!positional) {
                skippedOutside++
                continue
            }
            inView++
        }

        vehicles.push(vehicle)
        routeData[vehicle.id] = result.routeData
    }

    // Count entries whose mode is not a local transit mode, for diagnostics.
    for (var m = 0; m < flat.length; m++) {
        if (!isDisplayMode(flat[m].mode))
            skippedMode++
    }

    var parts = [total + " entries", vehicles.length + " vehicles"]
    if (bounds)
        parts.push(inView + " in view")
    parts.push(withPolyline + " polylines")
    if (skippedMode > 0)
        parts.push(skippedMode + " other modes")
    if (skippedTime > 0)
        parts.push(skippedTime + " not running")
    if (skippedOutside > 0)
        parts.push(skippedOutside + " off-screen")
    parts.push("prec " + lastPolylinePrecision)
    lastDebugInfo = parts.join(", ")

    return { vehicles: vehicles, routeData: routeData }
}

// Recompute vehicle positions from the hops of the last response at time nowMs,
// without asking the server. The hop times already describe where a vehicle is
// between stops, so the map can move smoothly while the (rate-limited) API is
// polled far less often. Returns the same shape as parseResponse.
function refreshPositions(nowMs) {
    var vehicles = []
    var routeData = {}
    var bounds = lastBounds

    for (var key in tripIndex) {
        var group = tripIndex[key]
        var hops = group.hops
        var active = null
        for (var h = 0; h < hops.length; h++) {
            if (nowMs >= hops[h].depMs && nowMs <= hops[h].arrMs) {
                active = hops[h]
                break
            }
        }
        if (active === null)
            continue
        var result = vehicleForHop(group, active, nowMs)
        var vehicle = result.vehicle
        if (bounds && !insideBounds(vehicle.latitude, vehicle.longitude, bounds, 0.25))
            continue
        vehicles.push(vehicle)
        routeData[vehicle.id] = result.routeData
    }

    return { vehicles: vehicles, routeData: routeData }
}

// True when (lat, lon) lies inside bounds grown by `margin` (fraction of the
// span), so markers near the edge do not pop in and out while panning.
function insideBounds(lat, lon, bounds, margin) {
    var dLat = (bounds.maxLat - bounds.minLat) * margin
    var dLon = (bounds.maxLon - bounds.minLon) * margin
    return lat >= bounds.minLat - dLat && lat <= bounds.maxLat + dLat
        && lon >= bounds.minLon - dLon && lon <= bounds.maxLon + dLon
}
