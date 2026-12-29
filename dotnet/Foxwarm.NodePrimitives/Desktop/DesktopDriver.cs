namespace Foxwarm.DesktopControl;

// Why the desktop can't be used right now. The tools report these states; nothing is
// revoked around them, and the next call checks again.
internal enum DesktopUnavailable
{
    None,
    // The person turned desktop control off in the app's menu.
    Off,
    // No interactive desktop: a service session (session 0) or no window station to draw on.
    NoInteractiveDesktop,
    // The user's session is disconnected (for example a disconnected remote session).
    Disconnected,
    Locked,
    // Windows shows a secure screen, such as a UAC prompt or the sign-in screen.
    SecureDesktop,
    ScreenRecordingRequired,
    AccessibilityRequired,
    ScreenRecordingAndAccessibilityRequired,
}

internal enum DesktopButton
{
    Left,
    Right,
    Middle,
}

internal enum DesktopInputKind
{
    Move,
    ButtonDown,
    ButtonUp,
    // Wheel notches; positive is up (vertical) or right (horizontal).
    Wheel,
    KeyDown,
    KeyUp,
    // Literal text, a few UTF-16 units that never split a surrogate pair.
    Text,
}

// One low-level input event in screen coordinates. Keys are canonical names from
// DesktopKeys that the driver accepted in validation.
internal readonly record struct DesktopInput(DesktopInputKind Kind)
{
    internal int X { get; init; }
    internal int Y { get; init; }
    internal DesktopButton Button { get; init; }
    // macOS needs the second click identified on both transitions.
    internal int ClickCount { get; init; } = 1;
    internal int Notches { get; init; }
    internal bool Horizontal { get; init; }
    internal string Key { get; init; } = "";
    internal string Text { get; init; } = "";

    internal static DesktopInput MoveTo(int x, int y) => new(DesktopInputKind.Move) { X = x, Y = y };

    internal static DesktopInput Down(DesktopButton button) => new(DesktopInputKind.ButtonDown) { Button = button };

    internal static DesktopInput Up(DesktopButton button) => new(DesktopInputKind.ButtonUp) { Button = button };

    internal static DesktopInput Wheel(int notches, bool horizontal) =>
        new(DesktopInputKind.Wheel) { Notches = notches, Horizontal = horizontal };

    internal static DesktopInput KeyDown(string key) => new(DesktopInputKind.KeyDown) { Key = key };

    internal static DesktopInput KeyUp(string key) => new(DesktopInputKind.KeyUp) { Key = key };

    internal static DesktopInput Type(string text) => new(DesktopInputKind.Text) { Text = text };
}

// A captured, scaled and encoded screenshot.
internal sealed record DesktopImage(byte[] Data, string MimeType, int Width, int Height, bool Foreground = false);

internal enum DesktopControlResult { Unavailable, Available, SingleLine, Sent, SentWithoutReply, Verified, Failed }

// The platform half of the desktop tools: OS state, displays, capture and input injection.
// The shared DesktopTools owns validation, frames, serialization and cancellation, and calls
// the driver from one call at a time.
internal interface IDesktopDriver
{
    // "windows" or "macos".
    string Platform { get; }

    DesktopOverlay Overlay { get; }

    // The current state of the user's desktop; None when capture and input can work.
    DesktopUnavailable Check();

    IReadOnlyList<DesktopMonitor> Monitors();

    Task<IReadOnlyList<DesktopWindow>> Windows();

    // A temporarily hidden or untitled window can still own a local grant.
    bool IsOpen(DesktopWindow window);

    bool BlockedByDialog(DesktopWindow window) => false;

    Task<DesktopImage> CaptureWindow(DesktopWindow window, int width, int height, int maxBytes, CancellationToken token);

    // Ask the OS to bring the target to the front. Verify the actual result independently,
    // including before each input and at the pointer's destination for mouse input.
    Task Activate(DesktopWindow window, CancellationToken token);

    bool IsForeground(DesktopWindow window, (int X, int Y)? point);

    // Resolve within the named window, even if covered. Null means a plain click.
    // An unsuccessful execution must never be retried as physical input.
    DesktopControlResult Control(DesktopWindow window, (int X, int Y) point, string? value, bool execute) =>
        DesktopControlResult.Unavailable;

    // The cursor in screen coordinates, if known.
    (int X, int Y)? Cursor();

    // Whether a canonical key name can be pressed on this platform and keyboard layout.
    bool CanPress(string key);

    // Captures the display, scaled to width × height, encoded within maxBytes.
    Task<DesktopImage> Capture(DesktopMonitor monitor, int width, int height, int maxBytes);

    // Injects one event. False when the OS refused it (on Windows, a window running with
    // higher privileges or a secure screen in front).
    bool Send(DesktopInput input);
}
