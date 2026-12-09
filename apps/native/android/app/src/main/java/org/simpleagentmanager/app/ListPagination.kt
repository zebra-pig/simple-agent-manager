package org.simpleagentmanager.app

import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import org.simpleagentmanager.core.PaginationState

/** Shared footer remains available even when the loaded rows do not match a query. */
@Composable
internal fun ListPagination(pagination: PaginationState, loading: Boolean, load: () -> Unit) {
    if (pagination.hasMore) {
        TextButton(onClick = load, enabled = !loading && !pagination.loadingMore, modifier = Modifier.testTag("load-more")) {
            LoadingLabel(stringResource(R.string.load_more), pagination.loadingMore)
        }
    }
}
