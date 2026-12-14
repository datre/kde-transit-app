pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as Controls
import QtWebSockets
import org.kde.plasma.plasmoid
import org.kde.kirigami as Kirigami
import "../code/mvg.js" as Mvg
import "../code/geops.js" as Geops
import "../code/transit.js" as Transit

PlasmoidItem {
    id: root

    // Network modules export searchStops, nearbyStations and departures. Register new networks here.
    readonly property var networks: ({ mvg: Mvg })
    readonly property string searchNetwork: "mvg"

    property var stops: []
    property int selectedIndex: 0
    readonly property var currentStop: selectedIndex < stops.length ? stops[selectedIndex] : null
    readonly property bool showMap: currentStop !== null && servesSBahn(currentStop)
    readonly property string geopsKey: Plasmoid.configuration.geopsApiKey || ""

    property var departures: []
    property var nearbyStations: []
    property bool departuresLoading: false
    property string departuresError: ""
    property double lastUpdatedMs: 0
    property int departuresRequestId: 0
    property int nearbyRequestId: 0
    property double nowMs: Date.now()
    readonly property var upcomingDepartures: departures.filter(function(departure) {
        return departure.expectedMs >= nowMs - 60000
    })
    readonly property var nextDeparture: upcomingDepartures.length > 0 ? upcomingDepartures[0] : null
    readonly property string subtitle: {
        if (currentStop === null)
            return "Add a stop to see departures"
        if (lastUpdatedMs > 0)
            return "Updated " + Transit.clockTime(lastUpdatedMs)
        return "Loading departures..."
    }
    readonly property var mapStations: currentStop === null ? [] : [{
        name: currentStop.name,
        latitude: currentStop.latitude,
        longitude: currentStop.longitude,
        current: true
    }].concat(nearbyStations.map(function(station) {
        return { name: station.name, latitude: station.latitude, longitude: station.longitude, current: false }
    }))

    property bool searchOpen: false
    property string searchDraft: ""
    property var searchResults: []
    property string searchMessage: ""
    property int searchRequestId: 0

    readonly property bool liveEnabled: showMap && geopsKey.length > 0
    property string bboxCommand: ""
    property var liveVehicles: ({})
    property int liveVersion: 0
    property double vehicleNowMs: Date.now()
    readonly property var liveVehiclesView: buildLiveVehicles(vehicleNowMs, liveVersion)
    readonly property string liveStatus: {
        if (!showMap)
            return ""
        if (geopsKey.length === 0)
            return "Add a geOps key in settings for live trains"
        if (liveSocket.status === WebSocket.Open)
            return liveVehiclesView.length === 1 ? "1 S-Bahn live" : liveVehiclesView.length + " S-Bahn live"
        if (liveSocket.status === WebSocket.Connecting)
            return "Connecting to live feed..."
        return "Live feed unavailable"
    }

    function parseStops(text) {
        try {
            let list = JSON.parse(text || "[]")
            return Array.isArray(list) ? list : []
        } catch (error) {
            return []
        }
    }

    function servesSBahn(stop) {
        return stop !== null && stop.transportTypes.indexOf("SBAHN") !== -1
    }

    function saveStops(list) {
        stops = list
        Plasmoid.configuration.stops = JSON.stringify(list)
    }

    function selectStop(index) {
        selectedIndex = index
        Plasmoid.configuration.selectedIndex = index
        refreshStop()
    }

    function refreshStop() {
        departures = []
        departuresError = ""
        nearbyStations = []
        loadDepartures()
        loadNearbyStations()
    }

    function addStop(place) {
        var index = -1
        for (let i = 0; i < stops.length; i++) {
            if (stops[i].id === place.id) {
                index = i
                break
            }
        }
        if (index === -1) {
            let list = stops.slice()
            list.push(place)
            saveStops(list)
            index = list.length - 1
        }
        closeSearch()
        selectStop(index)
    }

    function removeStop(index) {
        var list = stops.slice()
        list.splice(index, 1)
        saveStops(list)
        selectStop(Math.max(0, Math.min(index, list.length - 1)))
    }

    function closeSearch() {
        searchOpen = false
        searchDraft = ""
        searchResults = []
        searchMessage = ""
        searchRequestId++
        searchDebounce.stop()
    }

    function searchStops(text) {
        var query = text.trim()
        if (query.length < 2) {
            searchResults = []
            searchMessage = query.length > 0 ? "Type at least 2 characters" : ""
            return
        }
        var requestId = ++searchRequestId
        searchResults = []
        searchMessage = "Searching..."
        networks[searchNetwork].searchStops(query, function(error, places) {
            if (requestId !== searchRequestId)
                return
            if (error) {
                searchMessage = "Search failed. Try again."
                return
            }
            searchMessage = places.length > 0 ? "" : "No matching stops found."
            searchResults = places
        })
    }

    function loadDepartures() {
        var stop = currentStop
        if (stop === null) {
            departures = []
            departuresLoading = false
            return
        }
        var requestId = ++departuresRequestId
        departuresLoading = true
        networks[stop.network].departures(stop, function(error, list) {
            if (requestId !== departuresRequestId)
                return
            departuresLoading = false
            if (error) {
                departures = []
                departuresError = "Departures are unavailable right now. Check your connection and try again."
                return
            }
            departuresError = ""
            lastUpdatedMs = Date.now()
            nowMs = lastUpdatedMs
            departures = list
        })
    }

    function loadNearbyStations() {
        var stop = currentStop
        if (!servesSBahn(stop))
            return
        var requestId = ++nearbyRequestId
        networks[stop.network].nearbyStations(stop, function(error, list) {
            if (requestId !== nearbyRequestId)
                return
            nearbyStations = error ? [] : list.filter(servesSBahn).slice(0, 6)
        })
    }

    function updateBbox(bounds, zoom) {
        bboxCommand = Geops.bboxCommand(bounds, zoom)
        bboxDebounce.restart()
    }

    function sendBbox() {
        if (liveSocket.status === WebSocket.Open && bboxCommand.length > 0)
            liveSocket.sendTextMessage(bboxCommand)
    }

    function reconnectLive() {
        liveSocket.active = false
        liveSocket.active = Qt.binding(function() { return root.liveEnabled })
    }

    function clearLive() {
        liveVehicles = ({})
        liveVersion++
    }

    function handleLiveMessage(text) {
        var items = Geops.parseEvents(text)
        if (items.length === 0)
            return
        var now = Date.now()
        for (let key in liveVehicles) {
            if (liveVehicles[key].seen < now - Geops.STALE_MS)
                delete liveVehicles[key]
        }
        for (let i = 0; i < items.length; i++) {
            if (items[i].type === "vehicle")
                liveVehicles[items[i].id] = { feature: items[i].feature, seen: now }
            else if (items[i].type === "deleted")
                delete liveVehicles[items[i].id]
        }
        liveVersion++
    }

    // The version argument is unused on purpose: it makes this binding re-run when liveVehicles changes.
    function buildLiveVehicles(nowValue, version) {
        var result = []
        for (let key in liveVehicles) {
            let position = Geops.vehiclePosition(liveVehicles[key].feature, nowValue)
            if (position !== null)
                result.push(position)
        }
        return result
    }

    Timer {
        interval: 30000
        running: root.currentStop !== null
        repeat: true
        onTriggered: root.loadDepartures()
    }

    Timer {
        interval: 15000
        running: true
        repeat: true
        onTriggered: root.nowMs = Date.now()
    }

    Timer {
        id: searchDebounce
        interval: 400
        repeat: false
        onTriggered: root.searchStops(root.searchDraft)
    }

    Timer {
        id: bboxDebounce
        interval: 300
        repeat: false
        onTriggered: root.sendBbox()
    }

    Timer {
        interval: 2000
        running: root.liveEnabled
        repeat: true
        onTriggered: root.vehicleNowMs = Date.now()
    }

    Timer {
        interval: 10000
        running: liveSocket.status === WebSocket.Open
        repeat: true
        onTriggered: liveSocket.sendTextMessage("PING")
    }

    Timer {
        interval: 30000
        running: root.liveEnabled && (liveSocket.status === WebSocket.Error || liveSocket.status === WebSocket.Closed)
        repeat: false
        onTriggered: root.reconnectLive()
    }

    WebSocket {
        id: liveSocket
        url: Geops.socketUrl(root.geopsKey)
        active: root.liveEnabled
        onStatusChanged: {
            if (liveSocket.status === WebSocket.Open)
                root.sendBbox()
            else if (liveSocket.status === WebSocket.Closed)
                root.clearLive()
        }
        onTextMessageReceived: function(message) {
            root.handleLiveMessage(message)
        }
    }

    Component.onCompleted: {
        stops = parseStops(Plasmoid.configuration.stops)
        selectedIndex = Math.max(0, Math.min(Plasmoid.configuration.selectedIndex, stops.length - 1))
        refreshStop()
    }

    compactRepresentation: Item {
        implicitWidth: compactRow.implicitWidth + 20
        implicitHeight: 36

        RowLayout {
            id: compactRow
            anchors.centerIn: parent
            spacing: 6

            Rectangle {
                visible: root.nextDeparture !== null
                Layout.preferredWidth: compactLine.implicitWidth + 10
                Layout.preferredHeight: 22
                radius: 7
                color: root.nextDeparture !== null ? Transit.vehicleStyle(root.nextDeparture.type).color : "transparent"

                Text {
                    id: compactLine
                    anchors.centerIn: parent
                    text: root.nextDeparture !== null ? root.nextDeparture.line : ""
                    color: "white"
                    font.pixelSize: 12
                    font.weight: Font.Bold
                }
            }
            Text {
                text: root.nextDeparture !== null
                      ? Transit.relativeTime(root.nextDeparture, root.nowMs)
                      : (root.currentStop !== null ? "--" : "Transit")
                color: Kirigami.Theme.textColor
                font.pixelSize: 14
                font.weight: Font.DemiBold
            }
        }
    }

    fullRepresentation: Item {
        Layout.minimumWidth: 390
        Layout.minimumHeight: 540
        Layout.preferredWidth: 430
        Layout.preferredHeight: 700

        Rectangle {
            anchors.fill: parent
            gradient: Gradient {
                GradientStop { position: 0.0; color: "#167eae" }
                GradientStop { position: 0.52; color: "#2469a1" }
                GradientStop { position: 1.0; color: "#234f79" }
            }
        }

        Flickable {
            id: boardScroll
            anchors.fill: parent
            contentWidth: width
            contentHeight: boardContent.implicitHeight + 36
            clip: true
            boundsBehavior: Flickable.StopAtBounds

            ColumnLayout {
                id: boardContent
                x: 20
                y: 18
                width: boardScroll.width - 40
                spacing: 16

                Item {
                    Layout.fillWidth: true
                    Layout.preferredHeight: 52

                    ColumnLayout {
                        anchors.centerIn: parent
                        width: Math.max(100, parent.width - 130)
                        spacing: 1
                        Text {
                            text: root.currentStop !== null ? root.currentStop.name : "Transit Board"
                            color: "white"
                            font.pixelSize: 22
                            font.weight: Font.Medium
                            elide: Text.ElideRight
                            horizontalAlignment: Text.AlignHCenter
                            Layout.fillWidth: true
                        }
                        Text {
                            text: root.subtitle
                            color: "#cbe7f3"
                            font.pixelSize: 12
                            horizontalAlignment: Text.AlignHCenter
                            Layout.fillWidth: true
                        }
                    }
                    RowLayout {
                        anchors.right: parent.right
                        anchors.verticalCenter: parent.verticalCenter
                        spacing: 0
                        Controls.ToolButton {
                            icon.name: "search"
                            onClicked: {
                                if (root.searchOpen) {
                                    root.closeSearch()
                                } else {
                                    root.searchOpen = true
                                    Qt.callLater(function() { stopSearch.forceActiveFocus() })
                                }
                            }
                            Accessible.name: "Search for a stop"
                            Controls.ToolTip.visible: hovered
                            Controls.ToolTip.text: "Search for a stop"
                        }
                        Controls.ToolButton {
                            icon.name: "view-refresh"
                            enabled: root.currentStop !== null
                            onClicked: root.loadDepartures()
                            Accessible.name: "Refresh departures"
                            Controls.ToolTip.visible: hovered
                            Controls.ToolTip.text: "Refresh departures"
                        }
                        Controls.ToolButton {
                            icon.name: "user-trash-symbolic"
                            enabled: root.currentStop !== null
                            onClicked: root.removeStop(root.selectedIndex)
                            Accessible.name: "Remove this stop"
                            Controls.ToolTip.visible: hovered
                            Controls.ToolTip.text: "Remove this stop"
                        }
                    }
                }

                RowLayout {
                    visible: root.searchOpen
                    Layout.fillWidth: true
                    spacing: 8

                    Controls.TextField {
                        id: stopSearch
                        Layout.fillWidth: true
                        placeholderText: "Search stop, station or address"
                        placeholderTextColor: "#617584"
                        color: "#182735"
                        selectionColor: "#287db0"
                        selectedTextColor: "white"
                        onAccepted: root.searchStops(text)
                        onTextEdited: {
                            root.searchDraft = text
                            root.searchRequestId++
                            root.searchResults = []
                            var length = text.trim().length
                            root.searchMessage = length > 0 && length < 2 ? "Type at least 2 characters" : ""
                            if (length >= 2) {
                                root.searchMessage = "Searching..."
                                searchDebounce.restart()
                            } else {
                                searchDebounce.stop()
                            }
                        }
                        background: Rectangle {
                            radius: 9
                            color: "#eaf6fb"
                        }
                    }
                }
                Text {
                    visible: root.searchOpen && root.searchMessage.length > 0
                    text: root.searchMessage
                    color: "#d8edf7"
                    font.pixelSize: 12
                    Layout.fillWidth: true
                }
                ColumnLayout {
                    visible: root.searchOpen && root.searchResults.length > 0
                    Layout.fillWidth: true
                    spacing: 2

                    Repeater {
                        model: root.searchResults
                        delegate: Controls.ItemDelegate {
                            id: resultDelegate
                            required property var modelData
                            Layout.fillWidth: true
                            Layout.preferredHeight: 50
                            onClicked: root.addStop(modelData)
                            Accessible.name: modelData.name + (modelData.place ? ", " + modelData.place : "")
                            background: Rectangle {
                                radius: 8
                                color: resultDelegate.hovered ? "#3dffffff" : "#20ffffff"
                            }
                            contentItem: RowLayout {
                                spacing: 10
                                Kirigami.Icon {
                                    source: "mark-location"
                                    Layout.preferredWidth: 20
                                    Layout.preferredHeight: 20
                                }
                                ColumnLayout {
                                    Layout.fillWidth: true
                                    spacing: 1
                                    Text {
                                        text: resultDelegate.modelData.name
                                        color: "white"
                                        font.pixelSize: 14
                                        font.weight: Font.DemiBold
                                        elide: Text.ElideRight
                                        Layout.fillWidth: true
                                    }
                                    Text {
                                        text: resultDelegate.modelData.place
                                        color: "#cbe7f3"
                                        font.pixelSize: 11
                                        elide: Text.ElideRight
                                        Layout.fillWidth: true
                                    }
                                }
                                Row {
                                    spacing: 4
                                    Repeater {
                                        model: resultDelegate.modelData.transportTypes
                                        delegate: Rectangle {
                                            id: chip
                                            required property var modelData
                                            implicitWidth: chipText.implicitWidth + 8
                                            implicitHeight: 16
                                            radius: 4
                                            color: Transit.vehicleStyle(chip.modelData).color

                                            Text {
                                                id: chipText
                                                anchors.centerIn: parent
                                                text: Transit.vehicleStyle(chip.modelData).short
                                                color: "white"
                                                font.pixelSize: 9
                                                font.weight: Font.Bold
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                Flickable {
                    visible: root.stops.length > 0
                    Layout.fillWidth: true
                    Layout.preferredHeight: 36
                    contentWidth: pillRow.implicitWidth
                    contentHeight: height
                    clip: true
                    boundsBehavior: Flickable.StopAtBounds

                    Row {
                        id: pillRow
                        height: parent.height
                        spacing: 8

                        Repeater {
                            model: root.stops
                            delegate: Controls.ItemDelegate {
                                id: pill
                                required property var modelData
                                required property int index
                                readonly property bool selected: index === root.selectedIndex
                                height: 32
                                width: pillText.implicitWidth + 28
                                onClicked: root.selectStop(index)
                                Accessible.name: "Show departures for " + modelData.name
                                background: Rectangle {
                                    radius: 16
                                    color: pill.selected ? "#f2ffffff" : "#20ffffff"
                                }
                                contentItem: Text {
                                    id: pillText
                                    text: pill.modelData.name
                                    color: pill.selected ? "#1d5c86" : "white"
                                    font.pixelSize: 13
                                    font.weight: Font.DemiBold
                                    horizontalAlignment: Text.AlignHCenter
                                    verticalAlignment: Text.AlignVCenter
                                }
                            }
                        }
                    }
                }

                Text {
                    visible: root.departuresError.length > 0
                    text: root.departuresError
                    color: "#ffe2bf"
                    font.pixelSize: 12
                    wrapMode: Text.Wrap
                    Layout.fillWidth: true
                }

                Rectangle {
                    Layout.fillWidth: true
                    implicitHeight: departureColumn.implicitHeight + 28
                    radius: 16
                    color: "#20ffffff"

                    ColumnLayout {
                        id: departureColumn
                        anchors.fill: parent
                        anchors.margins: 14
                        spacing: 10

                        RowLayout {
                            Layout.fillWidth: true
                            Text {
                                text: "NEXT DEPARTURES"
                                color: "#cbe7f3"
                                font.pixelSize: 11
                                font.weight: Font.DemiBold
                            }
                            Item { Layout.fillWidth: true }
                            Text {
                                visible: root.upcomingDepartures.length > 0
                                text: root.upcomingDepartures.length + " upcoming"
                                color: "#cbe7f3"
                                font.pixelSize: 11
                            }
                        }
                        Text {
                            visible: root.currentStop === null
                            text: "Search for a stop to see its departures."
                            color: "#d6ecf5"
                            font.pixelSize: 13
                            wrapMode: Text.Wrap
                            Layout.fillWidth: true
                        }
                        Text {
                            visible: root.currentStop !== null && root.upcomingDepartures.length === 0
                                     && !root.departuresLoading && root.departuresError.length === 0
                            text: "No upcoming departures."
                            color: "#d6ecf5"
                            font.pixelSize: 13
                            Layout.fillWidth: true
                        }
                        Repeater {
                            model: root.upcomingDepartures.slice(0, 10)
                            delegate: DepartureRow {
                                required property var modelData
                                Layout.fillWidth: true
                                departure: modelData
                                nowMs: root.nowMs
                            }
                        }
                    }
                }

                Rectangle {
                    visible: root.showMap
                    Layout.fillWidth: true
                    implicitHeight: 300
                    radius: 16
                    color: "#20ffffff"

                    ColumnLayout {
                        anchors.fill: parent
                        anchors.margins: 14
                        spacing: 8

                        RowLayout {
                            Layout.fillWidth: true
                            Text {
                                text: "S-BAHN MAP"
                                color: "#cbe7f3"
                                font.pixelSize: 11
                                font.weight: Font.DemiBold
                            }
                            Item { Layout.fillWidth: true }
                            Text {
                                text: root.liveStatus
                                color: "#cbe7f3"
                                font.pixelSize: 11
                                elide: Text.ElideRight
                                Layout.maximumWidth: 230
                            }
                        }
                        TransitMap {
                            Layout.fillWidth: true
                            Layout.fillHeight: true
                            centerLat: root.currentStop !== null ? root.currentStop.latitude : 48.137245
                            centerLon: root.currentStop !== null ? root.currentStop.longitude : 11.575421
                            stations: root.mapStations
                            vehicles: root.liveVehiclesView
                            onViewportChanged: function(bounds, zoom) {
                                root.updateBbox(bounds, zoom)
                            }
                        }
                    }
                }

                Text {
                    Layout.fillWidth: true
                    Layout.bottomMargin: 12
                    horizontalAlignment: Text.AlignHCenter
                    wrapMode: Text.Wrap
                    text: "Departures by MVG"
                          + (root.geopsKey.length > 0 && root.showMap ? " · live trains by geOps" : "")
                          + (root.showMap ? " · Map © OpenStreetMap contributors" : "")
                    color: "#b8d5e4"
                    font.pixelSize: 10
                }
            }
        }
    }
}
