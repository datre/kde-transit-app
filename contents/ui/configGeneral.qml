import QtQuick
import QtQuick.Controls as QQC2
import org.kde.kirigami as Kirigami

Kirigami.FormLayout {
    property alias cfg_mapEnabled: mapCheckbox.checked

    QQC2.CheckBox {
        id: mapCheckbox
        Kirigami.FormData.label: "Show live map:"
        text: "Map with nearby stops and live vehicle positions (all transport modes)"
    }

    QQC2.Label {
        width: mapCheckbox.width
        wrapMode: Text.WordWrap
        opacity: 0.8
        text: "Live vehicle positions are provided by Transitous (transitous.org) — free, no API key needed. Covers S-Bahn, U-Bahn, tram and bus. Positions are estimated from realtime schedule data."
    }

    QQC2.Label {
        width: mapCheckbox.width
        wrapMode: Text.WordWrap
        opacity: 0.8
        text: "Regional buses outside Munich city are included automatically via the MVV EFA endpoint."
    }
}
