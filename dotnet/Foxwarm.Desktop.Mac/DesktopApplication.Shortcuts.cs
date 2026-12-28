using System.Globalization;
using AppKit;
using Foxwarm.DesktopControl;
using Foxwarm.MacShell;
using CoreGraphics;
using Foundation;
using ObjCRuntime;
using WebKit;

namespace Foxwarm.Desktop;

/// <summary>
/// The menu bar with the standard macOS items, and the app's shortcuts ([D-desktop-shortcuts]).
/// A focused web view gets key equivalents first: WebKit sends them to the page and passes on to
/// the menu bar only a key the page leaves alone, so a menu item never takes a key that the WebUI
/// or Code handles. The mouse's back and forward buttons, which WebKit doesn't give pages, are
/// delivered to the page under the pointer.
/// </summary>
internal sealed partial class DesktopApplication
{
    private const NSEventModifierMask Command = NSEventModifierMask.CommandKeyMask;

    // The page under the pointer gets the press as DOM events with the button's number, inside a
    // same-origin frame (Code) where the point lies in one; when nothing cancels them, the window
    // goes back or forward in its history, as a browser does.
    private const string SideButtonScript = """
        ((x, y, button) => {
          let doc = document, view = window, target = doc.elementFromPoint(x, y);
          while (target && target.localName === 'iframe') {
            let inner = null;
            try { inner = target.contentDocument; } catch {}
            if (!inner || !inner.defaultView) break;
            const box = target.getBoundingClientRect();
            x -= box.left + target.clientLeft;
            y -= box.top + target.clientTop;
            doc = inner;
            view = inner.defaultView;
            target = doc.elementFromPoint(x, y);
          }
          target = target || doc.documentElement;
          const init = { bubbles: true, cancelable: true, composed: true, view, button, buttons: 0, clientX: x, clientY: y };
          const down = target.dispatchEvent(new view.MouseEvent('mousedown', init));
          const up = target.dispatchEvent(new view.MouseEvent('mouseup', init));
          if (down && up) {
            if (button === 3) history.back();
            else history.forward();
          }
        })
        """;

    private NSObject? sideButtons;
    private SharingUpdater? sharingUpdater;

    private sealed class SharingUpdater(DesktopSharing sharing) : NSMenuDelegate
    {
        public override void MenuWillHighlightItem(NSMenu menu, NSMenuItem item) { }

        [Export("menuNeedsUpdate:")]
        public void MenuNeedsUpdate(NSMenu menu) => MacSharing.Fill(menu, sharing.Menu().Children,
            item => NSApplication.SharedApplication.BeginInvokeOnMainThread(() => _ = sharing.Run(item, MacSharing.Choose, Confirm)));

        private static Task<bool> Confirm(SharingPrompt prompt)
        {
            using var alert = new NSAlert { MessageText = prompt.Title, InformativeText = prompt.Body };
            alert.AddButton(prompt.Accept).KeyEquivalent = "";
            alert.AddButton(prompt.Cancel).KeyEquivalent = "\r";
            return Task.FromResult(alert.RunModal() == 1000);
        }
    }

    private void BuildMenuBar()
    {
        // The windows aren't native window tabs; otherwise AppKit adds tab items to View and Window.
        NSWindow.AllowsAutomaticWindowTabbing = false;
        var menu = new NSMenu();

        var app = new NSMenu();
        app.AddItem(Item("About Foxwarm", "orderFrontStandardAboutPanel:"));
        app.AddItem(NSMenuItem.SeparatorItem);
        app.AddItem(new NSMenuItem("Open Foxwarm", (_, _) => main?.Show()));
        var sharing = new DesktopSharing(desktop, "Local");
        sharingUpdater = new SharingUpdater(sharing);
        app.AddItem(new NSMenuItem(sharing.Menu().Label) { Submenu = new NSMenu { Delegate = sharingUpdater } });
        app.AddItem(NSMenuItem.SeparatorItem);
        app.AddItem(Item("Hide Foxwarm", "hide:", "h"));
        app.AddItem(Item("Hide Others", "hideOtherApplications:", "h", Command | NSEventModifierMask.AlternateKeyMask));
        app.AddItem(Item("Show All", "unhideAllApplications:"));
        app.AddItem(NSMenuItem.SeparatorItem);
        app.AddItem(Item("Quit Foxwarm", "terminate:", "q"));
        menu.AddItem(new NSMenuItem { Submenu = app });

        var file = new NSMenu("File");
        // Code keeps Command-N for a new text file: the menu bar gets only keys the page leaves alone.
        file.AddItem(new NSMenuItem("New Window", "n", (_, _) => NewWindow()));
        file.AddItem(NSMenuItem.SeparatorItem);
        file.AddItem(new NSMenuItem("Close Tab", "w", (_, _) => CloseTab()));
        file.AddItem(Item("Close Window", "performClose:", "w", Command | NSEventModifierMask.ShiftKeyMask));
        menu.AddItem(new NSMenuItem("File") { Submenu = file });

        var edit = new NSMenu("Edit");
        edit.AddItem(Item("Undo", "undo:", "z"));
        edit.AddItem(Item("Redo", "redo:", "z", Command | NSEventModifierMask.ShiftKeyMask));
        edit.AddItem(NSMenuItem.SeparatorItem);
        edit.AddItem(Item("Cut", "cut:", "x"));
        edit.AddItem(Item("Copy", "copy:", "c"));
        edit.AddItem(Item("Paste", "paste:", "v"));
        edit.AddItem(Item("Select All", "selectAll:", "a"));
        menu.AddItem(new NSMenuItem("Edit") { Submenu = edit });

        var view = new NSMenu("View");
        // AppKit names it Exit Full Screen while the window is in full screen.
        view.AddItem(Item("Enter Full Screen", "toggleFullScreen:", "f", Command | NSEventModifierMask.ControlKeyMask));
        menu.AddItem(new NSMenuItem("View") { Submenu = view });

        // The fallback entry, also for a page without the brand row (an older WebUI, an error page).
        var instancesMenu = new NSMenu("Instances") { Delegate = new InstancesMenuUpdater(this) };
        menu.AddItem(new NSMenuItem("Instances") { Submenu = instancesMenu });

        // AppKit lists the windows below these items and adds its own window arrangement items.
        var window = new NSMenu("Window");
        window.AddItem(Item("Minimize", "performMiniaturize:", "m"));
        window.AddItem(Item("Zoom", "performZoom:"));
        window.AddItem(NSMenuItem.SeparatorItem);
        window.AddItem(Item("Bring All to Front", "arrangeInFront:"));
        menu.AddItem(new NSMenuItem("Window") { Submenu = window });

        NSApplication.SharedApplication.MainMenu = menu;
        NSApplication.SharedApplication.WindowsMenu = window;
    }

    // A standard item: its action goes to the first responder that implements it.
    private static NSMenuItem Item(string title, string action, string key = "", NSEventModifierMask modifiers = Command) =>
        new(title, new Selector(action), key) { KeyEquivalentModifierMask = modifiers };

    /// <summary>
    /// File › Close Tab, also Command-W that the page left alone: an instance window's page
    /// closes its active tab, and an app window, which has no tabs, closes.
    /// </summary>
    private void CloseTab()
    {
        var key = NSApplication.SharedApplication.KeyWindow;
        if (key is null || Exiting)
            return;
        foreach (var window in windows)
        {
            if (window.Window == key)
            {
                window.CloseTab();
                return;
            }
            if (window.Owns(key))
            {
                key.PerformClose(null);
                return;
            }
        }
    }

    private void WatchSideButtons() =>
        sideButtons = NSEvent.AddLocalMonitorForEventsMatchingMask(
            NSEventMask.OtherMouseDown | NSEventMask.OtherMouseUp,
            SideButton
        );

    // Buttons 3 and 4 (back and forward) over a web view never reach it: WebKit would hand them to
    // the page as another button.
    private NSEvent SideButton(NSEvent theEvent)
    {
        if (theEvent.ButtonNumber is not (3 or 4) || Exiting)
            return theEvent;
        var webView = windows
            .Select(window => window.WebViewIn(theEvent.Window))
            .FirstOrDefault(found => found is not null);
        if (webView is null || webView.Hidden)
            return theEvent;
        var point = webView.ConvertPointFromView(theEvent.LocationInWindow, null);
        if (!webView.Bounds.Contains(point))
            return theEvent;
        if (theEvent.Type == NSEventType.OtherMouseDown)
        {
            var top = webView.IsFlipped ? point.Y : webView.Bounds.Height - point.Y;
            webView.EvaluateJavaScript(
                SideButtonScript
                    + "("
                    + Math.Round(point.X, 1).ToString(CultureInfo.InvariantCulture)
                    + ", "
                    + Math.Round(top, 1).ToString(CultureInfo.InvariantCulture)
                    + ", "
                    + theEvent.ButtonNumber.ToString(CultureInfo.InvariantCulture)
                    + ");",
                (_, _) => { }
            );
        }
        // AppKit drops an event the monitor returns nil for; the binding's type doesn't say so.
        return null!;
    }
}
