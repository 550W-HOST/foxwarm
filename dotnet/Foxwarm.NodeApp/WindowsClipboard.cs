using System.Runtime.InteropServices;

namespace Foxwarm.NodeApp;

// Unicode text on the clipboard, for Paste pairing code.
internal static unsafe class WindowsClipboard
{
    private const uint UnicodeText = 13;
    private const int MaxText = 64 * 1024;

    // The clipboard's text, or null when it holds none (or more than any pairing code).
    internal static string? Text(nint owner)
    {
        if (!Open(owner))
            return null;
        try
        {
            var data = GetClipboardData(UnicodeText);
            if (data == 0)
                return null;
            var pointer = GlobalLock(data);
            if (pointer == 0)
                return null;
            try
            {
                var bytes = (long)GlobalSize(data);
                var characters = (int)Math.Min(bytes / 2, MaxText);
                var span = new ReadOnlySpan<char>((void*)pointer, characters);
                var end = span.IndexOf('\0');
                return end < 0 ? (bytes / 2 > MaxText ? null : span.ToString()) : span[..end].ToString();
            }
            finally
            {
                GlobalUnlock(data);
            }
        }
        finally
        {
            CloseClipboard();
        }
    }

    // Empties the clipboard if it still holds exactly `text` (a consumed pairing code).
    internal static void ClearIf(nint owner, string text)
    {
        if (Text(owner) != text || !Open(owner))
            return;
        try
        {
            EmptyClipboard();
        }
        finally
        {
            CloseClipboard();
        }
    }

    // Another program may hold the clipboard briefly.
    private static bool Open(nint owner)
    {
        for (var attempt = 0; attempt < 10; attempt++)
        {
            if (OpenClipboard(owner))
                return true;
            Thread.Sleep(30);
        }
        return false;
    }

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool OpenClipboard(nint owner);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseClipboard();

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool EmptyClipboard();

    [DllImport("user32.dll")]
    private static extern nint GetClipboardData(uint format);

    [DllImport("kernel32.dll")]
    private static extern nint GlobalLock(nint memory);

    [DllImport("kernel32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GlobalUnlock(nint memory);

    [DllImport("kernel32.dll")]
    private static extern nuint GlobalSize(nint memory);
}
