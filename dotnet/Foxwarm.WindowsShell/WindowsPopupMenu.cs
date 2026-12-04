using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Foxwarm.WindowsShell;

// One item of a notification-area menu. Id 0 is never returned as a choice.
internal sealed record WindowsMenuItem(uint Id, string? Text)
{
    internal bool Separator { get; init; }
    internal bool Disabled { get; init; }
    internal bool Checked { get; init; }
    internal IReadOnlyList<WindowsMenuItem> Children { get; init; } = [];

    internal static WindowsMenuItem Line { get; } = new(0, null) { Separator = true };
}

// The notification-area menu at the cursor: the documented TrackPopupMenu sequence (the owner
// window in the foreground first, a benign message after), returning the chosen item's Id,
// or 0 when the menu was dismissed.
[SupportedOSPlatform("windows")]
internal static class WindowsPopupMenu
{
    private const uint String = 0x0, Grayed = 0x1, Checked = 0x8, Popup = 0x10, Separator = 0x800;
    private const uint ReturnCommand = 0x100, RightButton = 0x2;

    internal static uint Show(nint window, IReadOnlyList<WindowsMenuItem> items)
    {
        var menu = Build(items);
        try
        {
            GetCursorPos(out var point);
            SetForegroundWindow(window);
            var selected = TrackPopupMenu(menu, ReturnCommand | RightButton, point.X, point.Y, 0, window, 0);
            PostMessage(window, 0, 0, 0);
            return selected;
        }
        finally
        {
            // Destroys the submenus with it.
            DestroyMenu(menu);
        }
    }

    private static nint Build(IReadOnlyList<WindowsMenuItem> items)
    {
        var menu = CreatePopupMenu();
        foreach (var item in items)
        {
            if (item.Separator)
            {
                AppendMenu(menu, Separator, 0, null);
                continue;
            }
            var flags = String | (item.Disabled ? Grayed : 0) | (item.Checked ? Checked : 0);
            // An ampersand would otherwise mark a mnemonic.
            var text = item.Text?.Replace("&", "&&", StringComparison.Ordinal);
            if (item.Children.Count > 0)
                AppendMenu(menu, flags | Popup, (nuint)Build(item.Children), text);
            else
                AppendMenu(menu, flags, item.Id, text);
        }
        return menu;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Point
    {
        public int X, Y;
    }

    [DllImport("user32.dll")]
    private static extern nint CreatePopupMenu();

    [DllImport("user32.dll", EntryPoint = "AppendMenuW", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool AppendMenu(nint menu, uint flags, nuint id, string? text);

    [DllImport("user32.dll")]
    private static extern uint TrackPopupMenu(nint menu, uint flags, int x, int y, int reserved, nint hwnd, nint rect);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyMenu(nint menu);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetCursorPos(out Point point);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool SetForegroundWindow(nint hwnd);

    [DllImport("user32.dll", EntryPoint = "PostMessageW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PostMessage(nint hwnd, uint message, nuint wParam, nint lParam);
}
