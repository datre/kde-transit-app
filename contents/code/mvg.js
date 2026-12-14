.pragma library
.import "geo.js" as Geo

// MVG (Münchner Verkehrsgesellschaft) stops and departures.
// Each network module exports searchStops, nearbyStations and departures, all called as
// fn(args..., onDone) where onDone(error, result). Stops are {network, id, name, place,
// latitude, longitude, transportTypes}.

var BASE_URL = "https://www.mvg.de/api/bgw-pt/v3/"
var NETWORK_ID = "mvg"

function request(path, query, onDone) {
    var xhr = new XMLHttpRequest()
    xhr.onreadystatechange = function() {
        if (xhr.readyState !== 4)
            return
        if (xhr.status !== 200) {
            onDone(new Error("HTTP " + xhr.status), null)
            return
        }
        try {
            onDone(null, JSON.parse(xhr.responseText))
        } catch (error) {
            onDone(error, null)
        }
    }
    xhr.open("GET", BASE_URL + path + "?" + query)
    xhr.send()
}

function toStop(item) {
    return {
        network: NETWORK_ID,
        id: item.globalId,
        name: item.name,
        place: item.place || "",
        latitude: Number(item.latitude),
        longitude: Number(item.longitude),
        transportTypes: item.transportTypes || []
    }
}

function searchStops(query, onDone) {
    request("locations", "query=" + encodeURIComponent(query), function(error, items) {
        if (error || !Array.isArray(items)) {
            onDone(error || new Error("Unexpected response"), [])
            return
        }
        onDone(null, items.filter(function(item) {
            return item.globalId && item.transportTypes && item.transportTypes.length > 0
        }).map(toStop))
    })
}

// The endpoint returns only the ~20 closest points, which bus and tram stops can fill up, so the
// search runs around the stop at several offsets and the results are merged.
var PROBE_METERS = 1000

function offsetPosition(latitude, longitude, northMeters, eastMeters) {
    return {
        latitude: latitude + northMeters / 111320,
        longitude: longitude + eastMeters / (111320 * Math.cos(latitude * Math.PI / 180))
    }
}

function nearbyStations(stop, onDone) {
    var offsets = [[0, 0], [PROBE_METERS, 0], [-PROBE_METERS, 0], [0, PROBE_METERS], [0, -PROBE_METERS]]
    var found = {}
    var pending = offsets.length
    var lastError = null
    offsets.forEach(function(offset) {
        var probe = offsetPosition(stop.latitude, stop.longitude, offset[0], offset[1])
        request("stations/nearby", "latitude=" + probe.latitude + "&longitude=" + probe.longitude, function(error, items) {
            if (error || !Array.isArray(items))
                lastError = error || new Error("Unexpected response")
            else
                items.forEach(function(item) {
                    if (item.globalId && !found[item.globalId])
                        found[item.globalId] = toStop(item)
                })
            pending--
            if (pending > 0)
                return
            var stations = Object.keys(found).map(function(key) { return found[key] }).filter(function(station) {
                return station.id !== stop.id
            })
            if (stations.length === 0 && lastError !== null) {
                onDone(lastError, [])
                return
            }
            stations.forEach(function(station) {
                station.distance = Geo.distanceMeters(stop.latitude, stop.longitude, station.latitude, station.longitude)
            })
            stations.sort(function(a, b) { return a.distance - b.distance })
            onDone(null, stations)
        })
    })
}

function toDeparture(item) {
    var realtime = !!item.realtime
    var planned = Number(item.plannedDepartureTime)
    var notes = (item.infos || []).concat(item.messages || [])
    var note = notes.length > 0 ? notes[0] : ""
    return {
        line: item.label || "",
        type: item.transportType || "",
        destination: item.destination || "",
        plannedMs: planned,
        expectedMs: Number(item.realtimeDepartureTime || planned),
        realtime: realtime,
        delayMinutes: realtime && item.delayInMinutes !== undefined && item.delayInMinutes !== null ? Number(item.delayInMinutes) : 0,
        cancelled: !!item.cancelled,
        replacement: !!item.sev,
        platform: item.platform !== undefined && item.platform !== null ? String(item.platform) : "",
        platformChanged: !!item.platformChanged,
        info: typeof note === "string" ? note : String(note.message || "")
    }
}

// Upcoming departures, soonest first. The API can list the same departure twice for two stop
// points, so exact duplicates are dropped.
function departures(stop, onDone) {
    request("departures", "globalId=" + encodeURIComponent(stop.id) + "&limit=20", function(error, items) {
        if (error || !Array.isArray(items)) {
            onDone(error || new Error("Unexpected response"), [])
            return
        }
        var seen = {}
        var list = items.map(toDeparture).sort(function(a, b) {
            return a.expectedMs - b.expectedMs
        }).filter(function(departure) {
            var key = departure.line + "|" + departure.destination + "|" + departure.plannedMs
            if (seen[key])
                return false
            seen[key] = true
            return true
        })
        onDone(null, list)
    })
}
