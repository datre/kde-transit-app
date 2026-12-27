pragma ComponentBehavior: Bound
import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as Controls
import org.kde.plasma.plasmoid
import org.kde.kirigami as Kirigami
import "../code/mvg.js" as Mvg
import "../code/mvv.js" as Mvv
import "../code/transitous.js" as Transitous
import "../code/geo.js" as Geo
import "../code/transit.js" as Transit

PlasmoidItem {
    id: root

    // Network modules export searchStops, nearbyStations and departures. Register new networks here.
    readonly property var networks: ({ mvg: Mvg })
    readonly property string searchNetwork: "mvg"

    property var stops: []
    property int selectedIndex: 0
    readonly property var currentStop: selectedIndex < stops.length ? stops[selectedIndex] : null
    readonly property bool mapEnabled: Plasmoid.configuration.mapEnabled !== undefined ? Plasmoid.configuration.mapEnabled : true
    readonly property bool showMap: mapEnabled && currentStop !== null

    // Settings (see configGeneral.qml). The map keeps a fixed height so that
    // the debug line and the vehicle panel cannot resize it.
    function clampInt(value, fallback, minimum, maximum) {
        var number = Number(value)
        if (isNaN(number))
            number = fallback
        return Math.max(minimum, Math.min(maximum, Math.round(number)))
    }
    readonly property int mapHeight: clampInt(Plasmoid.configuration.mapHeight, 250, 140, 800)
    readonly property int vehicleUpdateSeconds: clampInt(Plasmoid.configuration.vehicleUpdateSeconds, 1, 1, 30)
    readonly property int vehiclePollSeconds: clampInt(Plasmoid.configuration.vehiclePollSeconds, 120, 30, 900)
    readonly property int displayDepartureCap: 12
    property int departuresShown: displayDepartureCap
    readonly property var displayedDepartures: Transit.selectDisplayDepartures(upcomingDepartures, departuresShown)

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

    // Live vehicle positions via Transitous (no API key needed, all transport modes).
    property var liveVehicles: []
    property var liveRouteData: ({})
    property bool liveLoading: false
    property string liveError: ""
    property string liveDebug: ""
    property var lastViewportBounds: null
    property int lastViewportZoom: 14
    property int liveRequestId: 0
    property var liveRequest: null
    property double liveRequestStarted: 0
    property double liveLastRequestAt: 0
    property int liveFailures: 0
    // The API answers 429 when asked too often, so positions are polled rarely
    // and moved along their tracks locally in between (advanceLiveVehicles).
    property double liveRetryAfterMs: 0
    // Never start two requests closer together than this, however much the
    // view is panned: each one is several megabytes for the server.
    readonly property int liveMinGapMs: 15000
    readonly property int livePollSeconds: liveFailures === 0
        ? vehiclePollSeconds
        : Math.min(5 * vehiclePollSeconds, vehiclePollSeconds + 60 * liveFailures)
    property var selectedVehicle: null
    // Complete routes are fetched only for an explicitly selected vehicle and
    // cached for this session. No background prefetching is done.
    property var fullRouteCache: ({})
    property var fullRouteCacheKeys: []
    property var fullRoutePending: ({})
    property string fullRouteError: ""
    readonly property int fullRouteCacheMax: 30
    readonly property string liveStatus: {
        if (!showMap)
            return ""
        if (liveLoading)
            return "Loading live vehicles..."
        if (liveVehicles.length === 0) {
            if (liveError.length > 0)
                return "Live data unavailable"
            return liveDebug.length > 0 ? liveDebug : "No vehicles in view"
        }
        // Keep reporting the vehicles on screen while a refresh fails.
        var count = liveVehicles.length === 1 ? "1 vehicle live"
                                             : liveVehicles.length + " vehicles live"
        return liveError.length > 0 ? count + " · retrying" : count
    }

    function applyFullRoute(tripId, route) {
        if (selectedVehicle === null || selectedVehicle.tripId !== tripId || route === null)
            return
        var updates = { stops: route.stops }
        if (route.polyline !== null && route.polyline !== undefined && route.polyline.length > 1)
            updates.polyline = route.polyline
        if (route.destination)
            updates.destination = route.destination
        if (route.line)
            updates.line = route.line
        if (route.type)
            updates.type = route.type
        selectedVehicle = Object.assign({}, selectedVehicle, updates)
        fullRouteError = ""
        updateSelectedSegment()
    }

    function selectVehicle(vehicle) {
        // Show the viewport's hops immediately. /map/trips only returns hops
        // operating in the requested area/time window, so this may be partial.
        var route = Transitous.tripRoute(vehicle.tripId)
        if (route === null)
            route = liveRouteData[vehicle.id] || null
        selectedVehicle = Object.assign({}, vehicle, route !== null ? route : {})
        if (route !== null && route.destination)
            selectedVehicle.destination = route.destination
        fullRouteError = ""
        updateSelectedSegment()

        var tripId = vehicle.tripId
        if (!tripId)
            return
        if (fullRouteCache[tripId] !== undefined) {
            applyFullRoute(tripId, fullRouteCache[tripId])
            return
        }
        // Coalesce repeated clicks on the same trip, but allow a retry after a
        // stuck request. Other trips never block one another.
        var pendingAt = fullRoutePending[tripId] || 0
        if (pendingAt > 0 && Date.now() - pendingAt < 45000)
            return
        fullRoutePending[tripId] = Date.now()
        Transitous.fetchFullTrip(tripId, function(error, fullRoute) {
            delete fullRoutePending[tripId]
            if (error || fullRoute === null) {
                if (selectedVehicle !== null && selectedVehicle.tripId === tripId)
                    fullRouteError = "Full route unavailable; showing stops from the current map area."
                return
            }
            var nextCache = Object.assign({}, fullRouteCache)
            var nextKeys = fullRouteCacheKeys.slice()
            if (nextCache[tripId] === undefined)
                nextKeys.push(tripId)
            nextCache[tripId] = fullRoute
            while (nextKeys.length > fullRouteCacheMax)
                delete nextCache[nextKeys.shift()]
            fullRouteCacheKeys = nextKeys
            fullRouteCache = nextCache
            applyFullRoute(tripId, fullRoute)
        })
    }

    function deselectVehicle() {
        selectedVehicle = null
        fullRouteError = ""
    }

    // Recompute segmentIndex for the selected vehicle based on current time
    // and its full stop sequence.
    function updateSelectedSegment() {
        if (selectedVehicle === null || !selectedVehicle.stops)
            return
        var stops = selectedVehicle.stops
        var now = Date.now()
        for (let i = 0; i < stops.length - 1; i++) {
            let dep = stops[i].departureMs
            let arr = stops[i + 1].arrivalMs
            if (isNaN(dep))
                dep = stops[i].arrivalMs
            if (isNaN(arr))
                arr = stops[i + 1].departureMs
            if (isNaN(dep) || isNaN(arr))
                continue
            if (now >= dep && now <= arr) {
                let fraction = (arr > dep) ? (now - dep) / (arr - dep) : 0
                selectedVehicle = Object.assign({}, selectedVehicle, {
                    segmentIndex: i,
                    segmentFraction: Math.max(0, Math.min(1, fraction))
                })
                return
            }
        }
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
        departuresShown = displayDepartureCap
        liveVehicles = []
        liveRouteData = ({})
        liveError = ""
        selectedVehicle = null
        fullRouteError = ""
        loadDepartures()
        loadNearbyStations()
        if (showMap && lastViewportBounds !== null)
            fetchLiveVehicles(true)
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
        var mvgDone = false
        var mvvDone = false
        var mvgList = []
        var mvvList = []
        var mvgError = null

        function finishIfReady() {
            if (!mvgDone || !mvvDone || requestId !== departuresRequestId)
                return
            departuresLoading = false
            if (mvgError !== null && mvgList.length === 0 && mvvList.length === 0) {
                departures = []
                departuresError = "Departures are unavailable right now. Check your connection and try again."
                return
            }
            departuresError = ""
            lastUpdatedMs = Date.now()
            nowMs = lastUpdatedMs
            departures = Mvv.mergeDepartures(mvgList, mvvList)
        }

        networks[stop.network].departures(stop, function(error, list) {
            mvgDone = true
            mvgError = error
            mvgList = error ? [] : list
            finishIfReady()
        })
        Mvv.departures(stop, function(error, list) {
            mvvDone = true
            mvvList = error ? [] : list
            finishIfReady()
        })
    }

    function loadNearbyStations() {
        var stop = currentStop
        if (stop === null)
            return
        var requestId = ++nearbyRequestId
        networks[stop.network].nearbyStations(stop, function(error, list) {
            if (requestId !== nearbyRequestId)
                return
            nearbyStations = error ? [] : list.slice(0, 6)
        })
    }

    // Called by TransitMap when the viewport changes. Bounds are EPSG:3857 metres.
    function updateBbox(bounds, zoom) {
        // Convert Mercator metres to WGS84 lat/lon for the Transitous API.
        var topLeft = Geo.mercatorToLatLon(bounds.left, bounds.top)
        var bottomRight = Geo.mercatorToLatLon(bounds.right, bounds.bottom)
        lastViewportBounds = {
            minLat: bottomRight.latitude,
            minLon: topLeft.longitude,
            maxLat: topLeft.latitude,
            maxLon: bottomRight.longitude
        }
        lastViewportZoom = zoom
        bboxDebounce.interval = 500
        bboxDebounce.restart()
    }

    // `boundsChanged` is true when the view moved: the old response is about a
    // different area, so it is aborted. A periodic poll instead waits for the
    // request in flight — a slow API must not be restarted forever.
    function fetchLiveVehicles(boundsChanged) {
        if (!showMap || lastViewportBounds === null)
            return
        // The server told us to wait; honour it instead of earning a longer ban.
        if (Date.now() < liveRetryAfterMs)
            return
        // A poll never interrupts a request in flight — restarting a slow
        // request forever would earn a rate limit. Only a request older than
        // the watchdog is considered stuck and dropped.
        if (liveRequest !== null && !boundsChanged
                && Date.now() - liveRequestStarted < 45000)
            return
        // Coalesce panning and zooming into at most one request per interval.
        var sinceLast = Date.now() - liveLastRequestAt
        if (sinceLast < liveMinGapMs) {
            if (boundsChanged) {
                bboxDebounce.interval = Math.max(200, liveMinGapMs - sinceLast)
                bboxDebounce.restart()
            }
            return
        }
        // Bump the id before aborting: an aborted request reports status 0, and
        // its callback must be recognised as stale instead of shown as an error.
        var requestId = ++liveRequestId
        if (liveRequest !== null) {
            try {
                liveRequest.abort()
            } catch (ignored) {
                // Already finished.
            }
            liveRequest = null
        }
        // Only show the loading indicator when we have no data yet.
        // On subsequent polls, keep showing the existing vehicles while
        // refreshing in the background — avoids flickering every 30 seconds.
        if (liveVehicles.length === 0)
            liveLoading = true
        liveError = ""
        liveDebug = ""
        liveRequestStarted = Date.now()
        liveLastRequestAt = liveRequestStarted
        liveRequest = Transitous.fetchVehicles(lastViewportBounds, lastViewportZoom, function(error, vehicles, routeData) {
            if (requestId !== liveRequestId)
                return
            liveRequest = null
            liveLoading = false
            if (error) {
                liveFailures = liveFailures + 1
                liveError = "Live data unavailable"
                liveDebug = "Error: " + error.message
                if (error.retryAfterSeconds > 0)
                    liveRetryAfterMs = Date.now() + error.retryAfterSeconds * 1000
                return
            }
            liveFailures = 0
            liveRetryAfterMs = 0
            liveError = ""
            liveVehicles = vehicles
            liveRouteData = routeData
            liveDebug = Transitous.lastDebugInfo
            // Keep the selected vehicle's data fresh, or deselect if it left the view.
            if (selectedVehicle !== null) {
                let stillThere = null
                for (let i = 0; i < vehicles.length; i++) {
                    if (vehicles[i].id === selectedVehicle.id) {
                        stillThere = vehicles[i]
                        break
                    }
                }
                if (stillThere !== null) {
                    // Update position from the lightweight data, keep the
                    // full route details (polyline, stops) we already fetched.
                    selectedVehicle = Object.assign({}, selectedVehicle, {
                        latitude: stillThere.latitude,
                        longitude: stillThere.longitude,
                        delayMinutes: stillThere.delayMinutes
                    })
                    updateSelectedSegment()
                } else {
                    selectedVehicle = null
                }
            }
        })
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
        interval: 500
        repeat: false
        onTriggered: root.fetchLiveVehicles(true)
    }

    // Poll Transitous for updated vehicle positions. Slows down while the API
    // is failing, and retries quickly while the map is still empty.
    // Move the vehicles along their tracks between API polls. The hop times
    // already say where a vehicle is, so this needs no request at all — which
    // is what keeps the widget under the API's rate limit.
    function advanceLiveVehicles() {
        if (!showMap || liveVehicles.length === 0)
            return
        var advanced = Transitous.refreshPositions(Date.now())
        if (advanced.vehicles.length === 0)
            return
        liveVehicles = advanced.vehicles
        liveRouteData = advanced.routeData
        if (selectedVehicle !== null) {
            for (let i = 0; i < advanced.vehicles.length; i++) {
                if (advanced.vehicles[i].id === selectedVehicle.id) {
                    selectedVehicle = Object.assign({}, selectedVehicle, {
                        latitude: advanced.vehicles[i].latitude,
                        longitude: advanced.vehicles[i].longitude,
                        delayMinutes: advanced.vehicles[i].delayMinutes
                    })
                    updateSelectedSegment()
                    break
                }
            }
        }
    }

    Timer {
        interval: root.vehicleUpdateSeconds * 1000
        running: root.showMap && root.visible
        repeat: true
        onTriggered: root.advanceLiveVehicles()
    }

    Timer {
        interval: root.livePollSeconds * 1000
        running: root.showMap && root.visible
        repeat: true
        onTriggered: root.fetchLiveVehicles(false)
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
                            text: {
                                if (root.currentStop !== null && root.currentStop.transportTypes.indexOf("BUS") !== -1
                                        && root.departures.length === 0)
                                    return "No departures found. Regional buses outside Munich city are included via MVV EFA."
                                return "No upcoming departures."
                            }
                            color: "#d6ecf5"
                            font.pixelSize: 13
                            wrapMode: Text.Wrap
                            Layout.fillWidth: true
                        }
                        Repeater {
                            model: root.displayedDepartures
                            delegate: DepartureRow {
                                required property var modelData
                                Layout.fillWidth: true
                                departure: modelData
                                nowMs: root.nowMs
                            }
                        }
                        Controls.Button {
                            visible: root.upcomingDepartures.length > root.displayedDepartures.length
                            Layout.fillWidth: true
                            text: "Show more (" + (root.upcomingDepartures.length - root.displayedDepartures.length) + " remaining)"
                            onClicked: root.departuresShown += root.displayDepartureCap
                        }
                    }
                }

                Rectangle {
                    visible: root.showMap
                    Layout.fillWidth: true
                    // Size to the content so the configured map height decides
                    // the layout, never a text line appearing.
                    implicitHeight: mapLayout.implicitHeight + 28
                    radius: 16
                    color: "#20ffffff"

                    ColumnLayout {
                        id: mapLayout
                        anchors.fill: parent
                        anchors.margins: 14
                        spacing: 8

                        RowLayout {
                            Layout.fillWidth: true
                            Text {
                                text: "LIVE MAP"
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
                        // Always exactly one line tall, so diagnostics appearing
                        // or disappearing cannot resize the map.
                        Item {
                            Layout.fillWidth: true
                            Layout.preferredHeight: Math.max(12, debugText.implicitHeight)

                            Text {
                                id: debugText
                                anchors.left: parent.left
                                anchors.right: parent.right
                                anchors.verticalCenter: parent.verticalCenter
                                text: root.liveDebug
                                color: "#88aacc"
                                font.pixelSize: 9
                                elide: Text.ElideRight
                            }
                        }
                        TransitMap {
                            Layout.fillWidth: true
                            Layout.preferredHeight: root.mapHeight
                            centerLat: root.currentStop !== null ? root.currentStop.latitude : 48.137245
                            centerLon: root.currentStop !== null ? root.currentStop.longitude : 11.575421
                            stations: root.mapStations
                            vehicles: root.liveVehicles
                            selectedVehicle: root.selectedVehicle
                            onViewportChanged: function(bounds, zoom) {
                                root.updateBbox(bounds, zoom)
                            }
                            onVehicleClicked: function(vehicle) {
                                root.selectVehicle(vehicle)
                            }
                            onBackgroundClicked: {
                                root.deselectVehicle()
                            }
                        }

                        // Vehicle detail panel — shown when a vehicle is selected.
                        ColumnLayout {
                            visible: root.selectedVehicle !== null
                            Layout.fillWidth: true
                            spacing: 6

                            Rectangle {
                                Layout.fillWidth: true
                                Layout.preferredHeight: 1
                                color: "#30ffffff"
                            }

                            RowLayout {
                                Layout.fillWidth: true
                                spacing: 8

                                Rectangle {
                                    Layout.preferredWidth: lineBadgeText.implicitWidth + 16
                                    Layout.preferredHeight: 24
                                    radius: 7
                                    color: root.selectedVehicle !== null
                                           ? Transit.vehicleStyle(root.selectedVehicle.type).color
                                           : "transparent"

                                    Text {
                                        id: lineBadgeText
                                        anchors.centerIn: parent
                                        text: root.selectedVehicle !== null ? root.selectedVehicle.line : ""
                                        color: "white"
                                        font.pixelSize: 12
                                        font.weight: Font.Bold
                                    }
                                }

                                Text {
                                    text: root.selectedVehicle !== null ? root.selectedVehicle.destination : ""
                                    color: "white"
                                    font.pixelSize: 14
                                    font.weight: Font.DemiBold
                                    elide: Text.ElideRight
                                    Layout.fillWidth: true
                                }

                                Controls.ToolButton {
                                    icon.name: "window-close-symbolic"
                                    onClicked: root.deselectVehicle()
                                    Accessible.name: "Close vehicle details"
                                    Controls.ToolTip.visible: hovered
                                    Controls.ToolTip.text: "Close"
                                }
                            }

                            // Stop list: past stops dimmed, upcoming stops bright.
                            // The current segment is highlighted so direction is clear.
                            ListView {
                                Layout.fillWidth: true
                                Layout.preferredHeight: Math.min(contentHeight, 160)
                                clip: true
                                model: root.selectedVehicle !== null && root.selectedVehicle.stops
                                       ? root.selectedVehicle.stops : []
                                spacing: 2

                                delegate: RowLayout {
                                    id: stopRow
                                    required property var modelData
                                    required property int index
                                    Layout.fillWidth: true
                                    spacing: 8

                                    readonly property var vehicle: root.selectedVehicle
                                    readonly property bool isPast: vehicle !== null && index < vehicle.segmentIndex
                                    readonly property bool isCurrent: vehicle !== null &&
                                        (index === vehicle.segmentIndex || index === vehicle.segmentIndex + 1)

                                    Rectangle {
                                        Layout.preferredWidth: 8
                                        Layout.preferredHeight: 8
                                        radius: 4
                                        color: stopRow.isPast ? "#90a4ae"
                                             : (stopRow.isCurrent ? "#ffffff" : "#cbe7f3")
                                        border.width: stopRow.isCurrent ? 2 : 0
                                        border.color: stopRow.vehicle !== null
                                            ? Transit.vehicleStyle(stopRow.vehicle.type).color
                                            : "transparent"
                                        opacity: stopRow.isPast ? 0.4 : 1.0
                                    }

                                    Text {
                                        text: stopRow.modelData.name
                                        color: stopRow.isPast ? "#78909c" : "white"
                                        font.pixelSize: 12
                                        font.weight: stopRow.isCurrent ? Font.DemiBold : Font.Normal
                                        opacity: stopRow.isPast ? 0.5 : 1.0
                                        elide: Text.ElideRight
                                        Layout.fillWidth: true
                                    }

                                    Text {
                                        visible: stopRow.isCurrent
                                        text: stopRow.index === stopRow.vehicle.segmentIndex ? "◀ here" : "next ▶"
                                        color: "#cbe7f3"
                                        font.pixelSize: 10
                                    }
                                }
                            }

                            Text {
                                visible: root.fullRouteError.length > 0
                                Layout.fillWidth: true
                                text: root.fullRouteError
                                color: "#ffd27a"
                                font.pixelSize: 10
                                wrapMode: Text.Wrap
                            }
                        }
                    }
                }

                Text {
                    Layout.fillWidth: true
                    Layout.bottomMargin: 12
                    horizontalAlignment: Text.AlignHCenter
                    wrapMode: Text.Wrap
                    text: "Departures by MVG · regional buses by MVV"
                          + (root.showMap ? " · live vehicles by Transitous" : "")
                          + (root.showMap ? " · Map © OpenStreetMap contributors" : "")
                    color: "#b8d5e4"
                    font.pixelSize: 10
                }
            }
        }
    }
}
