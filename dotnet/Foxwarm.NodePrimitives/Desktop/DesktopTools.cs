using System.Text.Json.Nodes;
using Foxwarm.Nodes;

namespace Foxwarm.DesktopControl;

// The desktop_* Node tools over a platform
// driver. On by default like the rest of the app's access; the menu's toggle turns off only
// these tools and stops a running action. Screenshots and input share one lane, so input
// never interleaves; an action group is validated completely before its first input, and
// pressed buttons and keys are released when it ends for any reason. Scope() gives another
// caller (one connection of the Node app) the same desktop, lane and toggle with its own frames.
internal sealed class DesktopTools : INodeHostTools
{
    internal const int MaxDelay = 1000;
    internal const int MaxImageBytes = 2 * 1024 * 1024;
    // Screenshots whose frames stay usable; older ones must be taken again.
    internal const int KeptFrames = 8;
    // Pause after each action so the application can react before the next one.
    internal const int Settle = 50;

    // What every scope shares: the desktop, its input lane and Allow desktop control.
    private sealed class Desktop(IDesktopDriver driver)
    {
        internal readonly IDesktopDriver Driver = driver;
        internal readonly SemaphoreSlim Lane = new(1, 1);
        internal readonly object Gate = new();
        internal bool Enabled = true;
        // Cancelled when desktop control is turned off.
        internal CancellationTokenSource EnabledToken = new();
        // Counts the times desktop control was turned off; frames of an earlier count are gone.
        internal int Epoch;
    }

    private readonly Desktop shared;
    private readonly IDesktopDriver driver;
    private readonly SemaphoreSlim lane;
    private readonly object gate;
    // This scope's screenshots, valid while frameEpoch is the shared Epoch.
    private readonly LinkedList<DesktopFrame> frames = new();
    private int frameEpoch;

    internal DesktopTools(IDesktopDriver driver)
        : this(new Desktop(driver)) { }

    private DesktopTools(Desktop shared)
    {
        this.shared = shared;
        driver = shared.Driver;
        lane = shared.Lane;
        gate = shared.Gate;
        frameEpoch = shared.Epoch;
    }

    // Another caller of the same desktop: the input lane and the toggle are shared, so input of
    // two callers never interleaves; screenshot frames are the scope's own, so one caller's
    // screenshots don't push out another's.
    internal DesktopTools Scope() => new(shared) { Delay = Delay };

    // Test hook: replaces Task.Delay between input steps.
    internal Func<int, CancellationToken, Task> Delay { get; init; } = Task.Delay;

    internal bool Enabled
    {
        get
        {
            lock (gate)
                return shared.Enabled;
        }
        set
        {
            CancellationTokenSource? stopped = null;
            lock (gate)
            {
                if (shared.Enabled == value)
                    return;
                shared.Enabled = value;
                if (!value)
                {
                    stopped = shared.EnabledToken;
                    shared.EnabledToken = new();
                    // Turning it off forgets the frames of every scope.
                    shared.Epoch++;
                }
            }
            stopped?.Cancel();
            stopped?.Dispose();
            if (!value)
                driver.Overlay.Clear();
        }
    }

    public JsonArray Definitions() => DesktopToolCopy.Definitions();

    public bool Handles(string tool) =>
        tool is DesktopToolCopy.Status or DesktopToolCopy.Screenshot or DesktopToolCopy.Action or DesktopToolCopy.Annotate;

    public async Task<JsonNode> Execute(string tool, JsonObject? args, CancellationToken token)
    {
        args ??= new JsonObject();
        try
        {
            return tool switch
            {
                DesktopToolCopy.Status => Status(),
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
            throw Unavailable(DesktopUnavailable.Off);
        }
    }

    private const string NoDisplay = "No display is available on this computer.";

    private JsonObject Status()
    {
        var result = new JsonObject { ["platform"] = driver.Platform, ["enabled"] = Enabled };
        var state = Enabled ? driver.Check() : DesktopUnavailable.Off;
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
        if (state != DesktopUnavailable.Off)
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

    private async Task<JsonObject> Screenshot(JsonObject args, CancellationToken token)
    {
        string? requested = null;
        if (args["display"] is { } displayValue && (displayValue is not JsonValue text || !text.TryGetValue(out requested) || requested.Length == 0))
            throw new DesktopArgumentException("display must be a display ID such as d1.");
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
            var image = await driver.Capture(display.Monitor, width, height, MaxImageBytes).WaitAsync(call.Token);
            call.Token.ThrowIfCancellationRequested();
            var frame = Remember(display, image.Width, image.Height);
            var result = new JsonObject
            {
                ["output"] = "[Screenshot " + frame.Id + " of display " + display.Id + ", " + image.Width + "×" + image.Height + "]",
                ["frame"] = frame.Id,
                ["display"] = display.Id,
                ["width"] = image.Width,
                ["height"] = image.Height,
            };
            if (driver.Cursor() is { } cursor && frame.ToImage(cursor.X, cursor.Y) is { } pointer)
                result["cursor"] = new JsonObject { ["x"] = pointer.X, ["y"] = pointer.Y };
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
        if (!driver.Monitors().Contains(frame.Display.Monitor))
            throw new HostToolException(
                "display_changed",
                "The display layout changed since screenshot " + frame.Id + ". Take a new screenshot."
            );
    }

    private async Task<JsonObject> Annotate(JsonObject args, CancellationToken token)
    {
        using var call = Call(token);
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
            await driver.Overlay.Replace(annotations, call.Token);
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
        var plans = actions.Select(action => DesktopActions.Plan(action, frame)).ToArray();
        await lane.WaitAsync(call.Token);
        var performed = 0;
        var pressedKeys = new List<string>();
        var pressedButtons = new List<DesktopButton>();
        try
        {
            Ready(input: true);
            CheckDisplay(frame);
            for (var index = 0; index < plans.Length; index++)
            {
                if (index > 0)
                    await Delay(Settle, call.Token);
                foreach (var step in plans[index])
                {
                    call.Token.ThrowIfCancellationRequested();
                    if (step.Input is not { } input)
                    {
                        await Delay(step.Delay, call.Token);
                        continue;
                    }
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
            // Turned off from the menu while the group ran.
            throw new HostToolException(
                "desktop_off",
                "Desktop control was turned off on this computer during this action. " + Performed(performed)
            );
        }
        finally
        {
            Release(pressedKeys, pressedButtons);
            lane.Release();
        }
        return new JsonObject { ["frame"] = frame.Id, ["performed"] = performed };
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
            if (!shared.Enabled)
                throw Unavailable(DesktopUnavailable.Off);
            return CancellationTokenSource.CreateLinkedTokenSource(token, shared.EnabledToken.Token);
        }
    }

    // Under the gate: drops frames from before desktop control was last turned off.
    private void Current()
    {
        if (frameEpoch == shared.Epoch)
            return;
        frames.Clear();
        frameEpoch = shared.Epoch;
    }

    private DesktopFrame Remember(DesktopDisplay display, int width, int height)
    {
        lock (gate)
        {
            Current();
            string id;
            do
                id = "f" + Convert.ToHexString(System.Security.Cryptography.RandomNumberGenerator.GetBytes(3)).ToLowerInvariant();
            while (frames.Any(frame => frame.Id == id));
            var frame = new DesktopFrame(id, display, width, height);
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
            Current();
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
                "Desktop control is turned off on this computer. The person using it can turn it on again with Allow desktop control in the Foxwarm menu.",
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
