using AppKit;
using CoreGraphics;
using Foundation;
using WebKit;

namespace Foxwarm.Desktop;

// The native instance menu of a window: the local instance (with its stop button), the remote
// instances (each with a remove button) and adding a remote by URL. Every instance row has an
// Open in New Window button. A window's brand row pops the menu up for that window; the
// Instances menu in the menu bar shows the same items for the instance window that was active
// last. With Option held, each instance row becomes its alternate, which opens the instance in a
// new window; Option- or Command-click does that too.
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
        // The stop and remove buttons get their own column when any row has one, so that the Open
        // in New Window buttons line up.
        var trailingColumn = LocalRunning || instances.Remotes.Any(remote => !Shows(remote));
        menu.AddItem(Row(
            "Local",
            target.Instance is null,
            "desktopcomputer",
            LocalRunning ? ("stop.circle", "Stop Local Instance", () => _ = StopLocalAsync(target)) : null,
            trailingColumn,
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
                trailingColumn,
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
        bool trailingColumn,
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
        item.View = new InstanceMenuRow(item, title, selected, symbol, trailing, trailingColumn, activate, openNew);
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
/// title) with trailing icon buttons, which standard menu items can't have: Open in New Window,
/// then stop or remove. While Option is held it shows its alternate, which opens the instance in
/// a new window; custom views don't take part in the menu's own alternate items.
/// </summary>
internal sealed class InstanceMenuRow : NSView
{
    private const double MinWidth = 280;
    private const double MaxWidth = 420;
    private const double Height = 24;
    // The width of each trailing button's column.
    private const double Slot = 28;
    private const string NewWindowSymbol = "macwindow.badge.plus";
    private const string NewWindowTip = "Open in New Window";
    private readonly NSTextField label;
    private readonly NSImageView check;
    private readonly NSImageView icon;
    private readonly List<NSButton> buttons = [];
    // The space the trailing buttons take after the label.
    private readonly double end;
    private readonly string title;
    private readonly bool selected;
    private readonly NSImage image;
    private readonly NSImage newWindowImage;
    private readonly Action activate;
    private readonly Action openNew;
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
        bool trailingColumn,
        Action activate,
        Action openNew
    )
        : base(new CGRect(0, 0, MinWidth, Height))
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
        newWindowImage = NSImage.GetSystemSymbol(NewWindowSymbol, null) ?? image;
        icon = NSImageView.FromImage(image);
        icon.Frame = new CGRect(30, 3, 18, 18);
        label = NSTextField.CreateLabel(title);
        label.Font = NSFont.MenuFontOfSize(0)!;
        label.LineBreakMode = NSLineBreakMode.TruncatingMiddle;
        // Wide enough for the title, within limits; the menu widens every row to its widest one.
        var columns = trailing is not null || trailingColumn ? 2 : 1;
        end = 8 + columns * Slot;
        var width = Math.Clamp(Math.Ceiling(54 + label.FittingSize.Width + 4 + end), MinWidth, MaxWidth);
        SetFrameSize(new CGSize(width, Height));
        label.Frame = new CGRect(54, 3, width - 54 - 4 - end, 18);
        label.AutoresizingMask = NSViewResizingMask.WidthSizable;
        AddSubview(check);
        AddSubview(icon);
        AddSubview(label);
        AddButton(NewWindowSymbol, NewWindowTip, openNew, width - 36 - (columns - 1) * Slot);
        if (trailing is { } action)
            AddButton(action.Symbol, action.Tip, action.Action, width - 36);
        AccessibilityElement = true;
        AccessibilityRole = NSAccessibilityRoles.MenuItemRole!;
        ShowAlternate(false);
    }

    /// <summary>Whether a click or Return with these modifiers opens the instance in a new window.</summary>
    internal static bool OpensNew(NSEventModifierMask flags) =>
        (flags & (NSEventModifierMask.AlternateKeyMask | NSEventModifierMask.CommandKeyMask)) != 0;

    private void AddButton(string symbol, string tip, Action action, double x)
    {
        var button = NSButton.CreateButton(NSImage.GetSystemSymbol(symbol, tip)!, () => Run(action));
        button.Bordered = false;
        button.ToolTip = tip;
        ((NSView)button).AccessibilityLabel = tip;
        button.Frame = new CGRect(x, 1, 26, 22);
        button.AutoresizingMask = NSViewResizingMask.MinXMargin;
        AddSubview(button);
        buttons.Add(button);
    }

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
        foreach (var button in buttons)
            button.Hidden = value;
        // The alternate's longer title takes the buttons' place.
        label.Frame = new CGRect(54, 3, Bounds.Width - 54 - (value ? 12 : 4 + end), 18);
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
        foreach (var button in buttons)
            button.ContentTintColor = highlighted ? color : NSColor.SecondaryLabel;
        base.DrawRect(dirtyRect);
    }

    public override void MouseUp(NSEvent theEvent) => Run(OpensNew(theEvent.ModifierFlags) ? openNew : activate);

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
