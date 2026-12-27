pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Controls as Controls
import QtQuick.Effects
import "../code/geo.js" as Geo
import "../code/tiles.js" as Tiles
import "../code/transit.js" as Transit

Item {
    id: map

    property real centerLat: 48.137245
    property real centerLon: 11.575421
    property int startZoom: 14
    property var stations: []
    property var vehicles: []
    property var selectedVehicle: null

    readonly property int minZoom: 11
    readonly property int maxZoom: 17
    property int zoomLevel: startZoom
    // Centre of the view in world pixels at zoomLevel.
    property real worldX: 0
    property real worldY: 0

    readonly property real originX: worldX - width / 2
    readonly property real originY: worldY - height / 2
    readonly property int tilesPerAxis: Math.pow(2, zoomLevel)
    readonly property int tileColumns: Math.ceil(width / 256) + 2
    readonly property int tileRows: Math.ceil(height / 256) + 2

    signal viewportChanged(var bounds, int zoom)
    signal vehicleClicked(var vehicle)
    signal backgroundClicked()

    // Hit-test: find the vehicle whose marker contains the given screen position.
    // Returns the vehicle object or null. Used by the drag area to distinguish
    // vehicle clicks from background clicks without per-marker MouseAreas
    // (which would be covered by the full-map drag area).
    function hitTestVehicle(x, y) {
        for (let i = 0; i < vehicles.length; i++) {
            let v = vehicles[i]
            let vx = projectX(v.longitude)
            let vy = projectY(v.latitude)
            // Marker is centered on the projected position; approximate width
            // from the line label length, height is 16 + touch margin.
            let halfW = (String(v.line).length * 7 + 10) / 2 + 6
            let halfH = 8 + 6
            if (x >= vx - halfW && x <= vx + halfW && y >= vy - halfH && y <= vy + halfH)
                return v
        }
        return null
    }

    function projectX(lon) {
        return Geo.lonToWorldX(lon, zoomLevel) - originX
    }

    function projectY(lat) {
        return Geo.latToWorldY(lat, zoomLevel) - originY
    }

    function clampCenter() {
        worldY = Math.max(height / 2, Math.min(Geo.worldSize(zoomLevel) - height / 2, worldY))
    }

    function recenter() {
        zoomLevel = startZoom
        worldX = Geo.lonToWorldX(centerLon, zoomLevel)
        worldY = Geo.latToWorldY(centerLat, zoomLevel)
        clampCenter()
    }

    // Zooms by delta levels, keeping the point under (x, y) fixed on screen.
    function zoomAt(delta, x, y) {
        var target = Math.max(minZoom, Math.min(maxZoom, zoomLevel + delta))
        if (target === zoomLevel)
            return
        var scale = Math.pow(2, target - zoomLevel)
        var anchorX = worldX - width / 2 + x
        var anchorY = worldY - height / 2 + y
        zoomLevel = target
        worldX = anchorX * scale - (x - width / 2)
        worldY = anchorY * scale - (y - height / 2)
        clampCenter()
    }

    function emitViewport() {
        if (width <= 0 || height <= 0)
            return
        var left = worldX - width / 2
        var top = worldY - height / 2
        var topLeft = Geo.worldToMercator(left, top, zoomLevel)
        var bottomRight = Geo.worldToMercator(left + width, top + height, zoomLevel)
        viewportChanged({ left: topLeft[0], top: topLeft[1], right: bottomRight[0], bottom: bottomRight[1] }, zoomLevel)
    }

    property var tileImages: ({})
    property var pendingTiles: ({})

    function requestTile(address) {
        if (tileImages[address] !== undefined || pendingTiles[address])
            return
        pendingTiles[address] = true
        Tiles.fetchTile(address, function(dataUrl) {
            delete pendingTiles[address]
            if (dataUrl.length === 0)
                return
            var next = Object.keys(tileImages).length < 150 ? Object.assign({}, tileImages) : ({})
            next[address] = dataUrl
            tileImages = next
        })
    }

    onCenterLatChanged: recenter()
    onCenterLonChanged: recenter()
    onWorldXChanged: {
        emitViewport()
        routeCanvas.requestPaint()
    }
    onWorldYChanged: {
        emitViewport()
        routeCanvas.requestPaint()
    }
    onZoomLevelChanged: {
        emitViewport()
        routeCanvas.requestPaint()
    }
    onWidthChanged: {
        clampCenter()
        emitViewport()
        routeCanvas.requestPaint()
    }
    onHeightChanged: {
        clampCenter()
        emitViewport()
        routeCanvas.requestPaint()
    }
    onSelectedVehicleChanged: routeCanvas.requestPaint()
    Component.onCompleted: recenter()

    // Everything visible is rendered into frame, then rounded by the mask below.
    Item {
        id: frame
        anchors.fill: parent
        layer.enabled: true
        layer.effect: MultiEffect {
            maskEnabled: true
            maskSource: mask
            maskThresholdMin: 0.5
            maskSpreadAtMin: 1
        }

        Rectangle {
            anchors.fill: parent
            color: "#dfe7ec"
        }

        Item {
            anchors.fill: parent
            clip: true

            Repeater {
                model: map.tileColumns * map.tileRows

                delegate: Image {
                    required property int index
                    readonly property int tileX: Math.floor(map.originX / 256) + index % map.tileColumns
                    readonly property int tileY: Math.floor(map.originY / 256) + Math.floor(index / map.tileColumns)
                    readonly property int wrappedX: ((tileX % map.tilesPerAxis) + map.tilesPerAxis) % map.tilesPerAxis
                    readonly property string address: Geo.tileUrl(map.zoomLevel, wrappedX, tileY)

                    x: tileX * 256 - map.originX
                    y: tileY * 256 - map.originY
                    width: 256
                    height: 256
                    asynchronous: true
                    visible: tileY >= 0 && tileY < map.tilesPerAxis
                    source: visible ? (map.tileImages[address] || "") : ""
                    onAddressChanged: if (visible) map.requestTile(address)
                    onVisibleChanged: if (visible) map.requestTile(address)
                    Component.onCompleted: if (visible) map.requestTile(address)
                }
            }
        }

        // Route polyline for the selected vehicle, drawn under the markers.
        Canvas {
            id: routeCanvas
            anchors.fill: parent
            clip: true
            visible: map.selectedVehicle !== null && map.selectedVehicle.polyline !== null
                     && map.selectedVehicle.polyline !== undefined
            onPaint: {
                var vehicle = map.selectedVehicle
                if (vehicle === null || !vehicle.polyline)
                    return
                var ctx = getContext("2d")
                ctx.reset()
                var points = vehicle.polyline
                if (points.length < 2)
                    return
                var style = Transit.vehicleStyle(vehicle.type)
                ctx.strokeStyle = style.color
                ctx.lineWidth = 3
                ctx.lineCap = "round"
                ctx.lineJoin = "round"
                ctx.globalAlpha = 0.85
                ctx.beginPath()
                for (let i = 0; i < points.length; i++) {
                    let px = map.projectX(points[i][1])
                    let py = map.projectY(points[i][0])
                    if (i === 0)
                        ctx.moveTo(px, py)
                    else
                        ctx.lineTo(px, py)
                }
                ctx.stroke()
            }
        }

        Item {
            anchors.fill: parent
            clip: true

            // Station markers (nearby stops).
            Repeater {
                model: map.stations
                // While a route is selected, its own complete stop sequence is
                // shown instead of unrelated nearby-stop labels.
                visible: map.selectedVehicle === null

                delegate: Item {
                    id: stationMarker
                    required property var modelData
                    readonly property real dot: modelData.current ? 14 : 9

                    x: map.projectX(modelData.longitude) - dot / 2
                    y: map.projectY(modelData.latitude) - dot / 2
                    width: dot
                    height: dot

                    Rectangle {
                        anchors.fill: parent
                        radius: width / 2
                        color: stationMarker.modelData.current ? "#ffffff" : "#e8f1f6"
                        border.width: stationMarker.modelData.current ? 4 : 2
                        border.color: stationMarker.modelData.current ? "#1d5c86" : "#4f6f84"
                    }

                    Rectangle {
                        x: stationMarker.dot + 3
                        y: stationMarker.dot / 2 - height / 2
                        width: stationLabel.implicitWidth + 8
                        height: stationLabel.implicitHeight + 2
                        radius: 4
                        color: "#e6ffffff"

                        Text {
                            id: stationLabel
                            anchors.centerIn: parent
                            text: stationMarker.modelData.name
                            color: "#182735"
                            font.pixelSize: 10
                            font.weight: stationMarker.modelData.current ? Font.DemiBold : Font.Normal
                        }
                    }
                }
            }

            // Stop markers along the selected vehicle's route.
            // Past stops are dimmed, the current segment is highlighted,
            // upcoming stops are shown with full opacity — direction is clear
            // from the fade gradient along the route.
            Repeater {
                id: routeStopRepeater
                model: map.selectedVehicle !== null && map.selectedVehicle.stops
                       ? map.selectedVehicle.stops : []

                delegate: Item {
                    id: routeStop
                    required property var modelData
                    required property int index

                    readonly property var vehicle: map.selectedVehicle
                    readonly property bool isPast: vehicle !== null && index < vehicle.segmentIndex
                    readonly property bool isCurrent: vehicle !== null &&
                        (index === vehicle.segmentIndex || index === vehicle.segmentIndex + 1)
                    readonly property bool isEndpoint: index === 0 || index === routeStopRepeater.count - 1
                    readonly property bool labelLeft: index % 2 === 1
                    readonly property real dot: isCurrent ? 10 : (isEndpoint ? 8 : 6)

                    x: map.projectX(modelData.longitude) - dot / 2
                    y: map.projectY(modelData.latitude) - dot / 2
                    width: dot
                    height: dot
                    z: isCurrent || isEndpoint ? 2 : 1
                    visible: vehicle !== null

                    Rectangle {
                        anchors.fill: parent
                        radius: width / 2
                        color: routeStop.isPast ? "#b0bec5"
                             : (routeStop.isCurrent ? "#ffffff" : "#e8f1f6")
                        border.width: routeStop.isCurrent ? 3 : 2
                        border.color: routeStop.isPast ? "#90a4ae"
                                    : (routeStop.isCurrent
                                       ? Transit.vehicleStyle(routeStop.vehicle.type).color
                                       : "#4f6f84")
                        opacity: routeStop.isPast ? 0.5 : 1.0
                    }

                    // Label every stop, not just the endpoints/current hop.
                    // Alternating sides reduces collisions on dense bus routes.
                    Rectangle {
                        visible: routeStop.vehicle !== null
                        x: routeStop.labelLeft ? -width - 3 : routeStop.dot + 3
                        y: routeStop.dot / 2 - height / 2
                        width: stopLabel.implicitWidth + 8
                        height: stopLabel.implicitHeight + 2
                        radius: 4
                        color: routeStop.isPast ? "#40ffffff" : "#e6ffffff"

                        Text {
                            id: stopLabel
                            anchors.centerIn: parent
                            text: routeStop.modelData.name
                            color: routeStop.isPast ? "#78909c" : "#182735"
                            font.pixelSize: 9
                            font.weight: routeStop.isCurrent ? Font.DemiBold : Font.Normal
                        }
                    }
                }
            }

            // Vehicle markers — clicked via hit-testing in the drag area below.
            Repeater {
                model: map.vehicles

                delegate: Item {
                    id: vehicleMarker
                    required property var modelData
                    readonly property var style: Transit.vehicleStyle(modelData.type)
                    readonly property bool isSelected: map.selectedVehicle !== null
                        && map.selectedVehicle.id === modelData.id

                    x: map.projectX(modelData.longitude) - width / 2
                    y: map.projectY(modelData.latitude) - height / 2
                    width: vehicleLabel.implicitWidth + 10
                    height: 16
                    visible: x > -width && x < map.width && y > -height && y < map.height

                    Rectangle {
                        anchors.fill: parent
                        radius: 5
                        color: vehicleMarker.style.color
                        border.width: vehicleMarker.isSelected ? 3
                                     : (vehicleMarker.modelData.delayMinutes > 0 ? 2 : 1)
                        border.color: vehicleMarker.isSelected ? "#ffffff"
                                    : (vehicleMarker.modelData.delayMinutes > 0 ? "#ffd27a" : "#ffffff")

                        Text {
                            id: vehicleLabel
                            anchors.centerIn: parent
                            text: vehicleMarker.modelData.line
                            color: "white"
                            font.pixelSize: 10
                            font.weight: Font.Bold
                        }
                    }
                }
            }
        }

        MouseArea {
            id: dragArea
            anchors.fill: parent
            acceptedButtons: Qt.LeftButton
            preventStealing: true
            cursorShape: pressed ? Qt.ClosedHandCursor : Qt.OpenHandCursor

            property real lastX: 0
            property real lastY: 0
            property real wheelTotal: 0
            property real pressX: 0
            property real pressY: 0
            property bool dragged: false

            onPressed: function(mouse) {
                lastX = mouse.x
                lastY = mouse.y
                pressX = mouse.x
                pressY = mouse.y
                dragged = false
            }
            onPositionChanged: function(mouse) {
                if (!pressed)
                    return
                // Track whether this is a drag or a click.
                if (Math.abs(mouse.x - pressX) > 5 || Math.abs(mouse.y - pressY) > 5)
                    dragged = true
                if (!dragged)
                    return
                map.worldX -= mouse.x - lastX
                map.worldY -= mouse.y - lastY
                lastX = mouse.x
                lastY = mouse.y
                map.clampCenter()
            }
            onReleased: function(mouse) {
                // A click without drag: hit-test for a vehicle, else deselect.
                if (!dragged) {
                    let hit = map.hitTestVehicle(mouse.x, mouse.y)
                    if (hit !== null)
                        map.vehicleClicked(hit)
                    else
                        map.backgroundClicked()
                }
            }
            onDoubleClicked: function(mouse) {
                map.zoomAt(1, mouse.x, mouse.y)
            }
            // Touchpads send small deltas, so zoom one level per 120 units of scroll.
            onWheel: function(wheel) {
                wheelTotal += wheel.angleDelta.y
                if (Math.abs(wheelTotal) >= 120) {
                    map.zoomAt(wheelTotal > 0 ? 1 : -1, wheel.x, wheel.y)
                    wheelTotal = 0
                }
                wheel.accepted = true
            }
        }

        Column {
            anchors.right: parent.right
            anchors.top: parent.top
            anchors.margins: 8
            spacing: 6

            Controls.ToolButton {
                icon.name: "zoom-in"
                icon.color: "white"
                enabled: map.zoomLevel < map.maxZoom
                onClicked: map.zoomAt(1, map.width / 2, map.height / 2)
                Accessible.name: "Zoom in"
                Controls.ToolTip.visible: hovered
                Controls.ToolTip.text: "Zoom in"
                background: Rectangle {
                    radius: 12
                    color: "#a6182735"
                }
            }
            Controls.ToolButton {
                icon.name: "zoom-out"
                icon.color: "white"
                enabled: map.zoomLevel > map.minZoom
                onClicked: map.zoomAt(-1, map.width / 2, map.height / 2)
                Accessible.name: "Zoom out"
                Controls.ToolTip.visible: hovered
                Controls.ToolTip.text: "Zoom out"
                background: Rectangle {
                    radius: 12
                    color: "#a6182735"
                }
            }
            Controls.ToolButton {
                icon.name: "mark-location"
                icon.color: "white"
                onClicked: map.recenter()
                Accessible.name: "Center on stop"
                Controls.ToolTip.visible: hovered
                Controls.ToolTip.text: "Center on stop"
                background: Rectangle {
                    radius: 12
                    color: "#a6182735"
                }
            }
        }

        Rectangle {
            anchors.right: parent.right
            anchors.bottom: parent.bottom
            anchors.margins: 6
            width: attribution.implicitWidth + 8
            height: attribution.implicitHeight + 4
            radius: 4
            color: "#d9ffffff"

            Text {
                id: attribution
                anchors.centerIn: parent
                text: "© OpenStreetMap contributors"
                color: "#182735"
                font.pixelSize: 9
            }
        }
    }

    Item {
        id: mask
        anchors.fill: parent
        z: -1
        layer.enabled: true

        Rectangle {
            anchors.fill: parent
            radius: 12
        }
    }
}
