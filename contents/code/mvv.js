.pragma library

// MVV EFA departure monitor — regional buses outside Munich city.
// The mvg.de API does not include regional district buses (e.g. lines 217/220/221 at
// Unterhaching). MVV's EFA endpoint has them and uses the same stop globalIds.
// Unlike the web app, no CORS proxy is needed here: QML XMLHttpRequest is not
// subject to browser same-origin policy, so we call the endpoint directly.
//
// The endpoint is undocumented and unofficial; MVV's official API is closed beta.

var BASE_URL = "https://efa-alt.mvv-muenchen.de/mvv/XSLT_DM_REQUEST"

function request(query, onDone) {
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
    xhr.open("GET", BASE_URL + "?" + query + "&outputFormat=rapidJSON")
    xhr.send()
}

function mapEfaType(product) {
    var name = String(product && product.name || "").toLowerCase()
    if (name.indexOf("s-bahn") !== -1 || name.indexOf("sbahn") !== -1)
        return "SBAHN"
    if (name.indexOf("u-bahn") !== -1 || name.indexOf("ubahn") !== -1)
        return "UBAHN"
    if (name.indexOf("tram") !== -1 || name.indexOf("straßenbahn") !== -1)
        return "TRAM"
    if (name.indexOf("bus") !== -1)
        return "BUS"
    if (name.indexOf("bahn") !== -1 || name.indexOf("train") !== -1)
        return "BAHN"
    return ""
}

function toDeparture(event) {
    var transportation = event.transportation || {}
    var plannedRaw = event.departureTimePlanned || event.departureTimeBaseTimetable || ""
    var estimatedRaw = event.departureTimeEstimated || ""
    var plannedMs = Date.parse(plannedRaw)
    var estimatedMs = Date.parse(estimatedRaw)
    var realtime = estimatedRaw.length > 0 && !isNaN(estimatedMs)
    var locationProps = event.location && event.location.properties || {}
    return {
        line: transportation.disassembledName || transportation.number || "",
        type: mapEfaType(transportation.product),
        destination: transportation.destination ? transportation.destination.name || "" : "",
        plannedMs: plannedMs,
        expectedMs: realtime ? estimatedMs : plannedMs,
        realtime: realtime,
        delayMinutes: realtime && !isNaN(plannedMs) ? Math.round((estimatedMs - plannedMs) / 60000) : 0,
        cancelled: !!event.cancelled,
        replacement: false,
        platform: locationProps.platform ? String(locationProps.platform) : "",
        platformChanged: false,
        info: ""
    }
}

// Departures for a stop, soonest first, de-duplicated. Called as departures(stop, onDone)
// where onDone(error, list). Returns [] on error so the caller can fall back to MVG-only.
function departures(stop, onDone) {
    var query = "type_dm=stop&name_dm=" + encodeURIComponent(stop.id) + "&mode=direct&useRealtime=1"
    request(query, function(error, data) {
        if (error || !data) {
            onDone(error || new Error("Unexpected response"), [])
            return
        }
        var events = Array.isArray(data.stopEvents) ? data.stopEvents : []
        var seen = {}
        var list = events.map(toDeparture).filter(function(departure) {
            return !isNaN(departure.plannedMs)
        }).filter(function(departure) {
            var key = departure.line + "|" + departure.destination + "|" + departure.plannedMs
            if (seen[key])
                return false
            seen[key] = true
            return true
        }).sort(function(a, b) {
            return a.expectedMs - b.expectedMs
        })
        onDone(null, list)
    })
}

// MVG and EFA overlap on S-Bahn and some MVV lines. Prefer the MVG entry for any line
// it knows (it carries realtime data) and add only the lines MVG does not have.
function mergeDepartures(mvgList, efaList) {
    var knownLines = {}
    mvgList.forEach(function(departure) {
        knownLines[departure.line] = true
    })
    var additions = efaList.filter(function(departure) {
        return !knownLines[departure.line]
    })
    return mvgList.concat(additions).sort(function(a, b) {
        return a.expectedMs - b.expectedMs
    })
}
