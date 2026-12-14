.pragma library

// Web Mercator helpers for the transit map and the live-train feed.

var TILE_SIZE = 256
var EARTH_RADIUS = 6378137

function worldSize(zoom) {
    return TILE_SIZE * Math.pow(2, zoom)
}

function lonToWorldX(lon, zoom) {
    return (lon + 180) / 360 * worldSize(zoom)
}

function latToWorldY(lat, zoom) {
    var radians = lat * Math.PI / 180
    return (1 - Math.log(Math.tan(radians) + 1 / Math.cos(radians)) / Math.PI) / 2 * worldSize(zoom)
}

function tileUrl(zoom, x, y) {
    return "https://tile.openstreetmap.org/" + zoom + "/" + x + "/" + y + ".png"
}

// EPSG:3857 coordinates in metres for a point given in world pixels.
function worldToMercator(x, y, zoom) {
    var extent = 2 * Math.PI * EARTH_RADIUS
    var size = worldSize(zoom)
    return [(x / size - 0.5) * extent, (0.5 - y / size) * extent]
}

function mercatorToLatLon(mercatorX, mercatorY) {
    return {
        latitude: (2 * Math.atan(Math.exp(mercatorY / EARTH_RADIUS)) - Math.PI / 2) * 180 / Math.PI,
        longitude: mercatorX / EARTH_RADIUS * 180 / Math.PI
    }
}

function distanceMeters(lat1, lon1, lat2, lon2) {
    var toRadians = Math.PI / 180
    var dLat = (lat2 - lat1) * toRadians
    var dLon = (lon2 - lon1) * toRadians
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2)
        + Math.cos(lat1 * toRadians) * Math.cos(lat2 * toRadians) * Math.sin(dLon / 2) * Math.sin(dLon / 2)
    return 2 * EARTH_RADIUS * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

// Point at a 0..1 fraction of the length of a polyline given as [x, y] pairs.
function pointAlongLine(coordinates, fraction) {
    if (!coordinates || coordinates.length === 0)
        return null
    var lengths = []
    var total = 0
    for (var i = 1; i < coordinates.length; i++) {
        var length = Math.hypot(coordinates[i][0] - coordinates[i - 1][0], coordinates[i][1] - coordinates[i - 1][1])
        lengths.push(length)
        total += length
    }
    if (total === 0 || fraction <= 0)
        return coordinates[0]
    var remaining = Math.min(1, fraction) * total
    for (var segment = 0; segment < lengths.length; segment++) {
        if (remaining <= lengths[segment] || segment === lengths.length - 1) {
            var t = lengths[segment] > 0 ? Math.min(1, remaining / lengths[segment]) : 0
            var from = coordinates[segment]
            var to = coordinates[segment + 1]
            return [from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t]
        }
        remaining -= lengths[segment]
    }
    return coordinates[coordinates.length - 1]
}

// Fraction along a route section at nowMs, from GeoJSON time_intervals ([ms, fraction, radians]).
// Returns null when the vehicle is not on this section at that time.
function fractionAt(timeIntervals, nowMs) {
    if (!timeIntervals || timeIntervals.length === 0)
        return null
    var last = timeIntervals[timeIntervals.length - 1]
    if (nowMs < timeIntervals[0][0] || nowMs > last[0])
        return null
    for (var i = 0; i < timeIntervals.length - 1; i++) {
        var from = timeIntervals[i]
        var to = timeIntervals[i + 1]
        if (nowMs >= from[0] && nowMs < to[0])
            return from[1] + (to[1] - from[1]) * (nowMs - from[0]) / (to[0] - from[0])
    }
    return last[1]
}
