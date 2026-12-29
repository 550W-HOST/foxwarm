using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;
using static Foxwarm.WindowsShell.WindowsDesktopNative;
using Result = Foxwarm.DesktopControl.DesktopControlResult;

namespace Foxwarm.WindowsShell;

internal sealed unsafe partial class WindowsDesktop
{
    public Result Control(DesktopWindow window, (int X, int Y) point, string? value, bool execute)
    {
        if (!execute || value is not null)
            return HitControl(window, point, value, execute);

        // Some providers don't return from Invoke until the dialog closes. Keep all
        // COM references on the worker and let it finish releasing them on its own.
        var pressing = false;
        var press = Task.Run(() => HitControl(window, point, null, true, () => Volatile.Write(ref pressing, true)));
        while (!press.Wait(30))
            if (Volatile.Read(ref pressing) && BlockedByDialog(window))
                return Result.SentWithoutReply;
        var result = press.GetAwaiter().GetResult();
        return pressing && BlockedByDialog(window) ? Result.SentWithoutReply : result;
    }

    private Result HitControl(DesktopWindow window, (int X, int Y) point, string? value, bool execute, Action? pressing = null)
    {
        var hwnd = (nint)window.Handle;
        if (!IsOpen(window) || !Bounds(hwnd, out var rect) || rect.Left != window.Left || rect.Top != window.Top
            || rect.Right - rect.Left != window.Width || rect.Bottom - rect.Top != window.Height || HasPopup(hwnd))
            return Result.Unavailable;
        var location = new Point { X = point.X, Y = point.Y };
        var child = NativeChild(hwnd, location);
        if (child == 0)
            return Result.Unavailable;
        var initialized = CoInitializeEx(0, 0);
        void* automation = null;
        void* hit = null;
        try
        {
            var type = new Guid("e22ad333-b25f-460c-83d0-0581107395c9"); // CUIAutomation8
            var iid = new Guid("34723aff-0c9d-49d0-9896-7ab52df8cd8a"); // IUIAutomation2
            if (CoCreateInstance(&type, 0, 1, &iid, &automation) < 0)
                return Result.Unavailable;
            var methods = *(void***)automation;
            if (((delegate* unmanaged<void*, int, int>)methods[59])(automation, 0) < 0 // AutoSetFocus
                || ((delegate* unmanaged<void*, int, int>)methods[63])(automation, 2000) < 0) // TransactionTimeout (ms)
                return Result.Unavailable;
            if (((delegate* unmanaged<void*, nint, void**, int>)methods[6])(automation, child, &hit) < 0 || hit == null)
                return Result.Unavailable;
            var element = *(void***)hit;
            nint native = 0;
            int kind, enabled;
            if (((delegate* unmanaged<void*, nint*, int>)element[36])(hit, &native) < 0 || native != child
                || ((delegate* unmanaged<void*, int*, int>)element[21])(hit, &kind) < 0
                || ((delegate* unmanaged<void*, int*, int>)element[28])(hit, &enabled) < 0 || enabled == 0
                || NativeChild(hwnd, location) != child)
                return Result.Unavailable;
            if (value is not null)
                return kind == 50004 ? Pattern(hit, 10002, new Guid("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"), value, execute, null) : Result.Unavailable;
            // Only ordinary push buttons and check boxes. Radio buttons, split
            // buttons and menu and combo items must receive a real mouse click.
            var style = GetWindowLongW(child, -16) & 15;
            if (kind == 50002 && style is 2 or 3 or 5 or 6 or 11)
                return Pattern(hit, 10015, new Guid("94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70"), null, execute, pressing);
            if (kind == 50000 && style is 0 or 1 or 11)
                return Pattern(hit, 10000, new Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), null, execute, pressing);
            return Result.Unavailable;
        }
        finally
        {
            ReleaseControl(hit);
            ReleaseControl(automation);
            if (initialized >= 0)
                CoUninitialize();
        }
    }

    private static void ReleaseControl(void* instance)
    {
        if (instance != null)
            ((delegate* unmanaged<void*, uint>)(*(void***)instance)[2])(instance);
    }

    [DllImport("user32.dll")]
    private static extern bool ScreenToClient(nint hwnd, ref Point location);
    [DllImport("user32.dll")]
    private static extern nint ChildWindowFromPointEx(nint parent, Point location, uint flags);

    // Accessible trees can omit hit-testable overlays. Resolve the topmost
    // visible child at each level in native Z order, even when another top-level
    // window covers the target. Single-HWND renderers cannot use this path.
    private static nint NativeChild(nint owner, Point location)
    {
        var current = owner;
        for (var depth = 0; depth < 32; depth++)
        {
            var local = location;
            if (!ScreenToClient(current, ref local))
                return 0;
            var child = ChildWindowFromPointEx(current, local, 1); // skip invisible children only
            if (child == current)
                break;
            if (child == 0 || !IsWindowEnabled(child))
                return 0;
            current = child;
        }
        if (current == owner)
            return 0;
        var name = stackalloc char[128];
        var kind = new string(name, 0, GetClassNameW(current, name, 128));
        return kind.Equals("Button", StringComparison.OrdinalIgnoreCase) || kind.Equals("Edit", StringComparison.OrdinalIgnoreCase)
            || kind.StartsWith("WindowsForms10.BUTTON.", StringComparison.OrdinalIgnoreCase)
            || kind.StartsWith("WindowsForms10.EDIT.", StringComparison.OrdinalIgnoreCase) ? current : 0;
    }

    private static Result Pattern(void* element, int id, Guid iid, string? value, bool execute, Action? pressing)
    {
        var methods = *(void***)element;
        void* pattern = null;
        if (((delegate* unmanaged<void*, int, Guid*, void**, int>)methods[14])(element, id, &iid, &pattern) < 0 || pattern == null)
            return Result.Unavailable;
        try
        {
            var operations = *(void***)pattern;
            if (value is null)
            {
                if (!execute)
                    return Result.Available;
                // Invoke and Toggle each occupy slot 3 in their pattern.
                int previous = 0;
                if (id == 10015 && ((delegate* unmanaged<void*, int*, int>)operations[4])(pattern, &previous) < 0)
                    return Result.Unavailable;
                pressing!();
                var start = Environment.TickCount64;
                var status = ((delegate* unmanaged<void*, int>)operations[3])(pattern);
                if (status < 0)
                    return status == unchecked((int)0x80040201) && Environment.TickCount64 - start < 100
                        ? Result.Failed : Result.SentWithoutReply;
                if (id == 10015)
                {
                    int current;
                    if (((delegate* unmanaged<void*, int*, int>)operations[4])(pattern, &current) < 0)
                        return Result.SentWithoutReply;
                    if (current == previous)
                        return Result.Failed;
                }
                return Result.Sent;
            }
            int password, readOnly;
            if (((delegate* unmanaged<void*, int*, int>)methods[35])(element, &password) < 0 || password != 0
                || ((delegate* unmanaged<void*, int*, int>)operations[5])(pattern, &readOnly) < 0 || readOnly != 0)
                return Result.Unavailable;
            if (value.Contains('\n') || value.Contains('\r'))
            {
                nint native = 0;
                if (((delegate* unmanaged<void*, nint*, int>)methods[36])(element, &native) < 0 || native == 0
                    || (GetWindowLongW(native, -16) & 4) == 0) // ES_MULTILINE
                    return Result.SingleLine;
                value = value.ReplaceLineEndings("\r\n");
            }
            if (!execute)
                return Result.Available;
            var text = Marshal.StringToBSTR(value);
            try
            {
                if (((delegate* unmanaged<void*, nint, int>)operations[3])(pattern, text) < 0)
                    return Result.Failed;
            }
            finally { Marshal.FreeBSTR(text); }
            nint actual = 0;
            try
            {
                return ((delegate* unmanaged<void*, nint*, int>)operations[4])(pattern, &actual) >= 0
                    && actual != 0 && Marshal.PtrToStringBSTR(actual) == value ? Result.Verified : Result.Sent;
            }
            finally { Marshal.FreeBSTR(actual); }
        }
        finally { ReleaseControl(pattern); }
    }
}
