using System.Runtime.InteropServices;
using AppKit;
using CoreGraphics;
using Foxwarm.DesktopControl;

namespace Foxwarm.MacShell;

// One instance per desktop, called through the shared input lane. Quartz needs the flags
// on each event, the drag button on moves and the click number on both down and up.
internal sealed class MacInput
{
    internal readonly record struct Key(ushort Code, CGEventFlags Flags = 0);

    // Virtual key codes from HIToolbox/Events.h. Printable keys are layout-dependent.
    private static readonly Dictionary<string, Key> Named = new(StringComparer.Ordinal)
    {
        ["win"] = new(0x37, CGEventFlags.Command), ["alt"] = new(0x3A, CGEventFlags.Alternate),
        ["ctrl"] = new(0x3B, CGEventFlags.Control), ["shift"] = new(0x38, CGEventFlags.Shift),
        ["enter"] = new(0x24), ["tab"] = new(0x30), ["space"] = new(0x31),
        ["backspace"] = new(0x33), ["escape"] = new(0x35), ["capslock"] = new(0x39),
        ["home"] = new(0x73), ["end"] = new(0x77), ["delete"] = new(0x75),
        ["pageup"] = new(0x74), ["pagedown"] = new(0x79), ["left"] = new(0x7B),
        ["right"] = new(0x7C), ["down"] = new(0x7D), ["up"] = new(0x7E),
        ["f1"] = new(0x7A), ["f2"] = new(0x78), ["f3"] = new(0x63), ["f4"] = new(0x76),
        ["f5"] = new(0x60), ["f6"] = new(0x61), ["f7"] = new(0x62), ["f8"] = new(0x64),
        ["f9"] = new(0x65), ["f10"] = new(0x6D), ["f11"] = new(0x67), ["f12"] = new(0x6F),
        ["f13"] = new(0x69), ["f14"] = new(0x6B), ["f15"] = new(0x71), ["f16"] = new(0x6A),
        ["f17"] = new(0x40), ["f18"] = new(0x4F), ["f19"] = new(0x50), ["f20"] = new(0x5A),
    };

    private readonly Dictionary<string, Key> pressed = new();
    private CGEventFlags modifiers;
    private CGMouseButton? held;
    private CGPoint position;

    internal bool Send(DesktopInput input)
    {
        // CGEventPost has no result. Check trust again during long groups, still processing
        // releases below to reset our own modifier and drag state if access was revoked.
        var trusted = MacDesktop.AXIsProcessTrusted();
        if (!trusted && input.Kind is not (DesktopInputKind.KeyUp or DesktopInputKind.ButtonUp))
            return false;
        switch (input.Kind)
        {
            case DesktopInputKind.Move:
                position = new CGPoint(input.X, input.Y);
                var movement = held switch
                {
                    CGMouseButton.Left => CGEventType.LeftMouseDragged,
                    CGMouseButton.Right => CGEventType.RightMouseDragged,
                    CGMouseButton.Center => CGEventType.OtherMouseDragged,
                    _ => CGEventType.MouseMoved,
                };
                using (var move = new CGEvent(null, movement, position, held ?? CGMouseButton.Left))
                    Post(move);
                break;
            case DesktopInputKind.ButtonDown or DesktopInputKind.ButtonUp:
                var down = input.Kind == DesktopInputKind.ButtonDown;
                var (button, type) = input.Button switch
                {
                    DesktopButton.Left => (CGMouseButton.Left, down ? CGEventType.LeftMouseDown : CGEventType.LeftMouseUp),
                    DesktopButton.Right => (CGMouseButton.Right, down ? CGEventType.RightMouseDown : CGEventType.RightMouseUp),
                    _ => (CGMouseButton.Center, down ? CGEventType.OtherMouseDown : CGEventType.OtherMouseUp),
                };
                held = down ? button : null;
                if (!trusted)
                    return false;
                using (var click = new CGEvent(null, type, position, button) { MouseEventClickState = input.ClickCount })
                    Post(click);
                break;
            case DesktopInputKind.Wheel:
                // Quartz axis 2 is positive to the left; the shared plan is positive right.
                using (var wheel = new CGEvent(null, CGScrollEventUnit.Line, input.Horizontal ? [0, -input.Notches] : [input.Notches]))
                {
                    wheel.Location = position;
                    Post(wheel);
                }
                break;
            case DesktopInputKind.KeyDown or DesktopInputKind.KeyUp:
                var press = input.Kind == DesktopInputKind.KeyDown;
                Key key;
                if (press)
                {
                    if (Resolve(input.Key) is not { } resolved)
                        return false;
                    pressed[input.Key] = key = resolved;
                }
                else if (!pressed.Remove(input.Key, out key))
                    return true;
                var modifier = DesktopKeys.IsModifier(input.Key);
                if (modifier)
                    modifiers = press ? modifiers | key.Flags : modifiers & ~key.Flags;
                if (!trusted)
                    return false;
                using (var transition = new CGEvent(null, key.Code, press))
                    Post(transition, modifier ? 0 : key.Flags);
                break;
            case DesktopInputKind.Text:
                foreach (var isDown in new[] { true, false })
                {
                    using var text = new CGEvent(null, 0, isDown);
                    text.SetUnicodeString(input.Text);
                    Post(text);
                }
                break;
            default:
                return false;
        }
        return true;
    }

    private void Post(CGEvent value, CGEventFlags extra = 0)
    {
        value.Flags = modifiers | extra;
        CGEvent.Post(value, CGEventTapLocation.HID);
    }

    internal static Key? Resolve(string key)
    {
        if (Named.TryGetValue(key, out var named))
            return named;
        if (key.Length != 1)
            return null;
        // Text Input Sources must run on the main thread. Look up the current layout both
        // for validation and at key-down; key-up always releases that same physical key.
        Key? result = null;
        NSApplication.SharedApplication.InvokeOnMainThread(() => result = Character(key[0]));
        return result;
    }

    private static Key? Character(char character)
    {
        var source = TISCopyCurrentKeyboardLayoutInputSource();
        if (source == 0)
            return null;
        try
        {
            var layout = TISGetInputSourceProperty(source, LayoutData);
            if (layout == 0)
                return null;
            var bytes = CFDataGetBytePtr(layout);
            var keyboard = LMGetKbdType();
            Key? keypad = null;
            // UCKeyTranslate uses the high byte of the Carbon modifier word: shift=2, option=8.
            foreach (uint state in new uint[] { 0, 2, 8, 10 })
                for (ushort code = 0; code < 128; code++)
                {
                    uint dead = 0;
                    if (UCKeyTranslate(bytes, code, 0, state, keyboard, 0, ref dead, 1, out var length, out var unit) != 0
                        || dead != 0 || length != 1 || unit != character)
                        continue;
                    var key = new Key(code, ((state & 2) != 0 ? CGEventFlags.Shift : 0)
                        | ((state & 8) != 0 ? CGEventFlags.Alternate : 0));
                    // Prefer main-keyboard shortcuts (e.g. Shift+8 for * on US) to keypad equivalents.
                    if (code is >= 0x41 and <= 0x5C or 0x5F)
                        keypad ??= key;
                    else
                        return key;
                }
            return keypad;
        }
        finally
        {
            CFRelease(source);
        }
    }

    private const string Carbon = "/System/Library/Frameworks/Carbon.framework/Carbon";
    private const string CoreFoundation = "/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation";
    private static readonly nint LayoutData = Marshal.ReadIntPtr(NativeLibrary.GetExport(NativeLibrary.Load(Carbon), "kTISPropertyUnicodeKeyLayoutData"));

    [DllImport(Carbon)]
    private static extern nint TISCopyCurrentKeyboardLayoutInputSource();
    [DllImport(Carbon)]
    private static extern nint TISGetInputSourceProperty(nint source, nint property);
    [DllImport(Carbon)]
    private static extern byte LMGetKbdType();
    [DllImport(Carbon)]
    private static extern int UCKeyTranslate(nint layout, ushort key, ushort action, uint modifiers, uint keyboard,
        uint options, ref uint dead, nuint capacity, out nuint length, out ushort unit);
    [DllImport(CoreFoundation)]
    private static extern nint CFDataGetBytePtr(nint data);
    [DllImport(CoreFoundation)]
    private static extern void CFRelease(nint value);
}
