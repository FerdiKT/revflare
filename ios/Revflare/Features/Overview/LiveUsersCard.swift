import Charts
import SwiftUI
import WidgetKit

/// Live users (`GET /live`): installs that sent a RevflareKit event in the last 30 minutes, with a bar per minute,
/// the top apps and countries; apps that send no events are flagged. Refreshes every minute while visible. On an
/// app's page (`scopedToApp`) the same number for that app.
struct LiveUsersCard: View {
    @Environment(AppModel.self) private var model
    var scopedToApp: String?
    @State private var loader = Loader<LiveUsers>()

    private var apps: Set<String> { scopedToApp.map { [$0] } ?? model.overviewApps }

    var body: some View {
        Group {
            if let d = loader.value, d.configured {
                content(d)
            } else if loader.value == nil, loader.error == nil {
                VStack(alignment: .leading, spacing: 10) {
                    header(nil)
                    RoundedRectangle(cornerRadius: 6).fill(.quaternary).frame(height: 70)
                }
                .card()
                .redacted(reason: .placeholder)
            }
        }
        .task(id: TaskKey(apps: apps, ws: model.workspace?.id, version: model.dataVersion)) {
            await load()
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(60))
                if Task.isCancelled { break }
                await load()
            }
        }
    }

    private struct TaskKey: Equatable {
        var apps: Set<String>
        var ws: String?
        var version: Int
    }

    private func load() async {
        guard let client = model.client else { return }
        let apps = apps
        loader.use(cacheKey: ResponseCache.key("live", appsParam(apps) ?? "all"))
        await loader.load { try await client.live(apps: apps) }
        if apps.isEmpty, let d = loader.value {
            LiveWidgetData.store(d, appId: nil)
            WidgetCenter.shared.reloadTimelines(ofKind: WidgetKinds.live)
        }
    }

    private func header(_ d: LiveUsers?) -> some View {
        HStack(spacing: 6) {
            LivePulse(on: (d?.total ?? 0) > 0)
            Text("Live · last 30 min")
            Spacer()
            if let d {
                Text(d.asOfDate, style: .time).font(.caption2).foregroundStyle(.tertiary)
            }
        }
        .font(.subheadline.weight(.semibold))
        .foregroundStyle(.secondary)
        .accessibilityAddTraits(.isHeader)
    }

    @ViewBuilder
    private func content(_ d: LiveUsers) -> some View {
        let silentHere = scopedToApp.flatMap { id in d.silentApps.first { $0.appId == id } }
        VStack(alignment: .leading, spacing: 12) {
            header(d)
            if let silentHere {
                Label {
                    if let last = silentHere.lastEventAt {
                        Text("No events from RevflareKit since \(Date(timeIntervalSince1970: last / 1000), style: .date): this app is not counted.")
                    } else {
                        Text("This app sends no RevflareKit events, so it is not counted.")
                    }
                } icon: {
                    Image(systemName: "antenna.radiowaves.left.and.right.slash").foregroundStyle(.orange)
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
            } else {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(d.total, format: .number)
                        .font(.system(size: 34, weight: .bold, design: .rounded))
                        .contentTransition(.numericText(value: Double(d.total)))
                    Text(d.total == 1 ? "user" : "users").font(.subheadline).foregroundStyle(.secondary)
                    Spacer()
                    Text("\(d.lastMinute) in the latest minute").font(.caption).foregroundStyle(.secondary)
                }
                LiveMinuteChart(minutes: d.minutes).frame(height: 64)
                if scopedToApp == nil, d.apps.count > 1 || !d.countries.isEmpty {
                    HStack(alignment: .top, spacing: 16) {
                        if d.apps.count > 1 {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("Top apps").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
                                ForEach(d.apps.prefix(3)) { app in
                                    NavigationLink(value: Route.app(id: app.appId, name: app.name)) {
                                        HStack(spacing: 6) {
                                            AppIconView(url: app.iconUrl, name: app.name, size: 18)
                                            Text(app.name).font(.caption).lineLimit(1)
                                            Spacer(minLength: 4)
                                            Text(app.users, format: .number).font(.caption.weight(.semibold)).monospacedDigit()
                                        }
                                        .contentShape(Rectangle())
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                        countries(d, limit: 3)
                    }
                } else if !d.countries.isEmpty {
                    countries(d, limit: 4)
                }
                if scopedToApp == nil, !d.silentApps.isEmpty {
                    Text("Not counted (no RevflareKit events): \(d.silentApps.map(\.name).formatted(.list(type: .and)))")
                        .font(.caption2)
                        .foregroundStyle(.orange)
                        .lineLimit(3)
                }
            }
        }
        .card()
    }

    private func countries(_ d: LiveUsers, limit: Int) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text("Top countries").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
            ForEach(d.countries.prefix(limit)) { c in
                HStack(spacing: 6) {
                    Text(Fmt.flag(c.country.isEmpty ? nil : c.country)).font(.caption)
                    Text(c.country.isEmpty ? String(localized: "Unknown") : Fmt.country(c.country)).font(.caption).lineLimit(1)
                    Spacer(minLength: 4)
                    Text(c.users, format: .number).font(.caption.weight(.semibold)).monospacedDigit()
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A green dot that pulses while someone is using the apps.
struct LivePulse: View {
    var on: Bool
    @State private var pulse = false

    var body: some View {
        ZStack {
            if on {
                Circle().fill(.green.opacity(0.4)).frame(width: 8, height: 8).scaleEffect(pulse ? 2.2 : 1).opacity(pulse ? 0 : 1)
            }
            Circle().fill(on ? Color.green : Color.secondary).frame(width: 8, height: 8)
        }
        .onAppear {
            guard on else { return }
            withAnimation(.easeOut(duration: 1.4).repeatForever(autoreverses: false)) { pulse = true }
        }
        .accessibilityHidden(true)
    }
}
