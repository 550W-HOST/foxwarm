using System.Runtime.InteropServices;
using Foxwarm.DesktopControl;
using static Foxwarm.WindowsShell.WindowsDesktopNative;
using Result = Foxwarm.DesktopControl.DesktopControlResult;

namespace Foxwarm.WindowsShell;

internal sealed unsafe partial class WindowsDesktop
{
    // IUIAutomation2 from UIAutomationClient.h. Point-based desktop hit testing
    // would resolve the covering window. Walk only the target's accessibility tree.
    public Result Control(DesktopWindow window, (int X, int Y) point, string? value, bool execute)
    {
        var hwnd = (nint)window.Handle;
        if (!IsOpen(window) || !Bounds(hwnd, out var rect) || rect.Left != window.Left || rect.Top != window.Top
            || rect.Right - rect.Left != window.Width || rect.Bottom - rect.Top != window.Height || HasPopup(hwnd))
            return Result.Unavailable;
        var initialized = CoInitializeEx(0, 0);
        void* automation = null;
        void* root = null;
        void* walker = null;
        try
        {
            var type = new Guid("e22ad333-b25f-460c-83d0-0581107395c9"); // CUIAutomation8
            var iid = new Guid("34723aff-0c9d-49d0-9896-7ab52df8cd8a"); // IUIAutomation2
            if (CoCreateInstance(&type, 0, 1, &iid, &automation) < 0)
                return Result.Unavailable;
            var methods = *(void***)automation;
            if (((delegate* unmanaged<void*, int, int>)methods[59])(automation, 0) < 0 // AutoSetFocus
                || (execute && value is null && ((delegate* unmanaged<void*, int, int>)methods[63])(automation, 500) < 0) // TransactionTimeout (ms)
                || ((delegate* unmanaged<void*, nint, void**, int>)methods[6])(automation, hwnd, &root) < 0
                || ((delegate* unmanaged<void*, void**, int>)methods[16])(automation, &walker) < 0)
                return Result.Unavailable;
            var budget = 512;
            return FindControl(walker, root, point, value, execute, 0, ref budget);
        }
        finally
        {
            ReleaseControl(walker);
            ReleaseControl(root);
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

    private static Result FindControl(void* walker, void* element, (int X, int Y) point, string? value, bool execute, int depth, ref int budget)
    {
        var methods = *(void***)element;
        if (depth > 0)
        {
            Rect bounds;
            if (((delegate* unmanaged<void*, Rect*, int>)methods[43])(element, &bounds) < 0
                || point.X < bounds.Left || point.X >= bounds.Right || point.Y < bounds.Top || point.Y >= bounds.Bottom)
                return Result.Unavailable;
            int kind, enabled;
            if (((delegate* unmanaged<void*, int*, int>)methods[21])(element, &kind) < 0
                || ((delegate* unmanaged<void*, int*, int>)methods[28])(element, &enabled) < 0 || enabled == 0)
                return Result.Unavailable;
            // UIA_EditControlTypeId, Button, Hyperlink, MenuItem, CheckBox, RadioButton.
            if (value is not null && kind == 50004)
                return Pattern(element, 10002, new Guid("a94cd8b1-0844-4cd6-9d2d-640537ab39e9"), value, execute);
            if (value is null)
            {
                if (kind is 50000 or 50005 or 50011)
                    return Pattern(element, 10000, new Guid("fb377fbe-8ea6-46d5-9c73-6499642d3059"), null, execute);
                if (kind == 50002)
                    return Pattern(element, 10015, new Guid("94cf8058-9b8d-4ab9-8bfd-4cd0a33c8c70"), null, execute);
                if (kind == 50013)
                    return Pattern(element, 10010, new Guid("a8efa66a-0fda-421a-9194-38021f3578ea"), null, execute);
            }
        }
        if (depth >= 32 || budget <= 0)
            return Result.Unavailable;
        var walk = *(void***)walker;
        void* child = null;
        if (((delegate* unmanaged<void*, void*, void**, int>)walk[4])(walker, element, &child) < 0)
            return Result.Unavailable;
        while (child != null)
        {
            void* next = null;
            try
            {
                budget--;
                var result = FindControl(walker, child, point, value, execute, depth + 1, ref budget);
                if (result != Result.Unavailable || budget <= 0)
                    return result;
                if (((delegate* unmanaged<void*, void*, void**, int>)walk[6])(walker, child, &next) < 0)
                    return Result.Unavailable;
            }
            finally { ReleaseControl(child); }
            child = next;
        }
        return Result.Unavailable;
    }

    private static Result Pattern(void* element, int id, Guid iid, string? value, bool execute)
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
                // Invoke, Toggle and Select each occupy slot 3 in their pattern.
                return ((delegate* unmanaged<void*, int>)operations[3])(pattern) switch
                {
                    >= 0 => Result.Sent,
                    unchecked((int)0x80131505) or unchecked((int)0x800705B4) => Result.SentWithoutReply, // UIA_E_TIMEOUT, ERROR_TIMEOUT
                    _ => Result.Failed,
                };
            }
            int password, readOnly;
            if (((delegate* unmanaged<void*, int*, int>)methods[35])(element, &password) < 0 || password != 0
                || ((delegate* unmanaged<void*, int*, int>)operations[5])(pattern, &readOnly) < 0 || readOnly != 0)
                return Result.Unavailable;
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
