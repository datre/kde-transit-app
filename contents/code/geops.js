.pragma library
.import "geo.js" as Geo

// geOps realtime tracker (WebSocket API) for live S-Bahn München train positions.
// Protocol reference: https://backend.developer.geops.io/tralis-docs/asyncapi_html/

var ENDPOINT = "wss://api.geops.io/tracker-ws/v1/"
var MODE_FILTER = "rail"
var STALE_MS = 120000

function socketUrl(apiKey) {
    return ENDPOINT + "?key=" + encodeURIComponent(apiKey)
}

// Subscription for the visible area. Bounds are EPSG:3857 metres and zoom is the map zoom level.
// S-Bahn lines are picked out of the rail vehicles by name in vehiclePosition().
function bboxCommand(bounds, zoom) {
    return "BBOX " + [bounds.left, bounds.bottom, bounds.right, bounds.top].map(Math.round).join(" ")
        + " " + zoom + " mots=" + MODE_FILTER
}

// Turns one websocket text frame into vehicle updates ({type: "vehicle"}) and deletions ({type: "deleted"}).
function parseEvents(text) {
    var message
    try {
        message = JSON.parse(text)
    } catch (error) {
        return []
    }
    if (!message || typeof message !== "object")
        return []
    if (message.source === "buffer" && Array.isArray(message.content)) {
        return message.content.reduce(function(events, inner) {
            return inner ? events.concat(parseMessage(inner)) : events
        }, [])
    }
    return parseMessage(message)
}

function parseMessage(message) {
    if (message.source === "deleted_vehicles" && typeof message.content === "string")
        return [{ type: "deleted", id: message.content }]
    var feature = message.content
    if (feature && feature.type === "Feature" && feature.geometry && feature.properties && feature.properties.train_id)
        return [{ type: "vehicle", id: feature.properties.train_id, feature: feature }]
    return []
}

// Current position of an S-Bahn feature, or null when it is not an S-line or not on its section at nowMs.
// The delay is reported in milliseconds.
function vehiclePosition(feature, nowMs) {
    var props = feature.properties
    var name = props.line && props.line.name ? String(props.line.name) : ""
    if (!/^S\s?\d/.test(name))
        return null
    var intervals = (props.time_intervals || []).filter(function(item) {
        return Array.isArray(item) && typeof item[0] === "number" && typeof item[1] === "number"
    })
    var fraction = Geo.fractionAt(intervals, nowMs)
    if (fraction === null)
        return null
    var point = Geo.pointAlongLine(feature.geometry.coordinates, fraction)
    if (!point)
        return null
    var position = Geo.mercatorToLatLon(point[0], point[1])
    return {
        id: props.train_id,
        line: name.replace(/\s+/g, ""),
        latitude: position.latitude,
        longitude: position.longitude,
        delayMinutes: Math.round((props.delay || 0) / 60000),
        cancelled: props.state === "JOURNEY_CANCELLED"
    }
}
