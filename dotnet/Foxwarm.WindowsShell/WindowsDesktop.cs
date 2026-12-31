using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;
using static Foxwarm.WindowsShell.WindowsDesktopNative;

namespace Foxwarm.WindowsShell;

// The Windows desktop driver: WTS session and input-desktop state, monitors, GDI capture with
// WIC scaling and encoding, and SendInput. The app is PerMonitorV2-aware (app.manifest), so
// monitor rectangles, the cursor and absolute input are all physical pixels of the virtual
// screen, including negative origins.
internal sealed unsafe partial class WindowsDesktop(Action<Action> post) : IDesktopDriver
{
    private const int WTSSessionInfoEx = 25;
    private const uint WtsCurrentSession = 0xFFFFFFFF;
    private const int WtsActive = 0;
    private const int WtsSessionStateLock = 0;
    private const uint DesktopSwitchDesktop = 0x0100;
    private const int UoiName = 2;
    private const uint SourceCopy = 0x00CC0020;
    private const uint CaptureBlt = 0x40000000;

    private static Dictionary<string, (ushort Key, bool Extended)> NamedKeys()
    {
        var keys = new Dictionary<string, (ushort Key, bool Extended)>(BaseKeys, StringComparer.Ordinal);
        // F1 to F24 are VK_F1 (0x70) onwards.
        for (var number = 1; number <= 24; number++)
            keys["f" + number] = ((ushort)(0x70 + number - 1), false);
        return keys;
    }

    private static readonly Dictionary<string, (ushort Key, bool Extended)> BaseKeys = new(StringComparer.Ordinal)
    {
        ["ctrl"] = (0x11, false),
        ["alt"] = (0x12, false),
        ["shift"] = (0x10, false),
        ["win"] = (0x5B, true),
        ["enter"] = (0x0D, false),
        ["escape"] = (0x1B, false),
        ["tab"] = (0x09, false),
        ["space"] = (0x20, false),
        ["backspace"] = (0x08, false),
        ["delete"] = (0x2E, true),
        ["insert"] = (0x2D, true),
        ["home"] = (0x24, true),
        ["end"] = (0x23, true),
        ["pageup"] = (0x21, true),
        ["pagedown"] = (0x22, true),
        ["left"] = (0x25, true),
        ["up"] = (0x26, true),
        ["right"] = (0x27, true),
        ["down"] = (0x28, true),
        ["capslock"] = (0x14, false),
        ["numlock"] = (0x90, true),
        ["scrolllock"] = (0x91, false),
        ["printscreen"] = (0x2C, true),
        ["pause"] = (0x13, false),
        ["menu"] = (0x5D, true),
    };

    // Declared after BaseKeys: static fields initialize in textual order.
    private static readonly Dictionary<string, (ushort Key, bool Extended)> Named = NamedKeys();

    public string Platform => "windows";

    public DesktopOverlay Overlay { get; } = new(post, WindowsAnnotations.Show);

    public DesktopUnavailable Check()
    {
        uint session;
        if (!ProcessIdToSessionId(GetCurrentProcessId(), &session) || session == 0)
            return DesktopUnavailable.NoInteractiveDesktop;
        nint buffer;
        uint bytes;
        if (WTSQuerySessionInformation(0, WtsCurrentSession, WTSSessionInfoEx, &buffer, &bytes))
        {
            try
            {
                // WTSINFOEXW { DWORD Level; WTSINFOEX_LEVEL1_W Data } with Data 8-aligned:
                // SessionId at 8, SessionState at 12, SessionFlags at 16.
                if (bytes >= 20 && *(uint*)buffer == 1)
                {
                    var state = *(int*)(buffer + 12);
                    var flags = *(int*)(buffer + 16);
                    if (state != WtsActive)
                        return DesktopUnavailable.Disconnected;
                    if (flags == WtsSessionStateLock)
                        return DesktopUnavailable.Locked;
                }
            }
            finally
            {
                WTSFreeMemory(buffer);
            }
        }
        var desktop = OpenInputDesktop(0, false, DesktopSwitchDesktop);
        if (desktop == 0)
            return DesktopUnavailable.SecureDesktop;
        try
        {
            var name = stackalloc char[64];
            uint needed;
            if (
                GetUserObjectInformation(desktop, UoiName, name, 64 * sizeof(char), &needed)
                && !new string(name).Equals("Default", StringComparison.OrdinalIgnoreCase)
            )
                return DesktopUnavailable.SecureDesktop;
        }
        finally
        {
            CloseDesktop(desktop);
        }
        return DesktopUnavailable.None;
    }

    public IReadOnlyList<DesktopMonitor> Monitors()
    {
        var monitors = new List<DesktopMonitor>();
        var handle = GCHandle.Alloc(monitors);
        try
        {
            EnumDisplayMonitors(0, null, &Monitor, GCHandle.ToIntPtr(handle));
        }
        finally
        {
            handle.Free();
        }
        return monitors;
    }

    [UnmanagedCallersOnly]
    private static int Monitor(nint monitor, nint dc, Rect* clip, nint data)
    {
        var list = (List<DesktopMonitor>)GCHandle.FromIntPtr(data).Target!;
        var info = new MonitorInfo { Size = (uint)sizeof(MonitorInfo) };
        if (GetMonitorInfo(monitor, &info))
        {
            var bounds = info.Monitor;
            list.Add(
                new DesktopMonitor(
                    new string(info.Device),
                    bounds.Left,
                    bounds.Top,
                    bounds.Right - bounds.Left,
                    bounds.Bottom - bounds.Top,
                    (info.Flags & 1) != 0
                )
            );
        }
        return 1;
    }

    public (int X, int Y)? Cursor()
    {
        Point point;
        return GetCursorPos(&point) ? (point.X, point.Y) : null;
    }

    public bool CanPress(string key) => Named.ContainsKey(key) || Character(key) is not null;

    public Task<DesktopImage> Capture(DesktopMonitor monitor, int width, int height, int maxBytes)
    {
        var (pixels, stride) = Grab(monitor);
        return Task.FromResult(WindowsImageEncoder.Encode(pixels, monitor.Width, monitor.Height, stride, width, height, maxBytes));
    }

    // The monitor's pixels as top-down 24-bit BGR rows.
    private static (byte[] Pixels, int Stride) Grab(DesktopMonitor monitor)
    {
        var screen = GetDC(0);
        if (screen == 0)
            throw new IOException("Couldn't access the screen.");
        nint memory = 0;
        nint bitmap = 0;
        nint previous = 0;
        try
        {
            memory = CreateCompatibleDC(screen);
            var header = new BitmapInfoHeader
            {
                Size = (uint)sizeof(BitmapInfoHeader),
                Width = monitor.Width,
                Height = -monitor.Height,
                Planes = 1,
                BitCount = 32,
            };
            void* bits;
            bitmap = CreateDIBSection(screen, &header, 0, &bits, 0, 0);
            if (memory == 0 || bitmap == 0 || bits is null)
                throw new IOException("Couldn't allocate the screenshot.");
            previous = SelectObject(memory, bitmap);
            if (!BitBlt(memory, 0, 0, monitor.Width, monitor.Height, screen, monitor.Left, monitor.Top, SourceCopy | CaptureBlt))
                throw new IOException("Couldn't capture the screen (error " + Marshal.GetLastPInvokeError() + ").");
            GdiFlush();
            var stride = (monitor.Width * 3 + 3) & ~3;
            var pixels = new byte[stride * monitor.Height];
            var source = (byte*)bits;
            fixed (byte* target = pixels)
                for (var row = 0; row < monitor.Height; row++)
                {
                    var from = source + (long)row * monitor.Width * 4;
                    var to = target + (long)row * stride;
                    for (var column = 0; column < monitor.Width; column++)
                    {
                        to[0] = from[0];
                        to[1] = from[1];
                        to[2] = from[2];
                        from += 4;
                        to += 3;
                    }
                }
            return (pixels, stride);
        }
        finally
        {
            if (previous != 0)
                SelectObject(memory, previous);
            if (bitmap != 0)
                DeleteObject(bitmap);
            if (memory != 0)
                DeleteDC(memory);
            ReleaseDC(0, screen);
        }
    }

    public bool Send(DesktopInput input)
    {
        switch (input.Kind)
        {
            case DesktopInputKind.Move:
                return Move(input.X, input.Y);
            case DesktopInputKind.ButtonDown or DesktopInputKind.ButtonUp:
                var down = input.Kind == DesktopInputKind.ButtonDown;
                return Mouse(
                    input.Button switch
                    {
                        DesktopButton.Right => down ? MOUSEEVENTF_RIGHTDOWN : MOUSEEVENTF_RIGHTUP,
                        DesktopButton.Middle => down ? MOUSEEVENTF_MIDDLEDOWN : MOUSEEVENTF_MIDDLEUP,
                        _ => down ? MOUSEEVENTF_LEFTDOWN : MOUSEEVENTF_LEFTUP,
                    },
                    0
                );
            case DesktopInputKind.Wheel:
                return Mouse(input.Horizontal ? MOUSEEVENTF_HWHEEL : MOUSEEVENTF_WHEEL, (uint)(input.Notches * WHEEL_DELTA));
            case DesktopInputKind.KeyDown or DesktopInputKind.KeyUp:
                return Key(input.Key, input.Kind == DesktopInputKind.KeyUp);
            case DesktopInputKind.Text:
                return Text(input.Text);
        }
        return false;
    }

    // Absolute moves are normalized to 0..65535 across the whole virtual screen; Windows maps
    // n to floor(n * width / 65536), so the ceiling below lands on the intended pixel. The
    // result is checked, and a pixel off by rounding is corrected with SetCursorPos once the
    // move has been processed (no button events are pending at that point). A pointer that
    // still isn't there (ClipCursor confines it) fails the move, so no click lands elsewhere.
    private static bool Move(int x, int y)
    {
        var left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        var top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        var width = Math.Max(1, GetSystemMetrics(SM_CXVIRTUALSCREEN));
        var height = Math.Max(1, GetSystemMetrics(SM_CYVIRTUALSCREEN));
        var input = new Input { Type = INPUT_MOUSE };
        input.Data.Mouse.X = (int)Normalize(x - left, width);
        input.Data.Mouse.Y = (int)Normalize(y - top, height);
        input.Data.Mouse.Flags = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
        if (SendInput(1, &input, sizeof(Input)) != 1)
            return false;
        Point point = default;
        for (var attempt = 0; attempt < 20; attempt++)
        {
            if (GetCursorPos(&point) && point.X == x && point.Y == y)
                return true;
            Thread.Sleep(2);
        }
        return SetCursorPos(x, y) && GetCursorPos(&point) && point.X == x && point.Y == y;
    }

    internal static long Normalize(long offset, long size) => Math.Clamp((offset * 65536 + size - 1) / size, 0, 65535);

    private static bool Mouse(uint flags, uint data)
    {
        var input = new Input { Type = INPUT_MOUSE };
        input.Data.Mouse.Flags = flags;
        input.Data.Mouse.Data = data;
        return SendInput(1, &input, sizeof(Input)) == 1;
    }

    private bool Key(string key, bool up)
    {
        ushort code;
        bool extended;
        string[] modifiers = [];
        if (Named.TryGetValue(key, out var named))
            (code, extended) = named;
        else if (Character(key) is { } character)
        {
            (code, extended) = (character.Key, false);
            modifiers = character.Modifiers;
        }
        else
            return false;
        var events = new List<Input>();
        if (!up)
            foreach (var modifier in modifiers)
                events.Add(KeyEvent(Named[modifier].Key, false, false));
        events.Add(KeyEvent(code, extended, up));
        if (up)
            foreach (var modifier in modifiers.Reverse())
                events.Add(KeyEvent(Named[modifier].Key, false, true));
        return SendAll(events);
    }

    private static Input KeyEvent(ushort code, bool extended, bool up)
    {
        var input = new Input { Type = INPUT_KEYBOARD };
        input.Data.Keyboard.VirtualKey = code;
        input.Data.Keyboard.Scan = (ushort)MapVirtualKey(code, 0);
        input.Data.Keyboard.Flags = (extended ? KEYEVENTF_EXTENDEDKEY : 0) | (up ? KEYEVENTF_KEYUP : 0);
        return input;
    }

    // Literal text as Unicode packets, one down and up per UTF-16 unit, in one SendInput call
    // so other input can't interleave. A surrogate pair is two consecutive units.
    private static bool Text(string text)
    {
        var events = new List<Input>(text.Length * 2);
        foreach (var unit in text)
            foreach (var up in new[] { false, true })
            {
                var input = new Input { Type = INPUT_KEYBOARD };
                input.Data.Keyboard.Scan = unit;
                input.Data.Keyboard.Flags = KEYEVENTF_UNICODE | (up ? KEYEVENTF_KEYUP : 0);
                events.Add(input);
            }
        return SendAll(events);
    }

    private static bool SendAll(List<Input> events)
    {
        var array = events.ToArray();
        fixed (Input* first = array)
            return SendInput((uint)array.Length, first, sizeof(Input)) == array.Length;
    }

    // A single character's virtual key on the current keyboard layout, with the modifiers it
    // needs there (shift for "?" on a US layout).
    private static (ushort Key, string[] Modifiers)? Character(string key)
    {
        if (key.Length != 1)
            return null;
        var character = key[0];
        if (char.IsAsciiLetterLower(character))
            return ((ushort)char.ToUpperInvariant(character), []);
        if (char.IsAsciiDigit(character))
            return (character, []);
        var scan = VkKeyScan(character);
        if (scan == -1)
            return null;
        var state = (scan >> 8) & 0xFF;
        if ((state & ~0x7) != 0)
            return null;
        var modifiers = new List<string>();
        if ((state & 2) != 0)
            modifiers.Add("ctrl");
        if ((state & 4) != 0)
            modifiers.Add("alt");
        if ((state & 1) != 0)
            modifiers.Add("shift");
        return ((ushort)(scan & 0xFF), modifiers.ToArray());
    }
}
