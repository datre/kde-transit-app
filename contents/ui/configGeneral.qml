import QtQuick
import QtQuick.Controls as QQC2
import QtQuick.Layouts
import org.kde.kirigami as Kirigami

Kirigami.FormLayout {
    property alias cfg_mapEnabled: mapCheckbox.checked
    property alias cfg_mapHeight: mapHeightSpin.value
    property alias cfg_vehicleUpdateSeconds: updateSpin.value
    property alias cfg_vehiclePollSeconds: pollSpin.value

    QQC2.CheckBox {
        id: mapCheckbox
        Kirigami.FormData.label: "Show live map:"
        text: "Map with nearby stops and live vehicle positions (all transport modes)"
    }

    QQC2.SpinBox {
        id: mapHeightSpin
        Kirigami.FormData.label: "Map height:"
        from: 140
        to: 800
        stepSize: 10
        editable: true
        textFromValue: function(value) { return value + " px" }
    }

    QQC2.SpinBox {
        id: updateSpin
        Kirigami.FormData.label: "Move vehicles every:"
        from: 1
        to: 30
        stepSize: 1
        editable: true
        textFromValue: function(value) { return value + " s" }
    }

    QQC2.SpinBox {
        id: pollSpin
        Kirigami.FormData.label: "Fetch live data every:"
        from: 30
        to: 900
        stepSize: 30
        editable: true
        textFromValue: function(value) {
            return value < 60 ? value + " s"
                : (value % 60 === 0 ? (value / 60) + " min"
                                   : Math.floor(value / 60) + " min " + (value % 60) + " s")
        }
    }

    QQC2.Label {
        Layout.fillWidth: true
        wrapMode: Text.WordWrap
        opacity: 0.8
        text: "Vehicle positions are moved along their tracks locally between fetches, so a short update interval costs no requests. Only the fetch interval asks the API; keep it at 2 minutes or more, otherwise Transitous rate-limits the widget (HTTP 429)."
    }

    QQC2.Label {
        Layout.fillWidth: true
        wrapMode: Text.WordWrap
        opacity: 0.8
        text: "Live vehicle positions are provided by Transitous (transitous.org) — free, no API key needed. Covers S-Bahn, U-Bahn, tram and bus. Positions are estimated from realtime schedule data."
    }

    QQC2.Label {
        Layout.fillWidth: true
        wrapMode: Text.WordWrap
        opacity: 0.8
        text: "Regional buses outside Munich city are included automatically via the MVV EFA endpoint."
    }
}
