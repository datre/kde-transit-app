.pragma library
.import "geo.js" as Geo

// Transitous (https://transitous.org) — free, open public transport routing API.
// Provides estimated live vehicle positions for all modes (S-Bahn, U-Bahn, tram, bus)
// without requiring an API key.
//
// API: GET https://api.transitous.org/api/v5/map/trips?min={lat},{lon}&max={lat},{lon}&zoom={z}
//
// Position estimation is a hybrid:
// 1. Stop times (from / intermediateStops / to) determine WHICH segment of the
//    route the vehicle is currently on. This accounts for dwell times and ensures
//    we never interpolate across the wrong part of the route.
// 2. The legGeometry polyline provides the exact path WITHIN that segment, so
//    vehicles follow tracks/roads instead of straight lines between stops.
// If the polyline is missing or unusable, we fall back to straight-line
// interpolation between the two adjacent stops.
//
// The API response format varies: times may be on the leg (departure/arrival) or on
// each place (from.departure, to.arrival), and coordinates may be lat/lon or
// latitude/longitude. All variants are handled below.

var BASE_URL = "https://api.transitous.org/api/v5/map/trips"
var USER_AGENT = "TransitBoard-KDE/1.0 (https://github.com/datre/kde-transit-app)"
// How far ahead/behind the current time to look for active legs (ms).
var TIME_WINDOW_MS = 30 * 60000
// Diagnostic info from the last parse, shown in the UI when no vehicles are found.
var lastDebugInfo = ""

// Map MOTIS transit modes to our internal vehicle type keys.
function mapMode(mode) {
    var m = String(mode || "").toUpperCase()
    if (m === "SUBURBAN" || m === "RAIL" || m === "REGIONAL" || m === "LONG_DISTANCE")
        return "SBAHN"
    if (m === "SUBWAY" || m === "METRO")
        return "UBAHN"
    if (m === "TRAM" || m === "LIGHT_RAIL")
        return "TRAM"
    if (m === "BUS" || m === "COACH")
        return "BUS"
    if (m === "FERRY")
        return "FERRY"
    return m
}

// Parse an ISO 8601 timestamp to milliseconds. Returns NaN on failure.
function parseTime(isoString) {
    if (!isoString)
        return NaN
    var ms = Date.parse(isoString)
    return isNaN(ms) ? NaN : ms
}

// Read a time field from an object, trying multiple possible key names.
function readTime(obj, keys) {
    if (!obj)
        return NaN
    for (var i = 0; i < keys.length; i++) {
        var ms = parseTime(obj[keys[i]])
        if (!isNaN(ms))
            return ms
    }
    return NaN
}

// Extract lat/lon from a place object. Handles lat/lon and latitude/longitude.
// Returns null if coordinates are missing.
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
// MOTIS uses precision 6 (coordinates multiplied by 1e6 before encoding).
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

// Extract the leg geometry as an array of [lat, lon] points, or null if unavailable.
function legPolyline(leg) {
    var encoded = null
    if (leg.legGeometry && leg.legGeometry.points)
        encoded = leg.legGeometry.points
    else if (leg.geometry && leg.geometry.points)
        encoded = leg.geometry.points
    if (!encoded)
        return null
    // Try precision 6 first (MOTIS v2), then 5 (older/Google standard).
    var points = decodePolyline(encoded, 6)
    if (points.length < 2)
        points = decodePolyline(encoded, 5)
    return points.length >= 2 ? points : null
}

// Compute cumulative distances along a polyline of [lat, lon] points.
// Returns an array where entry i is the distance from point 0 to point i.
// Distances are approximate (Euclidean on degrees, scaled by cos(lat)).
function cumulativeDistances(points) {
    var cum = [0]
    for (var i = 1; i < points.length; i++) {
        var dLat = points[i][0] - points[i - 1][0]
        var dLon = (points[i][1] - points[i - 1][1]) * Math.cos(points[i][0] * Math.PI / 180)
        cum.push(cum[i - 1] + Math.sqrt(dLat * dLat + dLon * dLon))
    }
    return cum
}

// Find the distance along the polyline of the point nearest to (lat, lon).
// Projects onto each segment and returns the along-path distance of the closest
// projection. Returns NaN if the polyline is degenerate.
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

// Find the [lat, lon] point at a given distance along the polyline.
function pointAtDistance(points, cum, distance) {
    if (distance <= 0)
        return points[0]
    var total = cum[cum.length - 1]
    if (distance >= total)
        return points[points.length - 1]
    for (var i = 1; i < points.length; i++) {
        if (cum[i] >= distance) {
            var segLen = cum[i] - cum[i - 1]
            var t = segLen > 0 ? (distance - cum[i - 1]) / segLen : 0
            return [
                points[i - 1][0] + (points[i][0] - points[i - 1][0]) * t,
                points[i - 1][1] + (points[i][1] - points[i - 1][1]) * t
            ]
        }
    }
    return points[points.length - 1]
}

// ---------------------------------------------------------------------------
// Stop sequence
// ---------------------------------------------------------------------------

// Build the full stop sequence for a leg: [from, ...intermediateStops, to].
// Each entry is {name, latitude, longitude, arrivalMs, departureMs}.
// Times are read from each place first, then fall back to leg-level times
// for the first and last stop. Stops with missing coordinates are skipped.
function legStopSequence(leg) {
    var raw = []
    if (leg.from)
        raw.push(leg.from)
    if (Array.isArray(leg.intermediateStops))
        raw = raw.concat(leg.intermediateStops)
    if (leg.to)
        raw.push(leg.to)

    // Leg-level times as fallback for the first and last stop.
    var legDepMs = readTime(leg, ["departure", "startTime", "departureTime"])
    var legArrMs = readTime(leg, ["arrival", "endTime", "arrivalTime"])

    var stops = []
    for (var i = 0; i < raw.length; i++) {
        var coords = placeCoords(raw[i])
        if (coords === null)
            continue
        var arrMs = readTime(raw[i], ["arrival", "arrivalTime", "scheduledArrival"])
        var depMs = readTime(raw[i], ["departure", "departureTime", "scheduledDeparture"])
        // Fall back to leg-level times for the endpoints.
        if (i === 0 && isNaN(depMs))
            depMs = legDepMs
        if (i === raw.length - 1 && isNaN(arrMs))
            arrMs = legArrMs
        stops.push({
            name: raw[i].name || "",
            latitude: coords.latitude,
            longitude: coords.longitude,
            arrivalMs: arrMs,
            departureMs: depMs
        })
    }
    return stops
}

// ---------------------------------------------------------------------------
// Vehicle position estimation
// ---------------------------------------------------------------------------

// Estimate the current position of a vehicle on a leg at time nowMs.
//
// 1. Find the two consecutive stops the vehicle is travelling between (using
//    per-stop departure/arrival times).
// 2. If a legGeometry polyline is available, map both stops onto the polyline
//    and interpolate along the path between them — the vehicle follows the
//    actual track/road. Otherwise fall back to a straight line between stops.
//
// Returns a vehicle object or null if the leg is not active at nowMs.
function legVehiclePosition(leg, trip, nowMs) {
    if (leg.cancelled || leg.tripCancelled || (trip && trip.cancelled))
        return null

    var stops = legStopSequence(leg)
    if (stops.length < 2)
        return null

    // Find the segment the vehicle is currently on.
    var fromStop = null
    var toStop = null
    var segDep = NaN
    var segArr = NaN
    var segIndex = -1
    for (var i = 0; i < stops.length - 1; i++) {
        var dep = stops[i].departureMs
        var arr = stops[i + 1].arrivalMs
        if (isNaN(dep))
            dep = stops[i].arrivalMs
        if (isNaN(arr))
            arr = stops[i + 1].departureMs
        if (isNaN(dep) || isNaN(arr))
            continue
        if (nowMs >= dep && nowMs <= arr) {
            fromStop = stops[i]
            toStop = stops[i + 1]
            segDep = dep
            segArr = arr
            segIndex = i
            break
        }
    }

    if (fromStop === null)
        return null

    var fraction = (segArr > segDep) ? (nowMs - segDep) / (segArr - segDep) : 0
    fraction = Math.max(0, Math.min(1, fraction))

    var lat = 0
    var lon = 0
    var onPath = false
    var path = legPolyline(leg)

    // Try to interpolate along the legGeometry polyline.
    if (path !== null) {
        var cum = cumulativeDistances(path)
        var fromAlong = nearestDistanceOnPath(path, cum, fromStop.latitude, fromStop.longitude)
        var toAlong = nearestDistanceOnPath(path, cum, toStop.latitude, toStop.longitude)
        // Sanity check: both stops must project onto the path, and the segment
        // must go forward along the path (toAlong >= fromAlong). Also reject
        // projections that are unreasonably far from the stop (> ~2km), which
        // indicates the polyline does not match this leg's stops.
        if (!isNaN(fromAlong) && !isNaN(toAlong) && toAlong >= fromAlong) {
            var maxOffset = 0.02 // ~2km in degrees
            var fromOffset = Math.abs(fromStop.latitude - pointAtDistance(path, cum, fromAlong)[0])
                + Math.abs(fromStop.longitude - pointAtDistance(path, cum, fromAlong)[1])
            var toOffset = Math.abs(toStop.latitude - pointAtDistance(path, cum, toAlong)[0])
                + Math.abs(toStop.longitude - pointAtDistance(path, cum, toAlong)[1])
            if (fromOffset < maxOffset && toOffset < maxOffset) {
                var targetAlong = fromAlong + (toAlong - fromAlong) * fraction
                var pt = pointAtDistance(path, cum, targetAlong)
                lat = pt[0]
                lon = pt[1]
                onPath = true
            }
        }
    }

    // Fall back to straight-line interpolation between the two stops.
    if (!onPath) {
        lat = fromStop.latitude + (toStop.latitude - fromStop.latitude) * fraction
        lon = fromStop.longitude + (toStop.longitude - fromStop.longitude) * fraction
    }

    // Compute delay from the first stop's scheduled vs realtime departure.
    var delayMinutes = 0
    var firstDep = readTime(leg.from, ["departure", "departureTime"])
    if (isNaN(firstDep))
        firstDep = readTime(leg, ["departure", "startTime"])
    var firstSchedDep = readTime(leg.from, ["scheduledDeparture"])
    if (!isNaN(firstDep) && !isNaN(firstSchedDep))
        delayMinutes = Math.round((firstDep - firstSchedDep) / 60000)

    var mode = mapMode(leg.mode || (trip && trip.mode))
    var line = leg.routeShortName || leg.displayName || (trip && trip.routeShortName) || ""
    var destination = leg.headsign || (trip && trip.headsign)
        || (leg.to && leg.to.name) || ""
    var tripId = trip && trip.id ? trip.id : (leg.tripId || "")
    var vehicleId = tripId + ":" + (leg.from && leg.from.stopId ? leg.from.stopId : "")

    // Lightweight vehicle object for the map Repeater. Heavy route data
    // (polyline, stops) is returned separately in routeData to keep the
    // Repeater model small and fast.
    var vehicle = {
        id: vehicleId,
        tripId: tripId,
        line: String(line),
        type: mode,
        destination: String(destination),
        latitude: lat,
        longitude: lon,
        delayMinutes: delayMinutes,
        cancelled: false,
        realtime: !!leg.realtime || !!(trip && trip.realtime)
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
// bounds: {minLat, minLon, maxLat, maxLon} in WGS84 degrees.
// zoom: map zoom level (used by the API to limit result density).
// onDone: callback(error, vehicles, routeData) where vehicles is a lightweight
//         array for the map Repeater and routeData maps vehicle id to
//         {polyline, stops, segmentIndex, segmentFraction} for the detail view.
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

// Parse the API response into a lightweight vehicle list plus a routeData map.
// Handles both nested {trips: [{legs: [...]}]} and flat leg arrays.
// Returns {vehicles: [...], routeData: {vehicleId: {...}}}.
function parseResponse(data, nowMs) {
    var vehicles = []
    var routeData = {}
    var seen = {}
    var totalLegs = 0
    var legsWithStops = 0
    var legsWithTimes = 0
    var legsWithGeometry = 0
    var legsWithIntermediate = 0
    var sampleKeys = ""
    var topKeys = data && typeof data === "object" ? Object.keys(data).join(",") : typeof data

    function addLeg(leg, trip) {
        totalLegs++
        if (totalLegs === 1 && leg) {
            sampleKeys = Object.keys(leg).join(",")
            if (leg.from)
                sampleKeys += " | from:" + Object.keys(leg.from).join(",")
        }
        if (leg && (leg.legGeometry || leg.geometry))
            legsWithGeometry++
        if (leg && Array.isArray(leg.intermediateStops) && leg.intermediateStops.length > 0)
            legsWithIntermediate++
        var stops = legStopSequence(leg)
        if (stops.length >= 2)
            legsWithStops++
        var hasTimes = stops.length >= 2 &&
            (!isNaN(stops[0].departureMs) || !isNaN(stops[0].arrivalMs))
        if (hasTimes)
            legsWithTimes++
        var result = legVehiclePosition(leg, trip, nowMs)
        if (result === null)
            return
        var vehicle = result.vehicle
        // Deduplicate by line + rounded position to avoid showing the same vehicle twice.
        var key = vehicle.line + "|" + vehicle.latitude.toFixed(4) + "|" + vehicle.longitude.toFixed(4)
        if (seen[key])
            return
        seen[key] = true
        vehicles.push(vehicle)
        routeData[vehicle.id] = result.routeData
    }

    if (Array.isArray(data)) {
        // Flat array of legs.
        data.forEach(function(leg) { addLeg(leg, null) })
    } else if (data && Array.isArray(data.trips)) {
        data.trips.forEach(function(trip) {
            if (Array.isArray(trip.legs)) {
                trip.legs.forEach(function(leg) { addLeg(leg, trip) })
            } else {
                // Trip itself is a leg.
                addLeg(trip, null)
            }
        })
    } else if (data && Array.isArray(data.legs)) {
        data.legs.forEach(function(leg) { addLeg(leg, null) })
    }

    if (totalLegs > 0) {
        lastDebugInfo = totalLegs + " legs, geo:" + legsWithGeometry
            + ", inter:" + legsWithIntermediate
            + ", stops:" + legsWithStops
            + " | top:" + topKeys.substring(0, 80)
            + " | leg:" + sampleKeys.substring(0, 200)
    } else {
        lastDebugInfo = "no legs | top:" + topKeys.substring(0, 120)
    }

    return { vehicles: vehicles, routeData: routeData }
}

// ---------------------------------------------------------------------------
// On-demand trip details (full stop sequence + geometry)
// ---------------------------------------------------------------------------

var TRIP_URL = "https://api.transitous.org/api/v6/trip"

// Fetch full details for a single trip: complete stop sequence with times
// and the route geometry polyline. The /map/trips endpoint returns simplified
// legs without intermediateStops or legGeometry; this endpoint has the full
// picture. Called when the user selects a vehicle.
//
// onDone(error, details) where details is:
//   { stops: [{name, latitude, longitude, arrivalMs, departureMs}],
//     polyline: [[lat, lon], ...] or null,
//     line: string, destination: string, mode: string }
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
            onDone(null, parseTripDetails(data))
        } catch (error) {
            onDone(error, null)
        }
    }
    xhr.open("GET", url)
    xhr.setRequestHeader("User-Agent", USER_AGENT)
    xhr.send()
}

// Parse the /trip response into a unified details object.
// The response is an itinerary with legs; we flatten all transit legs.
function parseTripDetails(data) {
    var stops = []
    var polyline = null
    var line = ""
    var destination = ""
    var mode = ""

    var legs = []
    if (data && Array.isArray(data.legs)) {
        legs = data.legs
    } else if (data && Array.isArray(data.itineraries) && data.itineraries.length > 0) {
        legs = data.itineraries[0].legs || []
    }

    for (var i = 0; i < legs.length; i++) {
        var leg = legs[i]
        // Skip non-transit legs (walking, etc.).
        var legMode = String(leg.mode || "").toUpperCase()
        if (legMode === "WALK" || legMode === "BIKE" || legMode === "CAR")
            continue

        if (!line)
            line = leg.routeShortName || leg.displayName || ""
        if (!destination)
            destination = leg.headsign || (leg.to && leg.to.name) || ""
        if (!mode)
            mode = mapMode(leg.mode)

        // Collect stops from this leg.
        var legStops = legStopSequence(leg)
        for (var j = 0; j < legStops.length; j++) {
            // Skip duplicate consecutive stops (leg boundaries overlap).
            if (stops.length > 0) {
                var last = stops[stops.length - 1]
                if (Math.abs(last.latitude - legStops[j].latitude) < 1e-6
                    && Math.abs(last.longitude - legStops[j].longitude) < 1e-6)
                    continue
            }
            stops.push(legStops[j])
        }

        // Use the first available polyline.
        if (polyline === null) {
            polyline = legPolyline(leg)
        }
    }

    return {
        stops: stops,
        polyline: polyline,
        line: line,
        destination: destination,
        mode: mode
    }
}
