.pragma library

// Display helpers shared by all networks: vehicle styling, clock times and delay labels.

var VEHICLE_STYLES = {
    SBAHN: { label: "S-Bahn", short: "S", color: "#008D4F" },
    UBAHN: { label: "U-Bahn", short: "U", color: "#0065AE" },
    TRAM: { label: "Tram", short: "T", color: "#B1316E" },
    BUS: { label: "Bus", short: "Bus", color: "#5B6B7A" }
}

function vehicleStyle(type) {
    var key = String(type || "")
    return VEHICLE_STYLES[key] || { label: key || "Transit", short: key || "?", color: "#6F7F8C" }
}

function pad(value) {
    return (value < 10 ? "0" : "") + value
}

function clockTime(ms) {
    var date = new Date(ms)
    return pad(date.getHours()) + ":" + pad(date.getMinutes())
}

// "Now", "5 min", or the clock time for departures an hour or more away.
function relativeTime(departure, nowMs) {
    var minutes = Math.round((departure.expectedMs - nowMs) / 60000)
    if (minutes <= 0)
        return "Now"
    if (minutes >= 60)
        return clockTime(departure.expectedMs)
    return minutes + " min"
}

// Badge text and tone: "late", "early", "good", "neutral" (no live data) or "bad" (cancelled).
function delayStatus(departure) {
    if (departure.cancelled)
        return { text: "Cancelled", tone: "bad" }
    if (!departure.realtime)
        return { text: "Planned", tone: "neutral" }
    if (departure.delayMinutes > 0)
        return { text: "+" + departure.delayMinutes + " min", tone: "late" }
    if (departure.delayMinutes < 0)
        return { text: departure.delayMinutes + " min", tone: "early" }
    return { text: "On time", tone: "good" }
}

// A purely chronological top-N lets frequent lines (e.g. S-Bahn) crowd out infrequent
// ones (e.g. regional buses), which then seem to be missing. Instead pick round-robin
// per line+direction so every line stays visible, then show the selection in
// chronological order. Input must be sorted by expectedMs; the result is sorted by
// expectedMs as well.
function selectDisplayDepartures(departures, cap) {
    var groups = {}
    var order = []
    departures.forEach(function(departure) {
        var key = departure.line + "|" + departure.destination
        if (!groups[key]) {
            groups[key] = []
            order.push(key)
        }
        groups[key].push(departure)
    })
    var queues = order.map(function(key) { return groups[key] })
    var selected = []
    for (var round = 0; selected.length < cap; round++) {
        var offers = []
        for (var i = 0; i < queues.length; i++) {
            if (round < queues[i].length)
                offers.push(queues[i][round])
        }
        if (offers.length === 0)
            break
        offers.sort(function(a, b) { return a.expectedMs - b.expectedMs })
        for (var j = 0; j < offers.length && selected.length < cap; j++)
            selected.push(offers[j])
    }
    return selected.sort(function(a, b) { return a.expectedMs - b.expectedMs })
}
