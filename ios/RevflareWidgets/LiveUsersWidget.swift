import AppIntents
import SwiftUI
import WidgetKit

// MARK: - Live users (last 30 minutes)

struct LiveEntry: TimelineEntry {
    var date: Date
    var live: LiveUsers?
    var appName: String?
    var appId: String?
    var signedIn: Bool = true

    static let preview = LiveEntry(date: .now, live: .preview)
}

/// Live users change by the minute but WidgetKit allows a refresh about every 15 minutes: the widget shows the time of
/// its count, and the app refreshes it while the Overview is open.
struct LiveUsersProvider: AppIntentTimelineProvider {
    func placeholder(in context: Context) -> LiveEntry { .preview }

    func snapshot(for configuration: SelectAppIntent, in context: Context) async -> LiveEntry {
        if context.isPreview, Keychain.load() == nil { return .preview }
        return await entry(for: configuration)
    }

    func timeline(for configuration: SelectAppIntent, in context: Context) async -> Timeline<LiveEntry> {
        Timeline(entries: [await entry(for: configuration)], policy: .after(WidgetData.nextRefresh(after: 15 * 60)))
    }

    private func entry(for configuration: SelectAppIntent) async -> LiveEntry {
        SharedSettings.reload()
        let id = configuration.app?.id
        return LiveEntry(date: .now, live: await LiveWidgetData.load(appId: id), appName: configuration.app?.name, appId: id, signedIn: Keychain.load() != nil)
    }
}

struct LiveUsersWidget: Widget {
    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: WidgetKinds.live, intent: SelectAppIntent.self, provider: LiveUsersProvider()) { entry in
            LiveUsersWidgetView(entry: entry)
                .containerBackground(.fill.tertiary, for: .widget)
                .widgetURL(URL(string: entry.appId.map { "revflare://app/\($0)" } ?? "revflare://overview"))
        }
        .configurationDisplayName("Live users")
        .description("People using your apps in the last 30 minutes.")
        .supportedFamilies([.systemSmall, .systemMedium, .accessoryCircular, .accessoryRectangular, .accessoryInline])
    }
}

struct LiveUsersWidgetView: View {
    @Environment(\.widgetFamily) private var family
    var entry: LiveEntry

    var body: some View {
        if let d = entry.live, d.configured {
            switch family {
            case .accessoryInline:
                Text("\(d.total) users · last 30 min")
            case .accessoryCircular:
                VStack(spacing: 0) {
                    Image(systemName: "person.2.fill").font(.system(size: 10, weight: .bold))
                    Text(d.total, format: .number.notation(.compactName))
                        .font(.system(.body, design: .rounded).weight(.bold))
                        .minimumScaleFactor(0.4)
                        .lineLimit(1)
                    Text("30 min").font(.system(size: 9)).foregroundStyle(.secondary)
                }
                .widgetAccentable()
                .containerBackground(for: .widget) { AccessoryWidgetBackground() }
            case .accessoryRectangular:
                VStack(alignment: .leading, spacing: 1) {
                    Label(entry.appName ?? String(localized: "Live users"), systemImage: "dot.radiowaves.left.and.right")
                        .font(.caption2.weight(.semibold))
                        .lineLimit(1)
                        .widgetAccentable()
                    Text(d.total, format: .number).font(.system(.title3, design: .rounded).weight(.bold))
                    LiveMinuteChart(minutes: d.minutes).frame(height: 14)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            case .systemMedium:
                HStack(spacing: 14) {
                    main(d)
                    Divider()
                    VStack(alignment: .leading, spacing: 5) {
                        if entry.appId == nil, d.apps.count > 1 {
                            Text("Top apps").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                            ForEach(d.apps.prefix(3)) { app in
                                HStack(spacing: 6) {
                                    WidgetAppIcon(url: app.iconUrl, name: app.name, size: 16)
                                    Text(app.name).font(.caption2).lineLimit(1)
                                    Spacer(minLength: 2)
                                    Text(app.users, format: .number).font(.caption2.weight(.semibold)).monospacedDigit()
                                }
                            }
                        }
                        Text("Top countries").font(.caption2.weight(.semibold)).foregroundStyle(.secondary)
                        ForEach(d.countries.prefix(entry.appId == nil && d.apps.count > 1 ? 2 : 5)) { c in
                            HStack(spacing: 6) {
                                Text(Fmt.flag(c.country.isEmpty ? nil : c.country)).font(.caption2)
                                Text(c.country.isEmpty ? String(localized: "Unknown") : Fmt.country(c.country)).font(.caption2).lineLimit(1)
                                Spacer(minLength: 2)
                                Text(c.users, format: .number).font(.caption2.weight(.semibold)).monospacedDigit()
                            }
                        }
                        if d.countries.isEmpty { Text("No one right now").font(.caption2).foregroundStyle(.secondary) }
                        Spacer(minLength: 0)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
            default:
                main(d)
            }
        } else if entry.live != nil {
            VStack(spacing: 6) {
                Image(systemName: "dot.radiowaves.left.and.right").font(.title2).foregroundStyle(.secondary)
                Text("Live users need event queries on your Revflare server").font(.caption).multilineTextAlignment(.center).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            SignedOutView(signedIn: entry.signedIn)
        }
    }

    private func main(_ d: LiveUsers) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Circle().fill(d.total > 0 ? Color.green : Color.secondary).frame(width: 7, height: 7)
                Text("Live").font(.caption.weight(.semibold))
                if let name = entry.appName {
                    Text("· \(name)").font(.caption).foregroundStyle(.secondary).lineLimit(1)
                }
                Spacer(minLength: 0)
            }
            Spacer(minLength: 0)
            Text(d.total, format: .number)
                .font(.system(size: 30, weight: .bold, design: .rounded))
                .minimumScaleFactor(0.45)
                .lineLimit(1)
                .contentTransition(.numericText(value: Double(d.total)))
            Text("users · last 30 min").font(.caption2).foregroundStyle(.secondary)
            LiveMinuteChart(minutes: d.minutes).frame(maxHeight: 28)
            Text(d.asOfDate, style: .time).font(.system(size: 9)).foregroundStyle(.tertiary)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}
