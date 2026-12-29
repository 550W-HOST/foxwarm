using AppKit;
using Foxwarm.DesktopControl;

namespace Foxwarm.MacShell;

internal static class MacSharing
{
    internal static void Fill(NSMenu menu, IReadOnlyList<SharingItem> items, Action<SharingItem> select)
    {
        menu.AutoEnablesItems = false;
        menu.RemoveAllItems();
        foreach (var item in items)
        {
            if (item.IsSeparator)
            {
                menu.AddItem(NSMenuItem.SeparatorItem);
                continue;
            }
            var row = new NSMenuItem(item.Label, (_, _) => select(item))
            {
                Enabled = !item.Disabled,
                State = item.Checked ? NSCellStateValue.On : NSCellStateValue.Off,
            };
            if (item.Children.Count > 0)
            {
                var children = new NSMenu();
                Fill(children, item.Children, select);
                row.Submenu = children;
            }
            menu.AddItem(row);
        }
    }

    internal static SharingItem? Choose(IReadOnlyList<SharingItem> items)
    {
        using var picker = new NSMenu();
        SharingItem? selected = null;
        Fill(picker, items, item => selected = item);
        picker.PopUpMenu(null, NSEvent.CurrentMouseLocation, null);
        return selected;
    }
}
