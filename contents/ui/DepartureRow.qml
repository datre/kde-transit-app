import QtQuick
import QtQuick.Layouts
import "../code/transit.js" as Transit

RowLayout {
    id: row

    required property var departure
    required property real nowMs

    readonly property var style: Transit.vehicleStyle(departure.type)
    readonly property var status: Transit.delayStatus(departure)
    readonly property var tones: ({
        late: { background: "#33ffb74d", text: "#ffd27a" },
        early: { background: "#3390e0ff", text: "#a9ecff" },
        good: { background: "#3340d080", text: "#b8f0c9" },
        neutral: { background: "#20ffffff", text: "#cbe7f3" },
        bad: { background: "#40ff6b6b", text: "#ffb4a8" }
    })
    readonly property var tone: tones[status.tone] || tones.neutral
    readonly property string subline: {
        if (departure.info)
            return departure.info
        if (departure.platform)
            return "Platform " + departure.platform + (departure.platformChanged ? " (changed)" : "")
        return departure.replacement ? "Replacement service" : ""
    }

    spacing: 12

    Rectangle {
        Layout.preferredWidth: 54
        Layout.preferredHeight: 26
        radius: 8
        color: row.style.color

        Text {
            anchors.centerIn: parent
            width: parent.width - 8
            text: row.departure.line
            color: "white"
            font.pixelSize: 12
            font.weight: Font.Bold
            horizontalAlignment: Text.AlignHCenter
            elide: Text.ElideRight
        }
    }

    ColumnLayout {
        Layout.fillWidth: true
        spacing: 1

        Text {
            text: row.departure.destination
            color: "white"
            font.pixelSize: 15
            font.weight: Font.DemiBold
            elide: Text.ElideRight
            Layout.fillWidth: true
        }
        Text {
            visible: text.length > 0
            text: row.subline
            color: row.departure.info ? "#ffe2bf" : "#cbe7f3"
            font.pixelSize: 11
            elide: Text.ElideRight
            Layout.fillWidth: true
        }
    }

    ColumnLayout {
        spacing: 3

        Text {
            Layout.alignment: Qt.AlignRight
            text: Transit.relativeTime(row.departure, row.nowMs)
            color: "white"
            font.pixelSize: 16
            font.weight: Font.Medium
        }
        RowLayout {
            Layout.alignment: Qt.AlignRight
            spacing: 6

            Text {
                text: Transit.clockTime(row.departure.expectedMs)
                color: "#cbe7f3"
                font.pixelSize: 11
            }
            Rectangle {
                implicitWidth: statusText.implicitWidth + 10
                implicitHeight: statusText.implicitHeight + 3
                radius: 6
                color: row.tone.background

                Text {
                    id: statusText
                    anchors.centerIn: parent
                    text: row.status.text
                    color: row.tone.text
                    font.pixelSize: 10
                    font.weight: Font.DemiBold
                }
            }
        }
    }
}
