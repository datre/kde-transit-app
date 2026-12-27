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
    onWorldXChanged: emitViewport()
    onWorldYChanged: emitViewport()
    onZoomLevelChanged: emitViewport()
    onWidthChanged: {
        clampCenter()
        emitViewport()
    }
    onHeightChanged: {
        clampCenter()
        emitViewport()
    }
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

        Item {
            anchors.fill: parent
            clip: true

            Repeater {
                model: map.stations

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

            Repeater {
                model: map.vehicles

                delegate: Rectangle {
                    id: vehicleMarker
                    required property var modelData
                    readonly property var style: Transit.vehicleStyle(modelData.type)

                    x: map.projectX(modelData.longitude) - width / 2
                    y: map.projectY(modelData.latitude) - height / 2
                    width: vehicleLabel.implicitWidth + 10
                    height: 16
                    radius: 5
                    color: vehicleMarker.style.color
                    border.width: modelData.delayMinutes > 0 ? 2 : 1
                    border.color: modelData.delayMinutes > 0 ? "#ffd27a" : "#ffffff"
                    visible: x > -width && x < map.width && y > -height && y < map.height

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

        MouseArea {
            id: dragArea
            anchors.fill: parent
            acceptedButtons: Qt.LeftButton
            preventStealing: true
            cursorShape: pressed ? Qt.ClosedHandCursor : Qt.OpenHandCursor

            property real lastX: 0
            property real lastY: 0
            property real wheelTotal: 0

            onPressed: function(mouse) {
                lastX = mouse.x
                lastY = mouse.y
            }
            onPositionChanged: function(mouse) {
                if (!pressed)
                    return
                map.worldX -= mouse.x - lastX
                map.worldY -= mouse.y - lastY
                lastX = mouse.x
                lastY = mouse.y
                map.clampCenter()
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
