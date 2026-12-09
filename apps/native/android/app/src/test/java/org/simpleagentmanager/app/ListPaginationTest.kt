package org.simpleagentmanager.app

import android.app.Application
import androidx.activity.ComponentActivity
import androidx.compose.foundation.layout.Column
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.mutableStateOf
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createAndroidComposeRule
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode
import org.simpleagentmanager.core.PaginationState

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], application = Application::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class ListPaginationTest {
    @get:Rule val compose = createAndroidComposeRule<ComponentActivity>()

    @Test fun emptyFilteredListCanLoadMoreAndBusyOrExhaustedListsCannot() {
        val page = mutableStateOf(PaginationState(hasMore = true, loadingMore = false))
        val loading = mutableStateOf(false)
        var loads = 0
        compose.setContent {
            MaterialTheme {
                Column {
                    Text("No matching loaded rows")
                    ListPagination(page.value, loading.value) {
                        loads += 1
                        page.value = PaginationState(hasMore = true, loadingMore = true)
                    }
                }
            }
        }
        compose.onNodeWithTag("load-more").assertIsDisplayed().assertIsEnabled().performClick()
        compose.onNodeWithTag("load-more").assertIsNotEnabled()
        compose.runOnIdle { assertEquals(1, loads) }
        // A failed page re-enables the same continuation for retry.
        compose.runOnIdle { page.value = PaginationState(hasMore = true, loadingMore = false) }
        compose.onNodeWithTag("load-more").performClick()
        compose.runOnIdle { assertEquals(2, loads); loading.value = true; page.value = PaginationState(true, false) }
        compose.onNodeWithTag("load-more").assertIsNotEnabled()
        compose.runOnIdle { loading.value = false; page.value = PaginationState(false, false) }
        compose.onNodeWithTag("load-more").assertDoesNotExist()
    }
}
