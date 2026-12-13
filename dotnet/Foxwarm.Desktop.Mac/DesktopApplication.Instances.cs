using AppKit;
using CoreGraphics;
using Foundation;
using WebKit;

namespace Foxwarm.Desktop;

// The native instance menu of a window: the local instance (with its stop button), the remote
// instances (each with a remove button) and adding a remote by URL. A window's brand row pops it
// up for that window; the Instances menu in the menu bar shows the same items for the instance
// window that was active last. With Option held, each instance row becomes its alternate, which
// opens the instance in a new window; Option- or Command-click does that too.
internal sealed partial class DesktopApplication
{
    private static NSAppearance Appearance(DesktopWindow target) =>
        NSAppearance.GetAppearance(target.Dark ? NSAppearance.NameDarkAqua : NSAppearance.NameAqua);

    private void FillInstancesMenu(NSMenu menu, DesktopWindow target)
    {
        menu.RemoveAllItems();
        menu.AutoEnablesItems = false;
        if (instances is null)
        {
            menu.AddItem(new NSMenuItem("Local") { Enabled = false });
            return;
        }
        menu.AddItem(Row(
            "Local",
            target.Instance is null,
            "desktopcomputer",
            LocalRunning ? ("stop.circle", "Stop Local Instance", () => _ = StopLocalAsync(target)) : null,
            () => _ = target.SwitchAsync(null),
            () => OpenWindow(null, target)
        ));
        foreach (var remote in instances.Remotes)
        {
            menu.AddItem(Row(
                DesktopInstances.Label(remote),
                target.Instance == remote,
                "globe",
                // A remote that a window shows stays until no window shows it.
                Shows(remote) ? null : ("xmark.circle", "Remove", () => RemoveRemote(remote)),
                () => _ = target.SwitchAsync(remote),
                () => OpenWindow(remote, target)
            ));
        }
        menu.AddItem(NSMenuItem.SeparatorItem);
        menu.AddItem(new NSMenuItem("Add Remote Instance…", (_, _) => _ = AddRemoteAsync(target)));
    }

    private static NSMenuItem Row(
        string title,
        bool selected,
        string symbol,
        (string Symbol, string Tip, Action Action)? trailing,
        Action activate,
        Action openNew
    )
    {
        // The item's own action answers Return when it is highlighted from the keyboard.
        var item = new NSMenuItem(
            title,
            (_, _) =>
            {
                if (InstanceMenuRow.OpensNew(NSEvent.CurrentModifierFlags))
                    openNew();
                else
                    activate();
            }
        );
        item.View = new InstanceMenuRow(item, title, selected, symbol, trailing, activate, openNew);
        return item;
    }

    /// <summary>Below the brand row's rectangle, in the page's CSS px (the web view's points).</summary>
    internal void ShowInstanceMenu(DesktopWindow target, WKWebView webView, FrameRect anchor)
    {
        // Not inside the script message callback: the menu tracks in its own loop.
        NSApplication.SharedApplication.BeginInvokeOnMainThread(() =>
        {
            if (Exiting || target.IsClosed || target.SheetOpen || webView.Window is null)
                return;
            var menu = new NSMenu { Appearance = Appearance(target) };
            FillInstancesMenu(menu, target);
            var y = webView.IsFlipped ? anchor.Bottom + 4 : webView.Bounds.Height - anchor.Bottom - 4;
            menu.PopUpMenu(null, new CGPoint(anchor.X, y), webView);
        });
    }

    internal void ShowInstanceMenu(DesktopWindow target, NSView button)
    {
        if (Exiting || target.IsClosed || target.SheetOpen)
            return;
        var menu = new NSMenu { Appearance = Appearance(target) };
        FillInstancesMenu(menu, target);
        menu.PopUpMenu(null, new CGPoint(0, button.IsFlipped ? button.Bounds.Height + 4 : -4), button);
    }

    private async Task AddRemoteAsync(DesktopWindow target)
    {
        if (instances is null || target.SheetOpen || target.IsClosed || Exiting)
            return;
        target.Show();
        var field = new NSTextField(new CGRect(0, 0, 320, 24))
        {
            PlaceholderString = "https://example.com/foxwarm/",
        };
        using var alert = new NSAlert { MessageText = "Add Remote Instance", AccessoryView = field };
        alert.Window.Appearance = Appearance(target);
        alert.AddButton("Add");
        alert.AddButton("Cancel");
        alert.Window.InitialFirstResponder = field;
        Uri? url = null;
        target.SheetOpen = true;
        try
        {
            while (url is null)
            {
                if ((long)await alert.BeginSheetAsync(target.Window) != 1000)
                    return;
                url = DesktopInstances.Normalize(field.StringValue);
                if (url is null)
                    alert.InformativeText = "Enter an http or https address.";
            }
        }
        finally
        {
            target.SheetOpen = false;
        }
        if (!Exiting && !target.IsClosed)
            await target.SwitchAsync(instances.Add(url));
    }

    private async Task<bool> ConfirmStopAsync(DesktopWindow asking, string detail)
    {
        if (asking.SheetOpen || asking.IsClosed)
            return false;
        asking.Show();
        using var alert = new NSAlert
        {
            MessageText = "Stop the local instance?",
            InformativeText = detail,
        };
        alert.Window.Appearance = Appearance(asking);
        alert.AddButton("Stop");
        alert.AddButton("Cancel");
        asking.SheetOpen = true;
        try
        {
            return (long)await alert.BeginSheetAsync(asking.Window) == 1000;
        }
        finally
        {
            asking.SheetOpen = false;
        }
    }

    /// <summary>Rebuilds the menu bar's Instances menu, for the window it acts on, each time it opens.</summary>
    private sealed class InstancesMenuUpdater(DesktopApplication owner) : NSMenuDelegate
    {
        public override void MenuWillHighlightItem(NSMenu menu, NSMenuItem item) { }

        [Export("menuNeedsUpdate:")]
        public void MenuNeedsUpdate(NSMenu menu)
        {
            if (owner.main is null)
            {
                menu.RemoveAllItems();
                menu.AddItem(new NSMenuItem("Local") { Enabled = false });
                return;
            }
            owner.FillInstancesMenu(menu, owner.MenuTarget);
        }
    }
}

/// <summary>
/// A menu row drawn like a standard item (a check for the current instance, an icon and the
/// title) with an optional trailing icon button, which standard menu items can't have. While
/// Option is held it shows its alternate, which opens the instance in a new window; custom
/// views don't take part in the menu's own alternate items.
/// </summary>
internal sealed class InstanceMenuRow : NSView
{
    private const double Width = 280;
    private const double Height = 24;
    private readonly NSTextField label;
    private readonly NSImageView check;
    private readonly NSImageView icon;
    private readonly NSButton? button;
    private readonly string title;
    private readonly bool selected;
    private readonly NSImage image;
    private readonly NSImage newWindowImage;
    private readonly Action activate;
    private readonly Action openNew;
    private readonly Action? trailingAction;
    // The item that hosts this view; NSView.enclosingMenuItem isn't bound.
    private readonly WeakReference<NSMenuItem> item;
    // Modifier keys don't reach a menu's custom views, so the row reads them while it is shown.
    private NSTimer? modifiers;
    private bool alternate;

    internal InstanceMenuRow(
        NSMenuItem item,
        string title,
        bool selected,
        string symbol,
        (string Symbol, string Tip, Action Action)? trailing,
        Action activate,
        Action openNew
    )
        : base(new CGRect(0, 0, Width, Height))
    {
        this.title = title;
        this.selected = selected;
        this.activate = activate;
        this.openNew = openNew;
        this.item = new(item);
        AutoresizingMask = NSViewResizingMask.WidthSizable;
        check = NSImageView.FromImage(NSImage.GetSystemSymbol("checkmark", null)!);
        check.Frame = new CGRect(12, 4, 14, 16);
        check.Hidden = !selected;
        image = NSImage.GetSystemSymbol(symbol, null)!;
        newWindowImage = NSImage.GetSystemSymbol("macwindow.badge.plus", null) ?? image;
        icon = NSImageView.FromImage(image);
        icon.Frame = new CGRect(30, 3, 18, 18);
        label = NSTextField.CreateLabel(title);
        label.Font = NSFont.MenuFontOfSize(0)!;
        label.LineBreakMode = NSLineBreakMode.TruncatingMiddle;
        label.Frame = new CGRect(54, 3, Width - 54 - (trailing is null ? 12 : 40), 18);
        label.AutoresizingMask = NSViewResizingMask.WidthSizable;
        AddSubview(check);
        AddSubview(icon);
        AddSubview(label);
        if (trailing is { } action)
        {
            trailingAction = action.Action;
            button = NSButton.CreateButton(NSImage.GetSystemSymbol(action.Symbol, action.Tip)!, Trailing);
            button.Bordered = false;
            button.ToolTip = action.Tip;
            ((NSView)button).AccessibilityLabel = action.Tip;
            button.Frame = new CGRect(Width - 36, 1, 26, 22);
            button.AutoresizingMask = NSViewResizingMask.MinXMargin;
            AddSubview(button);
        }
        AccessibilityElement = true;
        AccessibilityRole = NSAccessibilityRoles.MenuItemRole!;
        ShowAlternate(false);
    }

    /// <summary>Whether a click or Return with these modifiers opens the instance in a new window.</summary>
    internal static bool OpensNew(NSEventModifierMask flags) =>
        (flags & (NSEventModifierMask.AlternateKeyMask | NSEventModifierMask.CommandKeyMask)) != 0;

    private NSMenuItem? Item => item.TryGetTarget(out var target) ? target : null;

    private bool Highlighted => Item?.Highlighted == true;

    public override void ViewDidMoveToWindow()
    {
        base.ViewDidMoveToWindow();
        modifiers?.Invalidate();
        modifiers = null;
        if (Window is null)
            return;
        ShowAlternate(OptionDown());
        // The common modes include the menu's tracking loop.
        modifiers = NSTimer.CreateRepeatingTimer(0.05, _ => ShowAlternate(OptionDown()));
        NSRunLoop.Current.AddTimer(modifiers, NSRunLoopMode.Common);
    }

    private static bool OptionDown() =>
        (NSEvent.CurrentModifierFlags & NSEventModifierMask.AlternateKeyMask) != 0;

    private void ShowAlternate(bool value)
    {
        if (value == alternate && AccessibilityLabel is not null)
            return;
        alternate = value;
        label.StringValue = value ? "Open “" + title + "” in New Window" : title;
        icon.Image = value ? newWindowImage : image;
        check.Hidden = value || !selected;
        if (button is not null)
            button.Hidden = value;
        AccessibilityLabel = value ? label.StringValue : selected ? title + ", current" : title;
        NeedsDisplay = true;
    }

    public override void DrawRect(CGRect dirtyRect)
    {
        var highlighted = Highlighted;
        if (highlighted)
        {
            NSColor.SelectedContentBackground.SetFill();
            NSBezierPath.FromRoundedRect(new CGRect(5, 0, Bounds.Width - 10, Bounds.Height), 4, 4).Fill();
        }
        var color = highlighted ? NSColor.SelectedMenuItemText : NSColor.Label;
        if (label.TextColor != color)
            label.TextColor = color;
        check.ContentTintColor = color;
        icon.ContentTintColor = highlighted ? color : NSColor.SecondaryLabel;
        if (button is not null)
            button.ContentTintColor = highlighted ? color : NSColor.SecondaryLabel;
        base.DrawRect(dirtyRect);
    }

    public override void MouseUp(NSEvent theEvent) => Run(OpensNew(theEvent.ModifierFlags) ? openNew : activate);

    private void Trailing()
    {
        if (trailingAction is not null)
            Run(trailingAction);
    }

    // Closes the menu first; the action runs once its tracking loop has ended.
    private void Run(Action action)
    {
        modifiers?.Invalidate();
        modifiers = null;
        Item?.Menu?.CancelTracking();
        NSApplication.SharedApplication.BeginInvokeOnMainThread(action);
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            modifiers?.Invalidate();
            modifiers = null;
        }
        base.Dispose(disposing);
    }
}
