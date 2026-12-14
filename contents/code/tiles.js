.pragma library

// OpenStreetMap tiles are fetched with XMLHttpRequest because the tile usage policy requires an
// identifying User-Agent, and QML Image cannot set request headers. The PNG is handed to Image as a data: URL.

var USER_AGENT = "TransitBoard-Plasma/0.1 (KDE Plasma widget)"
var ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function toBase64(bytes) {
    var chunks = []
    for (var i = 0; i < bytes.length; i += 3) {
        var first = bytes[i]
        var second = i + 1 < bytes.length ? bytes[i + 1] : 0
        var third = i + 2 < bytes.length ? bytes[i + 2] : 0
        var triple = (first << 16) | (second << 8) | third
        chunks.push(ALPHABET[(triple >> 18) & 63], ALPHABET[(triple >> 12) & 63])
        chunks.push(i + 1 < bytes.length ? ALPHABET[(triple >> 6) & 63] : "=")
        chunks.push(i + 2 < bytes.length ? ALPHABET[triple & 63] : "=")
    }
    return chunks.join("")
}

// onDone receives a data: URL, or "" when the tile could not be loaded.
function fetchTile(url, onDone) {
    var xhr = new XMLHttpRequest()
    xhr.open("GET", url)
    xhr.responseType = "arraybuffer"
    xhr.setRequestHeader("User-Agent", USER_AGENT)
    xhr.onreadystatechange = function() {
        if (xhr.readyState !== 4)
            return
        if (xhr.status !== 200 || !xhr.response) {
            onDone("")
            return
        }
        onDone("data:image/png;base64," + toBase64(new Uint8Array(xhr.response)))
    }
    xhr.send()
}
