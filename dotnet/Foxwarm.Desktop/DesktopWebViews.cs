using System.Diagnostics;
using Microsoft.UI.Xaml;
using Microsoft.Web.WebView2.Core;

namespace Foxwarm.Desktop;

/// <summary>
/// The web views of one instance window and the app windows its pages open. Every Desktop
/// window shares one WebView2 environment and profile, so cookies and storage carry over (each
/// origin keeps its own), and one policy (<see cref="DesktopNavigation"/>) applied to the
/// instance window's scope: the scope stays in the app, a new-window request in it opens an app
/// window that keeps <c>window.opener</c>, and other web pages go to the default browser.
/// </summary>
internal sealed class DesktopWebViews(CoreWebView2Environment environment, Uri scope, DesktopDownloads downloads)
{
    private readonly List<DesktopPopupWindow> popups = [];
    private readonly DesktopNotifications notifications = new();
    private bool closing;

    internal CoreWebView2Environment Environment => environment;

    /// <summary>The instance window's instance: its origin and base path. Switching closes its app windows first.</summary>
    internal Uri Scope { get; private set; } = scope;

    // The permissions a download from a page of the scope needs (D-desktop-downloads): a page's
    // second and later downloads (WebView2 blocks them before any download event), and writing
    // into a folder or file the user picked in the system dialog, which Code's Download… uses.
    private static readonly CoreWebView2PermissionKind[] DownloadPermissions =
    [
        CoreWebView2PermissionKind.MultipleAutomaticDownloads,
        CoreWebView2PermissionKind.FileReadWrite,
    ];
    private CoreWebView2Profile? profile;

    /// <summary>Opens the host's instance menu for a framed window's brand row.</summary>
    internal Action<Window, FrameRect>? InstanceMenu { get; init; }

    /// <summary>An app window was activated: its instance window counts as the one in use.</summary>
    internal Action? Activated { get; init; }

    internal bool IsAppUri(string? text) => DesktopNavigation.IsApp(Scope, text);

    /// <summary>
    /// Applies the policy to a web view before its first navigation. <paramref name="owner"/>
    /// is the window new windows cascade from; <paramref name="leftApp"/> runs when a
    /// top-level navigation was refused or sent to the default browser.
    /// </summary>
    internal void Configure(CoreWebView2 core, Window owner, Action? leftApp = null)
    {
        core.Settings.AreHostObjectsAllowed = false;
        profile ??= core.Profile;
        notifications.Attach(core, owner, () => Scope);
        core.NavigationStarting += (_, e) =>
        {
            var target = DesktopNavigation.Classify(Scope, e.Uri);
            if (target is DesktopTarget.App or DesktopTarget.Blank)
                return;
            e.Cancel = true;
            if (target == DesktopTarget.Browser)
                OpenExternal(e.Uri);
            leftApp?.Invoke();
        };
        core.NewWindowRequested += (_, e) => OpenWindow(e, owner);
        downloads.Attach(core, owner, () => Scope);
        core.ScreenCaptureStarting += (_, e) => e.Cancel = true;
        core.PermissionRequested += (_, e) =>
        {
            var allow = DownloadPermissions.Contains(e.PermissionKind) && IsAppUri(e.Uri);
            if (e.PermissionKind is CoreWebView2PermissionKind.Microphone or CoreWebView2PermissionKind.Notifications)
            {
                e.SavesInProfile = false;
                allow = !closing && IsAppUri(core.Source) && DesktopNavigation.SameOrigin(Scope, e.Uri)
                    && (e.PermissionKind == CoreWebView2PermissionKind.Microphone || DesktopNotifications.Enabled);
            }
            e.State = allow ? CoreWebView2PermissionState.Allow : CoreWebView2PermissionState.Deny;
        };
        core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
        core.WebResourceRequested += (_, e) =>
        {
            if (
                Uri.TryCreate(e.Request.Uri, UriKind.Absolute, out var uri)
                && uri.Scheme is "http" or "https"
                && !IsAppUri(e.Request.Uri)
            )
                e.Response = environment.CreateWebResourceResponse(null, 403, "Forbidden", "");
        };
    }

    /// <summary>Closes the app windows and refuses new ones (the instance window closes, Exit, shutdown).</summary>
    internal void CloseAll()
    {
        closing = true;
        notifications.CloseAll();
        CloseWindows();
    }

    /// <summary>Closes the app windows, e.g. before switching instances.</summary>
    internal void CloseWindows()
    {
        foreach (var popup in popups.ToArray())
            popup.Close();
        popups.Clear();
    }

    private async void OpenWindow(CoreWebView2NewWindowRequestedEventArgs e, Window owner)
    {
        var target = DesktopNavigation.Classify(Scope, e.Uri);
        if (closing || target is DesktopTarget.Browser or DesktopTarget.Ignore)
        {
            // Handled without a new window: window.open returns a window that never loads.
            e.Handled = true;
            if (!closing && target == DesktopTarget.Browser)
                OpenExternal(e.Uri);
            return;
        }
        var deferral = e.GetDeferral();
        DesktopPopupWindow? popup = null;
        try
        {
            var features = e.WindowFeatures;
            popup = new DesktopPopupWindow(
                this,
                owner,
                DesktopNavigation.FrameFor(Scope, e.Uri),
                target == DesktopTarget.Blank,
                features.HasSize ? features.Width : null,
                features.HasSize ? features.Height : null
            );
            var opened = popup;
            popups.Add(opened);
            opened.Closed += (_, _) => popups.Remove(opened);
            // Scripts, filters and handlers are in place before the opener's document is attached.
            e.NewWindow = await opened.InitializeAsync();
            e.Handled = true;
        }
        catch (Exception error)
        {
            Debug.WriteLine(error);
            e.Handled = true;
            popup?.Close();
        }
        finally
        {
            deferral.Complete();
        }
    }

    /// <summary>
    /// Applies the new scope's permissions before navigation. WebView2 persists permission
    /// decisions per origin and may skip PermissionRequested for an earlier host's denial.
    /// </summary>
    internal async Task SetScopeAsync(Uri target)
    {
        Scope = target;
        if (profile is null)
            return;
        try
        {
            var origin = target.GetLeftPart(UriPartial.Authority);
            foreach (var kind in DownloadPermissions)
                await profile.SetPermissionStateAsync(kind, origin, CoreWebView2PermissionState.Allow);
            // Each capture request still has to pass the current window's scope check.
            await profile.SetPermissionStateAsync(CoreWebView2PermissionKind.Microphone, origin, CoreWebView2PermissionState.Default);
            await DesktopNotifications.SetPermissionAsync(profile, target);
        }
        catch (Exception error)
        {
            Debug.WriteLine(error);
        }
    }

    internal static void OpenExternal(string text)
    {
        if (
            !Uri.TryCreate(text, UriKind.Absolute, out var uri)
            || uri.Scheme is not ("http" or "https")
        )
            return;
        try
        {
            Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
        }
        catch (Exception error)
            when (error is System.ComponentModel.Win32Exception or InvalidOperationException)
        {
            DesktopNative.ShowMessage("The link could not be opened in your browser.");
        }
    }
}
