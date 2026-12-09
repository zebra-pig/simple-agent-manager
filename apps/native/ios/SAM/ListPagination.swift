import SwiftUI

/// Shared list footer: explicit paging also works when search hides every row.
struct ListPagination: View {
    let pagination: PaginationState
    let loading: Bool
    let load: () async -> Void

    var body: some View {
        if pagination.hasMore {
            Button {
                Task { await load() }
            } label: {
                LoadingLabel(title: "Load more", loading: pagination.loadingMore)
            }
            .disabled(loading || pagination.loadingMore)
            .accessibilityIdentifier("load-more")
        }
    }
}
