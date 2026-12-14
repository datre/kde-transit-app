import QtQuick
import QtQuick.Controls as QQC2
import org.kde.kirigami as Kirigami

Kirigami.FormLayout {
    property alias cfg_geopsApiKey: keyField.text

    QQC2.TextField {
        id: keyField
        Kirigami.FormData.label: "geOps API key:"
        echoMode: TextInput.Password
        placeholderText: "Optional"
    }

    QQC2.Label {
        width: keyField.width
        wrapMode: Text.WordWrap
        opacity: 0.8
        text: "Only needed for live S-Bahn train positions on the map. Request a free, non-commercial key from support@geops.io."
    }
}
