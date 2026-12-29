using Foxwarm.DesktopControl;

namespace Foxwarm.WindowsShell;

internal sealed class WindowsSharing
{
    private readonly Dictionary<uint, SharingItem> actions = [];
    internal WindowsMenuItem Build(SharingItem item)
    {
        if (item.IsSeparator)
            return WindowsMenuItem.Line;
        uint id = (uint)actions.Count + 10;
        actions.Add(id, item);
        return new(id, item.Label)
        {
            Checked = item.Checked,
            Disabled = item.Disabled,
            Children = item.Children.Select(Build).ToArray(),
        };
    }

    internal SharingItem? Find(uint id) => actions.GetValueOrDefault(id);

    internal static SharingItem? Choose(nint window, IReadOnlyList<SharingItem> items)
    {
        var picker = new WindowsSharing();
        return picker.Find(WindowsPopupMenu.Show(window, items.Select(picker.Build).ToArray()));
    }
}
