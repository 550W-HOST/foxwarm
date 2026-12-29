using System.Runtime.InteropServices;
using CoreGraphics;
using Foundation;
using Foxwarm.DesktopControl;
using Result = Foxwarm.DesktopControl.DesktopControlResult;

namespace Foxwarm.MacShell;

// ScreenCaptureKit identifies a window by number, Accessibility by an element. Only
// use an unambiguous match in the owning app. Raising it is a request: the caller
// still checks the actual front window number and pointer hit before injecting input.
internal static class MacWindowAccess
{
    private const string Accessibility = "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices";
    private const string Core = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";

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

    internal static Result Control(DesktopWindow window, (int X, int Y) point, string? value, bool execute)
    {
        using var root = Find(window);
        if (root.Value == 0)
            return Result.Unavailable;
        using var app = new Reference(AXUIElementCreateApplication(window.ProcessId));
        if (app.Value == 0 || AXUIElementCopyElementAtPosition(app.Value, point.X, point.Y, out var hit) != 0 || hit == 0)
            return Result.Unavailable;
        using var element = new Reference(hit);
        // An application hit can come from another document in the same process.
        using var owner = element.Attribute("AXWindow");
        if (owner.Value == 0 || !CFEqual(owner.Value, root.Value))
            return Result.Unavailable;
        return HitControl(element, value, execute, 0);
    }

    private static Result HitControl(Reference element, string? value, bool execute, int depth)
    {
        using var role = element.Attribute("AXRole");
        if (value is null && role.Text is "AXButton" or "AXLink")
        {
            using var expanded = element.Attribute("AXExpanded");
            using var popup = element.Attribute("AXHasPopup");
            if (expanded.Value != 0 || popup.Value != 0)
                return Result.Unavailable;
            return Press(element, execute);
        }
        if (value is not null && role.Text is "AXTextField" or "AXTextArea")
        {
            if (role.Text != "AXTextArea" && (value.Contains('\n') || value.Contains('\r')))
                return Result.SingleLine;
            return Write(element, value, execute);
        }
        if (depth >= 32 || role.Text is "AXWindow" or "AXApplication" or "AXRadioButton" or "AXCheckBox"
            or "AXMenuItem" or "AXComboBox" or "AXPopUpButton" or "AXMenuButton")
            return Result.Unavailable;
        using var parent = element.Attribute("AXParent");
        return parent.Value == 0 ? Result.Unavailable : HitControl(parent, value, execute, depth + 1);
    }

    private static Result Press(Reference element, bool execute)
    {
        using var enabled = element.Attribute("AXEnabled");
        if (enabled.Value != 0 && !CFBooleanGetValue(enabled.Value))
            return Result.Unavailable;
        if (AXUIElementCopyActionNames(element.Value, out var actions) != 0 || actions == 0)
            return Result.Unavailable;
        using var names = new Reference(actions);
        using var press = new NSString("AXPress");
        var count = CFArrayGetCount(actions);
        for (nint i = 0; i < count; i++)
        {
            if (!CFEqual(CFArrayGetValueAtIndex(actions, i), press.Handle))
                continue;
            if (!execute)
                return Result.Available;
            AXUIElementSetMessagingTimeout(element.Value, 2f);
            return AXUIElementPerformAction(element.Value, press.Handle) switch
            {
                0 => Result.Sent,
                -25204 => Result.SentWithoutReply, // kAXErrorCannotComplete
                _ => Result.Failed,
            };
        }
        return Result.Unavailable;
    }

    private static Result Write(Reference element, string value, bool execute)
    {
        using var subrole = element.Attribute("AXSubrole");
        using var enabled = element.Attribute("AXEnabled");
        using var key = new NSString("AXValue");
        if (subrole.Text == "AXSecureTextField" || (enabled.Value != 0 && !CFBooleanGetValue(enabled.Value))
            || AXUIElementIsAttributeSettable(element.Value, key.Handle, out var writable) != 0 || writable == 0)
            return Result.Unavailable;
        if (!execute)
            return Result.Available;
        using var replacement = new NSString(value);
        if (AXUIElementSetAttributeValue(element.Value, key.Handle, replacement.Handle) != 0)
            return Result.Failed;
        using var read = element.Attribute("AXValue");
        return read.Value != 0 && CFEqual(read.Value, replacement.Handle) ? Result.Verified : Result.Sent;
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
        for (nint i = 0; i < count; i++)
        {
            using var item = new Reference(CFRetain(CFArrayGetValueAtIndex(windows.Value, i)));
            using var position = item.Attribute("AXPosition");
            using var size = item.Attribute("AXSize");
            if (position.Value == 0 || size.Value == 0 || !GetPosition(position.Value, 1, out var point) || !GetSize(size.Value, 2, out var extent)
                || (int)point.X != window.Left || (int)point.Y != window.Top || (int)extent.Width != window.Width || (int)extent.Height != window.Height)
                continue;
            if (match != 0)
                return default;
            match = item.Value;
        }
        return match == 0 ? default : new Reference(CFRetain(match));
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
    private static extern int AXUIElementCopyElementAtPosition(nint application, float x, float y, out nint element);
    [DllImport(Accessibility)]
    private static extern int AXUIElementSetMessagingTimeout(nint element, float timeout);
    [DllImport(Accessibility)]
    private static extern int AXUIElementCopyAttributeValue(nint element, nint name, out nint value);
    [DllImport(Accessibility)]
    private static extern int AXUIElementSetAttributeValue(nint element, nint name, nint value);
    [DllImport(Accessibility)]
    private static extern int AXUIElementCopyActionNames(nint element, out nint names);
    [DllImport(Accessibility)]
    private static extern int AXUIElementIsAttributeSettable(nint element, nint name, out byte writable);
    [DllImport(Core)]
    [return: MarshalAs(UnmanagedType.I1)]
    private static extern bool CFEqual(nint first, nint second);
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
    private static extern nint CFRetain(nint value);
    [DllImport(Core)]
    private static extern void CFRelease(nint value);
}
