package io.foxwarm.android

import android.app.KeyguardManager
import android.view.WindowManager
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.Shadows.shadowOf
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [30])
class ScreenControlTest {
    @Test fun credentialFlowBlocksRemoteToolsAndProtectsTheWindow() {
        val context = RuntimeEnvironment.getApplication()
        val keyguard = shadowOf(context.getSystemService(KeyguardManager::class.java))
        keyguard.setIsDeviceSecure(true)
        val settings = Robolectric.buildActivity(PinSettingsActivity::class.java).setup()
        val service = Robolectric.buildService(DeviceAccessibilityService::class.java).create()
        try {
            assertTrue(PinSettingsActivity.active)
            assertTrue(settings.get().window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0)
            assertThrows(IllegalStateException::class.java) { service.get().execute("android_unlock", JSONObject()) }
            assertThrows(IllegalStateException::class.java) { service.get().execute("android_get_ui_tree", JSONObject()) }
            assertFalse(PinStore(context).enabled)
        } finally { settings.pause().stop().destroy(); service.destroy() }
        assertFalse(PinSettingsActivity.active)
    }
}
