package io.foxwarm.android

import android.view.View
import android.view.accessibility.AccessibilityNodeInfo
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@Suppress("DEPRECATION")
@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
class KeyguardPinPadTest {
    private fun node(packageName: String = "com.android.systemui", clickable: Boolean = true) =
        AccessibilityNodeInfo.obtain(View(RuntimeEnvironment.getApplication())).apply {
            this.packageName = packageName
            isEnabled = true; isVisibleToUser = true; isClickable = clickable
        }

    @Test fun simPinAndPukChallengesDoNotReceiveTheDevicePin() {
        for (entryId in listOf("simPinEntry", "simPukEntry")) {
            val root = node(clickable = false)
            shadowOf(root).addChild(node().apply { viewIdResourceName = "com.android.systemui:id/$entryId" })
            for (digit in '0'..'9') shadowOf(root).addChild(node().apply { viewIdResourceName = "com.android.systemui:id/key$digit" })
            assertFalse(KeyguardPinPad.ready(listOf(root)))
            assertFalse(KeyguardPinPad.clickDigit(listOf(root), '4'))
        }
    }
}
