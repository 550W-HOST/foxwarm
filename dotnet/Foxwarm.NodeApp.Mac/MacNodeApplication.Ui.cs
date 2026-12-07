using AppKit;
using CoreGraphics;
using Foundation;
using Foxwarm.CliNode;

namespace Foxwarm.NodeApp;

// The status item, its menu, the native dialogs and the menu-bar notice.
internal sealed partial class MacNodeApplication
{
    private static readonly TimeSpan NoticeDuration = TimeSpan.FromSeconds(8);
    private NSStatusItem? statusItem;
    private NSMenu? menu;
    private MenuUpdater? menuUpdater;
    private NSPopover? notice;
    private int noticeGeneration;
    // One dialog at a time: a later one waits until the earlier one is answered.
    private Task dialogs = Task.CompletedTask;

    private void CreateStatusItem()
    {
        statusItem = NSStatusBar.SystemStatusBar.CreateStatusItem(NSStatusItemLength.Square);
        menuUpdater = new MenuUpdater(this);
        // Rebuilt each time it opens (menuNeedsUpdate:), so nothing is polled.
        menu = new NSMenu { AutoEnablesItems = false, Delegate = menuUpdater };
        statusItem.Menu = menu;
        Refresh();
    }

    private void RemoveStatusItem()
    {
        notice?.Close();
        if (statusItem is not null)
            NSStatusBar.SystemStatusBar.RemoveStatusItem(statusItem);
        statusItem = null;
    }

    // State, activity or update changed: the icon, its tooltip and accessibility label.
    private void Refresh()
    {
        if (statusItem?.Button is not { } button)
            return;
        var state = controller.State;
        button.Image = MacStatusIcon.For(state.Icon, controller.Active);
        button.AppearsDisabled = state.Icon == NodeAppIcon.Dimmed;
        var tooltip = controller.Tooltip;
        button.ToolTip = tooltip;
        ((NSView)button).AccessibilityLabel = tooltip;
    }

    private void FillMenu(NSMenu target)
    {
        target.RemoveAllItems();
        foreach (var item in controller.Menu())
            target.AddItem(MenuItem(item));
    }

    private NSMenuItem MenuItem(NodeAppMenuItem item)
    {
        switch (item.Kind)
        {
            case NodeAppMenuItemKind.Separator:
                return NSMenuItem.SeparatorItem;
            case NodeAppMenuItemKind.Text:
                return new NSMenuItem(item.Text)
                {
                    Enabled = false,
                    IndentationLevel = item.Indented ? 1 : 0,
                };
            case NodeAppMenuItemKind.Submenu:
                var submenu = new NSMenu { AutoEnablesItems = false };
                foreach (var child in item.Children)
                    submenu.AddItem(MenuItem(child));
                return new NSMenuItem(item.Text)
                {
                    Submenu = submenu,
                    IndentationLevel = item.Indented ? 1 : 0,
                };
            default:
                var command = item.Command;
                var exec = item.Exec;
                // Runs after the menu's tracking loop has ended.
                return new NSMenuItem(
                    item.Text,
                    (_, _) => NSApplication.SharedApplication.BeginInvokeOnMainThread(() => _ = RunAsync(command, exec))
                )
                {
                    State = item.Checked ? NSCellStateValue.On : NSCellStateValue.Off,
                    IndentationLevel = item.Indented ? 1 : 0,
                };
        }
    }

    // NSAlert, one at a time, with the app brought forward first (an accessory app isn't
    // active). The default button answers Return; Cancel answers Escape. Buttons keep the
    // dialog's order, the first rightmost, so Connect stays where users expect it even when
    // Cancel is the default.
    private async Task<NodeAppDialogResult> ShowDialog(NodeAppDialog dialog)
    {
        var previous = dialogs;
        var done = new TaskCompletionSource();
        dialogs = done.Task;
        try
        {
            await previous;
            // A dialog queued behind the one that quit the app (a translocated copy's message
            // before the link that launched it) isn't shown.
            if (terminating)
                return NodeAppDialogResult.Cancel;
            return RunAlert(dialog);
        }
        finally
        {
            done.SetResult();
        }
    }

    private static NodeAppDialogResult RunAlert(NodeAppDialog dialog)
    {
        using var alert = new NSAlert
        {
            MessageText = dialog.Heading,
            InformativeText = string.Join("\n\n", dialog.Body),
            AlertStyle = dialog.Icon switch
            {
                NodeAppDialogIcon.Error => NSAlertStyle.Critical,
                NodeAppDialogIcon.Warning => NSAlertStyle.Warning,
                _ => NSAlertStyle.Informational,
            },
        };
        foreach (var definition in dialog.Buttons)
        {
            var button = alert.AddButton(definition.Text);
            button.KeyEquivalent =
                definition.Result == dialog.DefaultButton ? "\r"
                : definition.Result == NodeAppDialogResult.Cancel ? "\u001b"
                : "";
        }
        Activate();
        alert.Window.Level = NSWindowLevel.ModalPanel;
        var index = (int)((long)alert.RunModal() - (long)NSAlertButtonReturn.First);
        return index >= 0 && index < dialog.Buttons.Count ? dialog.Buttons[index].Result : NodeAppDialogResult.Cancel;
    }

#pragma warning disable CA1422 // activate() alone doesn't bring an accessory app forward from a menu.
    private static void Activate() => NSApplication.SharedApplication.ActivateIgnoringOtherApps(true);
#pragma warning restore CA1422

    // A short popover under the status item: where the app is, and the states that need the
    // user's action. It needs no notification permission, which an unsigned app can't keep.
    private void ShowNotice(string text)
    {
        if (statusItem?.Button is not { } button || terminating)
            return;
        notice?.Close();
        var label = NSTextField.CreateWrappingLabel(text);
        label.PreferredMaxLayoutWidth = 280;
        label.Frame = new CGRect(14, 12, 280, label.FittingSize.Height);
        var content = new NSView(new CGRect(0, 0, 308, label.Frame.Height + 24));
        content.AddSubview(label);
        notice = new NSPopover
        {
            Behavior = NSPopoverBehavior.Transient,
            ContentViewController = new NSViewController { View = content },
            ContentSize = content.Frame.Size,
        };
        notice.Show(button.Bounds, button, NSRectEdge.MinYEdge);
        var current = ++noticeGeneration;
        var shown = notice;
        _ = Task.Delay(NoticeDuration).ContinueWith(
            _ => NSApplication.SharedApplication.BeginInvokeOnMainThread(() =>
            {
                if (current == noticeGeneration)
                    shown.Close();
            }),
            TaskScheduler.Default
        );
    }

    private sealed class MenuUpdater(MacNodeApplication owner) : NSMenuDelegate
    {
        public override void MenuWillHighlightItem(NSMenu menu, NSMenuItem item) { }

        [Export("menuNeedsUpdate:")]
        public void MenuNeedsUpdate(NSMenu menu) => owner.FillMenu(menu);
    }
}

// Template images for the status item (design 3.1): the computer glyph, with a badge for
// Paused and the attention states and a dot while a call or command runs. Dimmed is the same
// glyph drawn disabled by the button.
internal static class MacStatusIcon
{
    private const double Size = 18;
    private static readonly Dictionary<(NodeAppIcon, bool), NSImage> Cache = [];

    internal static NSImage For(NodeAppIcon icon, bool active)
    {
        if (Cache.TryGetValue((icon, active), out var cached))
            return cached;
        var badge = icon switch
        {
            NodeAppIcon.Paused => "pause.circle.fill",
            NodeAppIcon.Attention => "exclamationmark.circle.fill",
            _ => null,
        };
        var image = NSImage.ImageWithSize(
            new CGSize(Size, Size),
            false,
            rect =>
            {
                Draw("desktopcomputer", new CGRect(0, 1, 17, 16), 14);
                if (badge is not null)
                {
                    Clear(new CGRect(8.5, -0.5, 10, 10));
                    Draw(badge, new CGRect(9, 0, 9, 9), 9);
                }
                if (active)
                {
                    Clear(new CGRect(12, 11, 7, 7));
                    NSColor.Black.SetFill();
                    NSBezierPath.FromOvalInRect(new CGRect(13, 12, 5, 5)).Fill();
                }
                return true;
            }
        );
        image.Template = true;
        image.AccessibilityDescription = "Foxwarm Node";
        Cache[(icon, active)] = image;
        return image;
    }

    private static void Draw(string symbol, CGRect rect, double points)
    {
        var configuration = NSImageSymbolConfiguration.Create((System.Runtime.InteropServices.NFloat)points, NSFontWeight.Regular);
        NSImage.GetSystemSymbol(symbol, null)?.GetImage(configuration)?.Draw(rect);
    }

    // Clears the area behind a badge, so it stays legible on the glyph.
    private static void Clear(CGRect rect)
    {
        var context = NSGraphicsContext.CurrentContext!;
        var previous = context.CompositingOperation;
        context.CompositingOperation = NSComposite.Clear;
        NSBezierPath.FromOvalInRect(rect).Fill();
        context.CompositingOperation = previous;
    }
}
