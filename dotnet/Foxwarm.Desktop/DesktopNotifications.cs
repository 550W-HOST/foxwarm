using System.Diagnostics;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;
using Windows.Data.Xml.Dom;
using Windows.UI.Notifications;

namespace Foxwarm.Desktop;

/// <summary>WebView2 owns the page Notification objects. Desktop presents them under the
/// unpackaged app's own Windows identity and routes actions back to the originating object.</summary>
internal sealed class DesktopNotifications
{
    private const string AppId = "Foxwarm.Desktop";
    private static readonly ToastNotifier? Notifier = Register();
    private readonly Dictionary<CoreWebView2Notification, (Window Owner, ToastNotification Toast)> live = [];

    private static ToastNotifier? Register()
    {
        try
        {
            // Portable copies have no package manifest or installed Start menu shortcut.
            using var app = Registry.CurrentUser.CreateSubKey(@"Software\Classes\AppUserModelId\" + AppId);
            app.SetValue("DisplayName", "Foxwarm");
            app.SetValue("IconUri", Path.Combine(AppContext.BaseDirectory, "Foxwarm.png"));
            return ToastNotificationManager.CreateToastNotifier(AppId);
        }
        catch (Exception error)
        {
            Debug.WriteLine(error);
            return null;
        }
    }

    internal static bool Enabled
    {
        get
        {
            try
            {
                return Notifier?.Setting == NotificationSetting.Enabled;
            }
            catch (Exception error) when (error.HResult == unchecked((int)0x80070490))
            {
                // Windows creates the settings entry on the first Show. Before that,
                // querying a new app ID returns HRESULT_FROM_WIN32(ERROR_NOT_FOUND).
                return true;
            }
            catch (Exception error)
            {
                Debug.WriteLine(error);
                return false;
            }
        }
    }

    internal void Attach(CoreWebView2 core, Window window, Func<Uri> scope)
    {
        core.NotificationReceived += (_, e) =>
        {
            e.Handled = true;
            if (Enabled && DesktopNavigation.IsApp(scope(), core.Source) && DesktopNavigation.SameOrigin(scope(), e.SenderOrigin))
                Show(e.Notification, window);
        };
        // A navigation replaces the page that owns the notification callbacks.
        core.ContentLoading += (_, _) => CloseAll(window);
        window.Closed += (_, _) => CloseAll(window);
        window.Activated += async (_, e) =>
        {
            try
            {
                if (e.WindowActivationState == WindowActivationState.Deactivated || !DesktopNavigation.IsApp(scope(), core.Source))
                    return;
                await SetPermissionAsync(core.Profile, scope());
                await core.ExecuteScriptAsync("window.dispatchEvent(new Event('foxwarm-notification-permission'))");
            }
            catch (Exception error)
            {
                // The window can close during the profile update.
                Debug.WriteLine(error);
            }
        };
    }

    internal static async Task SetPermissionAsync(CoreWebView2Profile profile, Uri scope) =>
        await profile.SetPermissionStateAsync(
            CoreWebView2PermissionKind.Notifications,
            scope.GetLeftPart(UriPartial.Authority),
            Enabled ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny
        );

    private void Show(CoreWebView2Notification notification, Window window)
    {
        try
        {
            var xml = new XmlDocument();
            xml.LoadXml("<toast><visual><binding template='ToastGeneric'><text/><text/></binding></visual></toast>");
            var lines = xml.GetElementsByTagName("text");
            lines[0].InnerText = notification.Title;
            lines[1].InnerText = notification.Body;
            var toast = new ToastNotification(xml) { Tag = Guid.NewGuid().ToString("N")[..16] };
            var dispatcher = window.DispatcherQueue;
            toast.Activated += (_, _) => dispatcher.TryEnqueue(() =>
            {
                if (!live.ContainsKey(notification))
                    return;
                if (window is DesktopWindow instance)
                    instance.Show();
                else
                {
                    if (window.AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } presenter)
                        presenter.Restore();
                    window.Activate();
                    DesktopNative.Foreground(window);
                }
                Finish(notification, clicked: true);
            });
            toast.Dismissed += (_, e) =>
            {
                // A timed-out banner remains actionable in Notification Center.
                if (e.Reason != ToastDismissalReason.TimedOut)
                    dispatcher.TryEnqueue(() => Finish(notification));
            };
            toast.Failed += (_, _) => dispatcher.TryEnqueue(() => Finish(notification));
            notification.CloseRequested += (_, _) => Finish(notification, fromPage: true);
            live.Add(notification, (window, toast));
            Notifier!.Show(toast);
            notification.ReportShown();
        }
        catch (Exception error)
        {
            Debug.WriteLine(error);
            Finish(notification, fromPage: true);
        }
    }

    private void Finish(CoreWebView2Notification notification, bool clicked = false, bool fromPage = false)
    {
        if (!live.Remove(notification, out var item))
            return;
        try
        {
            if (clicked)
                notification.ReportClicked();
            else if (!fromPage)
                notification.ReportClosed();
            Notifier!.Hide(item.Toast);
            ToastNotificationManager.History.Remove(item.Toast.Tag, "", AppId);
        }
        catch (Exception error)
        {
            Debug.WriteLine(error);
        }
    }

    internal void CloseAll(Window? window = null)
    {
        foreach (var (notification, item) in live.ToArray())
            if (window is null || item.Owner == window)
                Finish(notification, fromPage: true);
    }
}
