import Charts
import SwiftUI

/// One bar per minute, oldest first (Overview card and the Live users widget).
struct LiveMinuteChart: View {
    var minutes: [LiveUsers.Minute]

    var body: some View {
        Chart(minutes, id: \.at) { m in
            BarMark(x: .value("Minute", Date(timeIntervalSince1970: m.at / 1000), unit: .minute), y: .value("Users", max(m.users, 0)))
                .foregroundStyle(m.users > 0 ? Color.accentColor : Color.secondary.opacity(0.25))
                .cornerRadius(1.5)
        }
        .chartXAxis(.hidden)
        .chartYAxis(.hidden)
        .accessibilityLabel(Text("Users per minute"))
    }
}
