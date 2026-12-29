using Foxwarm.DesktopControl;
using static Foxwarm.WindowsShell.WindowsDesktopNative;

namespace Foxwarm.WindowsShell;

internal sealed unsafe partial class WindowsDesktop
{
    private static bool OwnsPopup(nint owner, nint popup)
    {
        if (owner == popup || popup == 0 || GetForegroundWindow() != owner || !IsWindowVisible(popup)
            || GetWindowThreadProcessId(owner, out _) != GetWindowThreadProcessId(popup, out _))
            return false;
        var name = stackalloc char[64];
        var kind = new string(name, 0, GetClassNameW(popup, name, 64));
        var info = new GuiThreadInfo { Size = sizeof(GuiThreadInfo) };
        if (!GetGUIThreadInfo(0, &info) || info.Active != owner)
            return false;
        // File pickers can show an owned tooltip while their combo list is open.
        if (kind == "tooltips_class32")
            return GetWindow(popup, 4) == owner;
        if (kind == "#32768")
            return info.MenuOwner != 0 && GetAncestor(info.MenuOwner, 2) == owner;
        // WinForms ToolStripDropDown: CS_SAVEBITS, WS_POPUP, WS_EX_TOPMOST.
        // Ordinary owned forms use a different class and remain separate targets.
        if (kind.StartsWith("WindowsForms10.Window.808.", StringComparison.OrdinalIgnoreCase))
            return (GetWindowLongW(popup, -16) & 0x80000000) != 0 && (GetWindowLongW(popup, -20) & 8) != 0
                && GetWindow(popup, 4) == owner;
        return kind == "ComboLBox" && (GetAncestor(GetWindow(popup, 4), 2) == owner || GetAncestor(info.Focus, 2) == owner);
    }

    private static bool HasPopup(nint owner) => GetForegroundWindow() == owner && TopLevelWindows().Any(h => OwnsPopup(owner, h));

    // Clip native menu and combo surfaces to the original image. Preserve its
    // coordinate map, and never copy the screen between the popup and its owner.
    private static void IncludePopups(DesktopWindow window, byte[] pixels, int stride)
    {
        var owner = (nint)window.Handle;
        if (GetForegroundWindow() != owner)
            return;
        var order = TopLevelWindows();
        foreach (var popup in order.AsEnumerable().Reverse())
        {
            if (!OwnsPopup(owner, popup) || !Bounds(popup, out var rect))
                continue;
            var left = Math.Max(rect.Left, window.Left);
            var top = Math.Max(rect.Top, window.Top);
            var right = Math.Min(rect.Right, window.Left + window.Width);
            var bottom = Math.Min(rect.Bottom, window.Top + window.Height);
            if (right <= left || bottom <= top)
                continue;
            bool Visible(List<nint> handles)
            {
                if (!OwnsPopup(owner, popup) || Cloaked(popup) || !Bounds(popup, out var current)
                    || current.Left != rect.Left || current.Top != rect.Top || current.Right != rect.Right || current.Bottom != rect.Bottom)
                    return false;
                foreach (var other in handles)
                {
                    if (other == popup)
                        return true;
                    if (IsWindowVisible(other) && !IsIconic(other) && !Cloaked(other) && Bounds(other, out var region)
                        && region.Left < right && region.Right > left && region.Top < bottom && region.Bottom > top && !OwnsPopup(owner, other))
                        return false;
                }
                return false;
            }
            if (!Visible(order))
                continue;
            var (overlay, pitch) = Grab(new DesktopMonitor("", left, top, right - left, bottom - top, false));
            if (!Visible(TopLevelWindows()))
                continue;
            for (var y = top; y < bottom; y++)
                Buffer.BlockCopy(overlay, (y - top) * pitch, pixels, (y - window.Top) * stride + (left - window.Left) * 3, (right - left) * 3);
        }
    }
}
