using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Runtime.Versioning;

namespace Foxwarm.WindowsShell;

// One notification-area icon owned by a host window. The host's window procedure forwards
// CallbackMessage (mouse messages in lParam, version 0 semantics) and calls Restore when it
// receives TaskbarCreatedMessage, because Explorer recreates the taskbar without retaining
// notification icons.
[SupportedOSPlatform("windows")]
internal sealed class WindowsTrayIcon : IDisposable
{
    internal const uint CallbackMessage = 0x8001;

    internal const uint BalloonInfo = 0x1;
    internal const uint BalloonWarning = 0x2;
    internal const uint BalloonError = 0x3;

    private const uint Add = 0, Modify = 1, Delete = 2;
    private const uint FlagMessage = 0x1, FlagIcon = 0x2, FlagTip = 0x4, FlagInfo = 0x10;

    private NotifyIconData data;
    private bool added;
    private bool disposed;

    // Adds the icon. The caller keeps ownership of `icon`. Without a notification area (Explorer
    // not running yet at sign-in, or restarting) the add fails: `required` throws, otherwise the
    // icon is added by Restore on TaskbarCreated or by the next Update.
    internal WindowsTrayIcon(nint window, uint id, nint icon, string tip, bool required = true)
    {
        data = new NotifyIconData
        {
            Size = (uint)Marshal.SizeOf<NotifyIconData>(),
            Window = window,
            Id = id,
            Flags = FlagMessage | FlagIcon | FlagTip,
            CallbackMessage = CallbackMessage,
            Icon = icon,
            Tip = Bounded(tip, 127),
            Info = "",
            InfoTitle = "",
        };
        added = ShellNotifyIcon(Add, ref data);
        if (!added && required)
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    internal bool Added => added;

    // The registered "TaskbarCreated" message.
    internal static uint TaskbarCreatedMessage()
    {
        var message = RegisterWindowMessage("TaskbarCreated");
        if (message == 0)
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return message;
    }

    // Adds the icon again after Explorer restarted.
    internal void Restore()
    {
        if (disposed)
            return;
        var restored = data;
        restored.Flags = FlagMessage | FlagIcon | FlagTip;
        added = ShellNotifyIcon(Add, ref restored) || added;
    }

    internal void Update(nint icon, string tip)
    {
        if (disposed)
            return;
        data.Icon = icon;
        data.Tip = Bounded(tip, 127);
        data.Flags = FlagMessage | FlagIcon | FlagTip;
        if (!added)
            added = ShellNotifyIcon(Add, ref data);
        else
            ShellNotifyIcon(Modify, ref data);
    }

    // A balloon notification (a toast on Windows 10 and later).
    internal void Notify(string title, string text, uint kind)
    {
        if (disposed || !added)
            return;
        var balloon = data;
        balloon.Flags = FlagInfo;
        balloon.InfoTitle = Bounded(title, 63);
        balloon.Info = Bounded(text, 255);
        balloon.InfoFlags = kind;
        ShellNotifyIcon(Modify, ref balloon);
    }

    public void Dispose()
    {
        if (disposed)
            return;
        disposed = true;
        if (added)
            ShellNotifyIcon(Delete, ref data);
    }

    private static string Bounded(string text, int length) =>
        text.Length <= length ? text : text[..(length - 1)] + "…";

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct NotifyIconData
    {
        public uint Size;
        public nint Window;
        public uint Id, Flags, CallbackMessage;
        public nint Icon;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Tip;
        public uint State, StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Info;
        public uint Timeout;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string InfoTitle;
        public uint InfoFlags;
        public Guid Guid;
        public nint BalloonIcon;
    }

    [DllImport("shell32.dll", EntryPoint = "Shell_NotifyIconW", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool ShellNotifyIcon(uint operation, ref NotifyIconData data);

    [DllImport("user32.dll", EntryPoint = "RegisterWindowMessageW", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint RegisterWindowMessage(string message);
}
