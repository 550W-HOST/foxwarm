using System.Runtime.InteropServices;
using CoreGraphics;
using Foundation;
using Foxwarm.DesktopControl;

namespace Foxwarm.MacShell;

// ScreenCaptureKit identifies a window by number, Accessibility by an element. Only
// use an unambiguous match in the owning app. Raising it is a request: the caller
// still checks the actual front window number and pointer hit before injecting input.
internal static class MacWindowAccess
{
    private const string Accessibility = "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices";
    private const string Core = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";

    // AppKit can keep a closed window alive and ScreenCaptureKit can still
    // capture it. A minimized window or one on another desktop still has a Space.
    // Resolve the optional private API at runtime; unknown membership keeps the window.
    private delegate int MainConnection();
    private delegate nint CopySpaces(int connection, int mask, nint windows);
    private static readonly (MainConnection Main, CopySpaces Copy)? Spaces = LoadSpaces();

    private static (MainConnection, CopySpaces)? LoadSpaces()
    {
        if (!NativeLibrary.TryLoad("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", out var library)
            || !NativeLibrary.TryGetExport(library, "CGSMainConnectionID", out var main)
            || !NativeLibrary.TryGetExport(library, "CGSCopySpacesForWindows", out var copy))
            return null;
        return (Marshal.GetDelegateForFunctionPointer<MainConnection>(main), Marshal.GetDelegateForFunctionPointer<CopySpaces>(copy));
    }

    internal static bool HasNoSpace(uint id)
    {
        const int AllSpaces = 7;
        if (Spaces is not { } api)
            return false;
        var connection = api.Main();
        if (connection <= 0)
            return false;
        using var number = NSNumber.FromUInt32(id);
        using var windows = NSArray.FromNSObjects(number);
        using var spaces = new Reference(api.Copy(connection, AllSpaces, windows.Handle));
        return spaces.Value != 0 && CFArrayGetCount(spaces.Value) == 0;
    }

    // Maximized documents can have identical bounds. Prefer their Quartz numbers
    // when Accessibility exposes them, falling back to a unique geometry match.
    private delegate int GetWindowNumber(nint element, out uint number);
    private static readonly GetWindowNumber? WindowNumber =
        NativeLibrary.TryLoad(Accessibility, out var accessibility)
        && NativeLibrary.TryGetExport(accessibility, "_AXUIElementGetWindow", out var getWindow)
            ? Marshal.GetDelegateForFunctionPointer<GetWindowNumber>(getWindow)
            : null;

    private static uint? Number(nint element) =>
        WindowNumber is { } get && get(element, out var number) == 0 && number != 0 ? number : null;

    internal static bool IsFocused(DesktopWindow window)
    {
        using var app = new Reference(AXUIElementCreateApplication(window.ProcessId));
        if (app.Value == 0)
            return false;
        AXUIElementSetMessagingTimeout(app.Value, 0.25f);
        using var focused = app.Attribute("AXFocusedWindow");
        if (focused.Value == 0)
            return false;
        if (Number(focused.Value) is { } number)
            return number == window.Handle;
        using var target = Find(window);
        return target.Value != 0 && CFEqual(target.Value, focused.Value);
    }

    internal static bool HasSheet(DesktopWindow window)
    {
        using var element = Find(window);
        using var sheets = element.Attribute("AXSheets");
        if (sheets.Value != 0 && CFArrayGetCount(sheets.Value) > 0)
            return true;
        using var children = element.Attribute("AXChildren");
        if (children.Value == 0)
            return false;
        var count = CFArrayGetCount(children.Value);
        for (nint i = 0; i < count; i++)
        {
            var child = new Reference(CFArrayGetValueAtIndex(children.Value, i));
            using var role = child.Attribute("AXRole");
            if (role.Text == "AXSheet")
                return true;
        }
        return false;
    }

    internal static bool? Minimized(DesktopWindow window)
    {
        using var element = Find(window);
        using var minimized = element.Attribute("AXMinimized");
        return minimized.Value == 0 ? null : CFBooleanGetValue(minimized.Value);
    }

    internal static void Raise(DesktopWindow window)
    {
        using var app = new Reference(AXUIElementCreateApplication(window.ProcessId));
        if (app.Value != 0)
        {
            AXUIElementSetMessagingTimeout(app.Value, 0.25f);
            using var frontmost = new NSString("AXFrontmost");
            using var yes = NSNumber.FromBoolean(true);
            AXUIElementSetAttributeValue(app.Value, frontmost.Handle, yes.Handle);
        }
        using var element = Find(window);
        if (element.Value == 0)
            return;
        using var action = new NSString("AXRaise");
        AXUIElementPerformAction(element.Value, action.Handle);
    }

    private static Reference Find(DesktopWindow window)
    {
        using var app = new Reference(AXUIElementCreateApplication(window.ProcessId));
        if (app.Value == 0)
            return default;
        AXUIElementSetMessagingTimeout(app.Value, 0.25f);
        using var windows = app.Attribute("AXWindows");
        if (windows.Value == 0)
            return default;
        var count = CFArrayGetCount(windows.Value);
        nint match = 0;
        var ambiguous = false;
        for (nint i = 0; i < count; i++)
        {
            using var item = new Reference(CFRetain(CFArrayGetValueAtIndex(windows.Value, i)));
            if (Number(item.Value) is { } number)
            {
                if (number == window.Handle)
                    return new Reference(CFRetain(item.Value));
                continue;
            }
            using var position = item.Attribute("AXPosition");
            using var size = item.Attribute("AXSize");
            if (position.Value == 0 || size.Value == 0 || !GetPosition(position.Value, 1, out var point) || !GetSize(size.Value, 2, out var extent)
                || (int)point.X != window.Left || (int)point.Y != window.Top || (int)extent.Width != window.Width || (int)extent.Height != window.Height)
                continue;
            ambiguous |= match != 0;
            match = item.Value;
        }
        return match == 0 || ambiguous ? default : new Reference(CFRetain(match));
    }

    private readonly record struct Reference(nint Value) : IDisposable
    {
        internal string? Text => Value == 0 ? null : NSString.FromHandle(Value);

        internal Reference Attribute(string name)
        {
            if (Value == 0)
                return default;
            using var attribute = new NSString(name);
            return AXUIElementCopyAttributeValue(Value, attribute.Handle, out var value) == 0 ? new Reference(value) : default;
        }

        public void Dispose()
        {
            if (Value != 0)
                CFRelease(Value);
        }
    }

    [DllImport(Accessibility)]
    private static extern nint AXUIElementCreateApplication(int pid);
    [DllImport(Accessibility)]
    private static extern int AXUIElementSetMessagingTimeout(nint element, float timeout);
    [DllImport(Accessibility)]
    private static extern int AXUIElementCopyAttributeValue(nint element, nint name, out nint value);
    [DllImport(Accessibility)]
    private static extern int AXUIElementSetAttributeValue(nint element, nint name, nint value);
    [DllImport(Accessibility)]
    private static extern int AXUIElementPerformAction(nint element, nint action);
    [DllImport(Accessibility, EntryPoint = "AXValueGetValue")]
    [return: MarshalAs(UnmanagedType.I1)]
    private static extern bool GetPosition(nint value, int type, out CGPoint result);
    [DllImport(Accessibility, EntryPoint = "AXValueGetValue")]
    [return: MarshalAs(UnmanagedType.I1)]
    private static extern bool GetSize(nint value, int type, out CGSize result);
    [DllImport(Core)]
    private static extern nint CFArrayGetCount(nint array);
    [DllImport(Core)]
    private static extern nint CFArrayGetValueAtIndex(nint array, nint index);
    [DllImport(Core)]
    [return: MarshalAs(UnmanagedType.I1)]
    private static extern bool CFBooleanGetValue(nint value);
    [DllImport(Core)]
    [return: MarshalAs(UnmanagedType.I1)]
    private static extern bool CFEqual(nint left, nint right);
    [DllImport(Core)]
    private static extern nint CFRetain(nint value);
    [DllImport(Core)]
    private static extern void CFRelease(nint value);
}
