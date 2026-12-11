import SwiftUI

struct SignedInView: View {
    @State private var selectedTab = 0
    @State private var push = PushRouter.shared
    @Environment(AppModel.self) private var app

    var body: some View {
        TabView(selection: $selectedTab) {
            ProjectsView(app: app.core, onPush: { selectedTab = 0 }).tabItem { Label("Projects", systemImage: "folder") }.tag(0)
            if app.state.assistantEnabled {
                AssistantView(app: app.core).tabItem { Label("SAM", systemImage: "sparkles") }.tag(2)
            }
            NotificationsView(app: app.core).tabItem { Label("Notifications", systemImage: "bell") }.tag(1)
        }
        .task {
            if app.state.status == .signedIn { await app.core.refreshViewer() }
        }
        .onChange(of: app.state.assistantEnabled) { _, enabled in
            if !enabled && selectedTab == 2 { selectedTab = 0 }
        }
        .onChange(of: push.pending, initial: true) { _, ref in
            if ref != nil { selectedTab = 0 }
        }
        // Settings must not wait for the notification permission prompt.
        .task {
            while !Task.isCancelled {
                await app.core.refreshAssistantSettings()
                try? await Task.sleep(for: .seconds(30))
            }
        }
    }
}

