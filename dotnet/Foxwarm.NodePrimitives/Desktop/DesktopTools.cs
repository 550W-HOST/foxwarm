using System.Text.Json.Nodes;
using Foxwarm.Nodes;

namespace Foxwarm.DesktopControl;

// Connections share the desktop and serialize input, but each has its own grants,
// cancellation and screenshot frames. A group is validated before its first input.
internal sealed partial class DesktopTools : INodeHostTools
{
    internal const int MaxDelay = 1000;
    internal const int MaxImageBytes = 2 * 1024 * 1024;
    // Screenshots whose frames stay usable; older ones must be taken again.
    internal const int KeptFrames = 8;
    // Pause after each action so the application can react before the next one.
    internal const int Settle = 50;

    private readonly IDesktopDriver driver;
    private readonly SemaphoreSlim lane;
    private readonly object gate = new();
    private readonly LinkedList<DesktopFrame> frames = new();
    private DesktopAccess access;
    private CancellationTokenSource lifetime = new();

    internal DesktopTools(IDesktopDriver driver, DesktopAccess? initial = null) : this(driver, new SemaphoreSlim(1, 1), initial) { }

    private DesktopTools(IDesktopDriver driver, SemaphoreSlim lane, DesktopAccess? initial)
    {
        access = initial ?? new(DesktopMode.All);
        this.driver = driver;
        this.lane = lane;
    }

    internal DesktopTools Scope(DesktopAccess? initial = null) => new(driver, lane, initial) { Delay = Delay };

    // Test hook: replaces Task.Delay between input steps.
    internal Func<int, CancellationToken, Task> Delay { get; init; } = Task.Delay;

    internal bool Enabled => Access.Mode != DesktopMode.Off;

    internal DesktopAccess Access
    {
        get { lock (gate) return access; }
    }

    internal Action<DesktopAccess>? SaveAccess { get; set; }

    internal void ChangeAccess(Func<DesktopAccess, DesktopAccess> change)
    {
        CancellationTokenSource? stopped = null;
        bool clear;
        lock (gate)
        {
            var next = change(access);
            if (next == access)
                return;
            clear = access.Mode == DesktopMode.All && next.Mode != DesktopMode.All;
            if (next.Mode != access.Mode || next.Windows.Count < access.Windows.Count || next.Apps.Count < access.Apps.Count)
            {
                stopped = lifetime;
                lifetime = new();
                frames.Clear();
            }
            access = next;
        }
        stopped?.Cancel();
        stopped?.Dispose();
        if (clear)
            driver.Overlay.Clear(this);
        SaveAccess?.Invoke(Access);
    }

    internal async Task<IReadOnlyList<DesktopWindow>> Choices(CancellationToken token)
    {
        await lane.WaitAsync(token);
        try
        {
            Ready();
            return await OpenWindows(token);
        }
        finally { lane.Release(); }
    }

    internal DesktopAccess CurrentSharing(IReadOnlyList<DesktopWindow>? windows = null)
    {
        lock (gate)
        {
            if (access.Windows.Count > 0)
                access = access with
                {
                    Windows = access.Windows.Where(driver.IsOpen)
                        .Select(grant => windows?.FirstOrDefault(w => grant.Id == w.Id) ?? grant).ToArray(),
                };
            return access;
        }
    }

    private async Task<IReadOnlyList<DesktopWindow>> OpenWindows(CancellationToken token)
    {
        var windows = await driver.Windows().WaitAsync(token);
        CurrentSharing(windows);
        return windows;
    }

    public JsonArray Definitions() => DesktopToolCopy.Definitions();

    public bool Handles(string tool) =>
        tool is DesktopToolCopy.Status or DesktopToolCopy.Windows or DesktopToolCopy.Screenshot or DesktopToolCopy.Action or DesktopToolCopy.Annotate;

    public async Task<JsonNode> Execute(string tool, JsonObject? args, CancellationToken token)
    {
        args ??= new JsonObject();
        try
        {
            return tool switch
            {
                DesktopToolCopy.Status => Status(),
                DesktopToolCopy.Windows => await Windows(token),
                DesktopToolCopy.Screenshot => await Screenshot(args, token),
                DesktopToolCopy.Action => await Act(args, token),
                DesktopToolCopy.Annotate => await Annotate(args, token),
                _ => throw new HostToolException("unknown_tool", "Unknown desktop tool " + tool),
            };
        }
        catch (DesktopArgumentException error)
        {
            throw new HostToolException("invalid_arguments", error.Message);
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            // Turned off from the menu while the call waited or captured.
            throw AccessChanged();
        }
    }

    private HostToolException AccessChanged() => Enabled
        ? new("desktop_access_changed", "Desktop sharing changed. Check desktop_windows before continuing.")
        : Unavailable(DesktopUnavailable.Off);

    private void EntireDesktop()
    {
        if (Access.Mode != DesktopMode.All)
            throw new HostToolException("window_required", "Only selected windows are shared. Use desktop_windows and capture a shared window.");
    }

    private const string NoDisplay = "No display is available on this computer.";

    private JsonObject Status()
    {
        var current = Access;
        var enabled = current.Mode != DesktopMode.Off;
        var result = new JsonObject { ["platform"] = driver.Platform, ["enabled"] = enabled, ["mode"] = current.ModeName };
        var state = enabled ? driver.Check() : DesktopUnavailable.Off;
        IReadOnlyList<DesktopDisplay> displays = state == DesktopUnavailable.Off ? [] : DesktopDisplays.Assign(driver.Monitors());
        // Without a display nothing can be captured: not ready, as the screenshot reports.
        var noDisplay = state == DesktopUnavailable.None && displays.Count == 0;
        result["ready"] = state == DesktopUnavailable.None && !noDisplay;
        if (state != DesktopUnavailable.None)
        {
            result["reason"] = Reason(state);
            result["message"] = Message(state);
        }
        else if (noDisplay)
        {
            result["reason"] = Reason(DesktopUnavailable.NoInteractiveDesktop);
            result["message"] = NoDisplay;
        }
        if (current.Mode == DesktopMode.All)
            result["displays"] = new JsonArray(
                displays
                    .Select(display => (JsonNode)new JsonObject
                    {
                        ["id"] = display.Id,
                        ["primary"] = display.Primary,
                        ["left"] = display.Left,
                        ["top"] = display.Top,
                        ["width"] = display.Width,
                        ["height"] = display.Height,
                    })
                    .ToArray()
            );
        return result;
    }

    private async Task<JsonObject> Windows(CancellationToken token)
    {
        using var call = Call(token);
        await lane.WaitAsync(call.Token);
        try
        {
            Ready();
            var windows = await OpenWindows(call.Token);
            var allowed = Access;
            var entries = new JsonArray();
            foreach (var window in windows.Where(allowed.Allows))
            {
                entries.Add((JsonNode)WindowInfo(window));
            }
            return new JsonObject { ["windows"] = entries };
        }
        finally
        {
            lane.Release();
        }
    }

    private async Task<DesktopWindow> Window(string id, CancellationToken token, DesktopWindow? previous = null)
    {
        var windows = await OpenWindows(token);
        var window = windows.FirstOrDefault(item => item.Id == id && Access.Allows(item))
            ?? throw new HostToolException("window_unavailable", "This window is closed or outside the shared windows. Check desktop_windows.");
        if (window.Minimized == true)
            throw new HostToolException("window_minimized", "Restore this window before taking a screenshot or sending input.");
        if (previous is not null && (previous.Width != window.Width || previous.Height != window.Height || previous.Scale != window.Scale))
            throw new HostToolException("window_changed", "The window size or scale changed. Take a new screenshot.");
        return window;
    }

    private async Task<JsonObject> Screenshot(JsonObject args, CancellationToken token)
    {
        string? requested = null;
        if (args["display"] is { } displayValue && (displayValue is not JsonValue text || !text.TryGetValue(out requested) || requested.Length == 0))
            throw new DesktopArgumentException("display must be a display ID such as d1.");
        string? windowId = null;
        if (args.ContainsKey("window"))
        {
            if (args["display"] is not null)
                throw new DesktopArgumentException("Specify either window or display, not both.");
            if (args["window"] is not JsonValue id || !id.TryGetValue(out windowId) || string.IsNullOrWhiteSpace(windowId))
                throw new DesktopArgumentException("window must be a window ID from desktop_windows.");
        }
        var delay = 0;
        if (args["delayMs"] is { } delayValue && (!DesktopActions.Integer(delayValue, out delay) || delay < 0 || delay > MaxDelay))
            throw new DesktopArgumentException("delayMs must be an integer from 0 to " + MaxDelay + ".");
        using var call = Call(token);
        await lane.WaitAsync(call.Token);
        try
        {
            if (delay > 0)
                await Delay(delay, call.Token);
            Ready();
            DesktopTarget target;
            DesktopImage image;
            if (windowId is not null)
            {
                var window = await Window(windowId, call.Token);
                var (width, height) = DesktopImageSize.For(window.Width, window.Height);
                image = await driver.CaptureWindow(window, width, height, MaxImageBytes, call.Token).WaitAsync(call.Token);
                target = await Window(windowId, call.Token, window);
            }
            else
            {
                EntireDesktop();
                var displays = DesktopDisplays.Assign(driver.Monitors());
                if (displays.Count == 0)
                    throw new HostToolException("desktop_unavailable", NoDisplay);
                var display = requested is null
                    ? displays[0]
                    : displays.FirstOrDefault(candidate => candidate.Id == requested)
                        ?? throw new DesktopArgumentException(
                            "display '" + requested + "' doesn't exist; displays are " + string.Join(", ", displays.Select(candidate => candidate.Id)) + "."
                        );
                var (width, height) = DesktopImageSize.For(display.Width, display.Height);
                image = await driver.Capture(display.Monitor, width, height, MaxImageBytes).WaitAsync(call.Token);
                target = display;
            }
            call.Token.ThrowIfCancellationRequested();
            var frame = Remember(target, image.Width, image.Height, call.Token);
            var kind = target is DesktopWindow ? "window" : "display";
            var result = new JsonObject
            {
                ["output"] = "[Screenshot " + frame.Id + " of " + kind + " " + target.Id + ", " + image.Width + "×" + image.Height + "]",
                ["frame"] = frame.Id,
                [kind] = target.Id,
                ["width"] = image.Width,
                ["height"] = image.Height,
            };
            if (target is DesktopDisplay && driver.Cursor() is { } cursor && frame.ToImage(cursor.X, cursor.Y) is { } pointer)
                result["cursor"] = new JsonObject { ["x"] = pointer.X, ["y"] = pointer.Y };
            if (image.Foreground)
                result["foreground"] = true;
            result["mimeType"] = image.MimeType;
            result["inlineData"] = new JsonObject
            {
                ["mimeType"] = image.MimeType,
                ["data"] = Convert.ToBase64String(image.Data),
            };
            return result;
        }
        finally
        {
            lane.Release();
        }
    }

    private DesktopFrame RequireFrame(JsonObject args)
    {
        if (!Enabled)
            throw Unavailable(DesktopUnavailable.Off);
        var id = args["frame"] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
        if (string.IsNullOrEmpty(id))
            throw new DesktopArgumentException("frame is required: the frame of a desktop_screenshot result.");
        return Find(id)
            ?? throw new HostToolException(
                "frame_expired",
                "Screenshot frame '" + id + "' is unknown or too old. Take a new screenshot and use its frame."
            );
    }

    private void CheckDisplay(DesktopFrame frame)
    {
        if (frame.Target is DesktopDisplay display && !driver.Monitors().Contains(display.Monitor))
            throw new HostToolException(
                "display_changed",
                "The display layout changed since screenshot " + frame.Id + ". Take a new screenshot."
            );
    }

    private async Task<JsonObject> Annotate(JsonObject args, CancellationToken token)
    {
        using var call = Call(token);
        EntireDesktop();
        if (args["marks"] is not JsonArray marks || marks.Count > DesktopAnnotations.MaxMarks)
            throw new DesktopArgumentException("marks must be an array of at most " + DesktopAnnotations.MaxMarks + " marks.");
        var frame = marks.Count == 0 ? null : RequireFrame(args);
        var annotations = frame is null ? null : DesktopAnnotations.Parse(marks, frame);
        await lane.WaitAsync(call.Token);
        try
        {
            if (frame is not null)
            {
                Ready();
                CheckDisplay(frame);
            }
            await driver.Overlay.Replace(this, annotations, call.Token);
            return new JsonObject { ["shown"] = marks.Count };
        }
        finally
        {
            lane.Release();
        }
    }

    private async Task<JsonObject> Act(JsonObject args, CancellationToken token)
    {
        using var call = Call(token);
        var frame = RequireFrame(args);
        var actions = DesktopActions.Parse(args["actions"], frame, driver.CanPress);
        await lane.WaitAsync(call.Token);
        var performed = 0;
        var background = false;
        var verified = true;
        var pressedKeys = new List<string>();
        var pressedButtons = new List<DesktopButton>();
        try
        {
            Ready(input: true);
            CheckDisplay(frame);
            DesktopWindow? window = null;
            if (frame.Target is DesktopWindow original)
            {
                window = await Window(original.Id, call.Token, original);
                frame = frame with { Target = window };
                CheckDialog(window, 0);
                background = CanRunInBackground(window, frame, actions, call.Token);
                if (!background)
                {
                    await driver.Activate(window, call.Token);
                    call.Token.ThrowIfCancellationRequested();
                    if (!driver.IsForeground(window, null))
                        throw new HostToolException("window_activation_failed", "The window could not be brought to the front. No actions were sent.");
                    for (var i = 0; i < actions.Count; i++)
                    {
                        if (actions[i].Type != DesktopActionType.SetValue)
                            continue;
                        call.Token.ThrowIfCancellationRequested();
                        if (Control(window, frame, actions[i], execute: false) != DesktopControlResult.Available)
                            throw NoTextField(i, preflight: true);
                    }
                }
            }
            for (var index = 0; index < actions.Count; index++)
            {
                if (index > 0)
                    await Delay(Settle, call.Token);
                var action = actions[index];
                if (window is not null)
                    CheckDialog(window, index);
                if (window is not null && (background || action.Type == DesktopActionType.SetValue))
                {
                    call.Token.ThrowIfCancellationRequested();
                    if (!background && !driver.IsForeground(window, null))
                        throw new HostToolException("window_not_foreground", "The window lost focus. " + Performed(index));
                    var outcome = Control(window, frame, action, execute: true);
                    if (outcome == DesktopControlResult.Unavailable && action.Type == DesktopActionType.SetValue)
                        throw NoTextField(index);
                    if (outcome == DesktopControlResult.SentWithoutReply)
                    {
                        return new JsonObject
                        {
                            ["frame"] = frame.Id,
                            ["method"] = "background",
                            ["performed"] = index + 1,
                            ["message"] = "The control did not reply after the click. " + Performed(index + 1)
                                + " Take a screenshot to check the result before continuing or retrying.",
                        };
                    }
                    if (outcome is not (DesktopControlResult.Sent or DesktopControlResult.Verified))
                        throw new HostToolException("control_failed", "Could not confirm delivery of actions[" + index + "]. "
                            + Performed(index) + " Take a screenshot before trying again.");
                    verified &= outcome == DesktopControlResult.Verified;
                    performed = index + 1;
                    continue;
                }
                verified = false;
                foreach (var step in DesktopActions.Plan(action, frame))
                {
                    call.Token.ThrowIfCancellationRequested();
                    if (step.Input is not { } input)
                    {
                        await Delay(step.Delay, call.Token);
                        continue;
                    }
                    if (window is not null && !CanSend(window, input))
                        throw new HostToolException(
                            "window_not_foreground",
                            "The window moved, lost focus or is covered at the input point. "
                                + Performed(index) + " Check the window and take a new screenshot."
                        );
                    if (!driver.Send(input))
                    {
                        // A refused key may have been partly inserted, such as the shift a layout
                        // character needs; releasing it again is harmless if it wasn't.
                        if (input.Kind == DesktopInputKind.KeyDown)
                            pressedKeys.Add(input.Key);
                        var state = driver.Check();
                        if (state != DesktopUnavailable.None)
                            throw new HostToolException(Unavailable(state).Code, Message(state) + " " + Performed(index));
                        throw new HostToolException(
                            "input_blocked",
                            "This computer didn't accept the input of actions[" + index + "] (" + TypeName(actions[index]) + "). "
                                + Performed(index)
                                + (driver.Platform == "windows" ? " A window running as administrator may be in front, or a secure screen may be showing." : "")
                                + " Take a screenshot before trying again."
                        );
                    }
                    Track(input, pressedKeys, pressedButtons);
                }
                performed = index + 1;
            }
        }
        catch (OperationCanceledException) when (!token.IsCancellationRequested)
        {
            var error = AccessChanged();
            throw new HostToolException(error.Code, error.Message + " " + Performed(performed));
        }
        finally
        {
            Release(pressedKeys, pressedButtons);
            lane.Release();
        }
        var result = new JsonObject { ["frame"] = frame.Id, ["performed"] = performed };
        if (frame.Target is DesktopWindow)
            result["method"] = background ? "background" : "foreground";
        if (verified)
            result["verified"] = true;
        return result;
    }

    private void CheckDialog(DesktopWindow window, int performed)
    {
        if (driver.BlockedByDialog(window))
            throw new HostToolException("window_blocked_by_dialog", "The window isn't accepting input. A dialog of this app may be blocking it. "
                + "If no dialog is in desktop_windows, take a new screenshot; if it is still blocked, use desktop_request_access to ask the person to share the app. " + Performed(performed));
    }

    private bool CanRunInBackground(DesktopWindow window, DesktopFrame frame, IReadOnlyList<DesktopAction> actions, CancellationToken token)
    {
        foreach (var action in actions)
        {
            token.ThrowIfCancellationRequested();
            if (action.Type != DesktopActionType.SetValue && action is not { Type: DesktopActionType.Click, Button: DesktopButton.Left, Modifiers.Count: 0 })
                return false;
            if (Control(window, frame, action, execute: false) != DesktopControlResult.Available)
                return false;
        }
        return true;
    }

    private DesktopControlResult Control(DesktopWindow window, DesktopFrame frame, DesktopAction action, bool execute)
    {
        var result = driver.Control(window, frame.ToScreen(action.X, action.Y), action.Type == DesktopActionType.SetValue ? action.Text : null, execute);
        if (result == DesktopControlResult.SingleLine)
            throw new HostToolException("invalid_arguments", "This field does not accept line breaks.");
        return result;
    }

    private static HostToolException NoTextField(int index, bool preflight = false) =>
        new("no_text_field", "No editable, non-password field was recognized at actions[" + index + "]. " + Performed(preflight ? 0 : index));

    private bool CanSend(DesktopWindow window, DesktopInput input)
    {
        // A key or button press can itself dismiss a dialog. Always finish the release.
        if (input.Kind is DesktopInputKind.KeyUp or DesktopInputKind.ButtonUp)
            return true;
        // A menu or another app may appear after a pointer move, before the click or wheel.
        // Releases still run in finally if focus changes while a button or key is held.
        if (input.Kind == DesktopInputKind.Move)
            return driver.IsForeground(window, (input.X, input.Y));
        if (input.Kind is DesktopInputKind.ButtonDown or DesktopInputKind.Wheel)
            return driver.Cursor() is { } point && driver.IsForeground(window, point);
        return driver.IsForeground(window, null);
    }

    private static string Performed(int count) =>
        count switch
        {
            0 => "No earlier action was performed.",
            1 => "actions[0] was performed.",
            _ => "actions[0] to actions[" + (count - 1) + "] were performed.",
        };

    private static string TypeName(DesktopAction action) => DesktopActions.TypeNames[(int)action.Type];

    private static void Track(DesktopInput input, List<string> keys, List<DesktopButton> buttons)
    {
        switch (input.Kind)
        {
            case DesktopInputKind.KeyDown:
                keys.Add(input.Key);
                break;
            case DesktopInputKind.KeyUp:
                keys.Remove(input.Key);
                break;
            case DesktopInputKind.ButtonDown:
                buttons.Add(input.Button);
                break;
            case DesktopInputKind.ButtonUp:
                buttons.Remove(input.Button);
                break;
        }
    }

    // Releases what this group still holds, buttons first, keys in reverse order.
    private void Release(List<string> keys, List<DesktopButton> buttons)
    {
        foreach (var button in buttons.AsEnumerable().Reverse())
            TrySend(DesktopInput.Up(button));
        foreach (var key in keys.AsEnumerable().Reverse())
            TrySend(DesktopInput.KeyUp(key));
    }

    private void TrySend(DesktopInput input)
    {
        try
        {
            driver.Send(input);
        }
        catch (Exception) { }
    }

    private void Ready(bool input = false)
    {
        if (!Enabled)
            throw Unavailable(DesktopUnavailable.Off);
        var state = driver.Check();
        if (state != DesktopUnavailable.None && (input || state != DesktopUnavailable.AccessibilityRequired))
            throw Unavailable(state);
    }

    private CancellationTokenSource Call(CancellationToken token)
    {
        lock (gate)
        {
            if (!Enabled)
                throw Unavailable(DesktopUnavailable.Off);
            return CancellationTokenSource.CreateLinkedTokenSource(token, lifetime.Token);
        }
    }

    private DesktopFrame Remember(DesktopTarget target, int width, int height, CancellationToken token)
    {
        lock (gate)
        {
            token.ThrowIfCancellationRequested();
            string id;
            do
                id = "f" + Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(3)).ToLowerInvariant();
            while (frames.Any(frame => frame.Id == id));
            var frame = new DesktopFrame(id, target, width, height);
            frames.AddFirst(frame);
            while (frames.Count > KeptFrames)
                frames.RemoveLast();
            return frame;
        }
    }

    private DesktopFrame? Find(string id)
    {
        lock (gate)
        {
            return frames.FirstOrDefault(frame => frame.Id == id);
        }
    }

    internal static string Reason(DesktopUnavailable state) =>
        state switch
        {
            DesktopUnavailable.Off => "off",
            DesktopUnavailable.NoInteractiveDesktop => "no_interactive_desktop",
            DesktopUnavailable.Disconnected => "disconnected",
            DesktopUnavailable.Locked => "locked",
            DesktopUnavailable.SecureDesktop => "secure_desktop",
            DesktopUnavailable.ScreenRecordingRequired => "screen_recording_required",
            DesktopUnavailable.AccessibilityRequired => "accessibility_required",
            DesktopUnavailable.ScreenRecordingAndAccessibilityRequired => "screen_recording_and_accessibility_required",
            _ => "ready",
        };

    private const string RegrantPermission =
        " If System Settings already shows a required permission as on, remove the app from that list, add it again, and restart the app.";

    internal static string Message(DesktopUnavailable state) =>
        state switch
        {
            DesktopUnavailable.Off =>
                "Desktop control is turned off on this computer. The person using it can turn it on again under Desktop control in the Foxwarm menu.",
            DesktopUnavailable.NoInteractiveDesktop =>
                "This Node has no interactive desktop: it runs in a service session or without a signed-in user.",
            DesktopUnavailable.Disconnected => "The user's session on this computer is disconnected.",
            DesktopUnavailable.Locked => "This computer is locked. Only the person at the computer can unlock it.",
            DesktopUnavailable.SecureDesktop =>
                "This computer is showing a secure screen, such as an administrator prompt or the sign-in screen. Only the person at the computer can answer it.",
            DesktopUnavailable.ScreenRecordingRequired =>
                "Allow this app to record the screen in System Settings › Privacy & Security › Screen & System Audio Recording, then reopen the app." + RegrantPermission,
            DesktopUnavailable.AccessibilityRequired =>
                "Allow this app in System Settings › Privacy & Security › Accessibility to send input. Screenshots and marks still work." + RegrantPermission,
            DesktopUnavailable.ScreenRecordingAndAccessibilityRequired =>
                "Allow this app in System Settings › Privacy & Security under both Screen & System Audio Recording and Accessibility, then reopen the app." + RegrantPermission,
            _ => "",
        };

    internal static HostToolException Unavailable(DesktopUnavailable state) =>
        new(
            state switch
            {
                DesktopUnavailable.Off => "desktop_off",
                DesktopUnavailable.Locked => "desktop_locked",
                DesktopUnavailable.Disconnected => "desktop_disconnected",
                DesktopUnavailable.SecureDesktop or DesktopUnavailable.ScreenRecordingRequired
                    or DesktopUnavailable.AccessibilityRequired or DesktopUnavailable.ScreenRecordingAndAccessibilityRequired => Reason(state),
                _ => "desktop_unavailable",
            },
            Message(state)
        );
}
