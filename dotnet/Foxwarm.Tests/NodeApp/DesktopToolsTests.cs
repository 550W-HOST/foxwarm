using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.DesktopControl;
using Foxwarm.NodeApp;
using Foxwarm.Nodes;

namespace Foxwarm.Tests;

// The shared desktop tools over a fake driver: geometry, validation, input planning,
// window listing and capture, control and foreground input, per-connection access, serialization and cancellation.
// The platform drivers themselves are qualified on real desktops.
public sealed class DesktopToolsTests
{
    internal sealed class FakeDriver : IDesktopDriver
    {
        private readonly object gate = new();
        internal List<DesktopMonitor> Displays { get; set; } =
            [
                new("\\\\.\\DISPLAY1", 0, 0, 3840, 2160, true),
                new("\\\\.\\DISPLAY2", -1920, -200, 1920, 1080, false),
            ];
        internal DesktopUnavailable State { get; set; }
        internal (int X, int Y)? Pointer { get; set; } = (1920, 1080);
        internal List<DesktopInput> Sent { get; } = [];
        internal List<(DesktopMonitor Monitor, int Width, int Height)> Captures { get; } = [];
        internal List<DesktopWindow> OpenWindows { get; } = [];
        internal List<(DesktopWindow Window, int Width, int Height, int MaxBytes)> WindowCaptures { get; } = [];
        internal List<DesktopWindow> Activated { get; } = [];
        internal List<(DesktopWindow Window, (int X, int Y)? Point)> ForegroundChecks { get; } = [];
        internal Func<DesktopWindow, (int X, int Y)?, bool> Foreground { get; set; } = (_, _) => true;
        internal readonly record struct ControlCall(DesktopWindow Window, (int X, int Y) Point, string? Value, bool Execute);
        internal List<ControlCall> ControlCalls { get; } = [];
        internal Func<DesktopWindow, (int X, int Y), string?, bool, DesktopControlResult> OnControl { get; set; } =
            (_, _, _, _) => DesktopControlResult.Unavailable;
        internal Action<DesktopWindow>? OnCaptureWindow { get; set; }
        internal int WindowListCalls { get; private set; }
        // Refuses the send with this zero-based index.
        internal int? RefuseAt { get; set; }
        internal Action<DesktopInput>? OnSend { get; set; }

        internal DesktopAnnotations? Visible { get; private set; }
        internal Action<Action> Post { get; set; } = run => run();
        public DesktopOverlay Overlay { get; }

        internal FakeDriver()
        {
            Overlay = new DesktopOverlay(run => Post(run), annotations =>
            {
                Visible = annotations;
                return () => Visible = null;
            });
        }

        public string Platform { get; init; } = "windows";

        public DesktopUnavailable Check() => State;

        public IReadOnlyList<DesktopMonitor> Monitors() => Displays.ToArray();

        public Task<IReadOnlyList<DesktopWindow>> Windows()
        {
            lock (gate)
            {
                WindowListCalls++;
                return Task.FromResult<IReadOnlyList<DesktopWindow>>(OpenWindows.ToArray());
            }
        }

        internal bool Blocked { get; set; }
        public bool BlockedByDialog(DesktopWindow window) => Blocked;

        public bool IsOpen(DesktopWindow window)
        {
            lock (gate)
                return OpenWindows.Any(open => open.Id == window.Id);
        }

        public Task<DesktopImage> CaptureWindow(DesktopWindow window, int width, int height, int maxBytes, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            OnCaptureWindow?.Invoke(window);
            lock (gate)
                WindowCaptures.Add((window, width, height, maxBytes));
            return Task.FromResult(new DesktopImage([0x89, 0x50, 0x4E, 0x47], "image/png", width, height));
        }

        public Task Activate(DesktopWindow window, CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            lock (gate)
                Activated.Add(window);
            return Task.CompletedTask;
        }

        public bool IsForeground(DesktopWindow window, (int X, int Y)? point)
        {
            lock (gate)
                ForegroundChecks.Add((window, point));
            return Foreground(window, point);
        }

        public DesktopControlResult Control(DesktopWindow window, (int X, int Y) point, string? value, bool execute)
        {
            lock (gate)
                ControlCalls.Add(new ControlCall(window, point, value, execute));
            return OnControl(window, point, value, execute);
        }

        public (int X, int Y)? Cursor() => Pointer;

        public bool CanPress(string key) => DesktopKeys.NamedKeys.Contains(key) || key.Length == 1 && key[0] < 0x80;

        public Task<DesktopImage> Capture(DesktopMonitor monitor, int width, int height, int maxBytes)
        {
            lock (gate)
                Captures.Add((monitor, width, height));
            return Task.FromResult(new DesktopImage([0x89, 0x50, 0x4E, 0x47], "image/png", width, height));
        }

        public bool Send(DesktopInput input)
        {
            OnSend?.Invoke(input);
            lock (gate)
            {
                if (RefuseAt == Sent.Count)
                {
                    RefuseAt = null;
                    return false;
                }
                Sent.Add(input);
                if (input.Kind == DesktopInputKind.Move)
                    Pointer = (input.X, input.Y);
                return true;
            }
        }

        internal DesktopInput[] Events
        {
            get
            {
                lock (gate)
                    return Sent.ToArray();
            }
        }
    }

    private static DesktopTools Tools(FakeDriver driver, Func<int, CancellationToken, Task>? delay = null) =>
        new(driver)
        {
            Delay = delay ?? ((_, token) => token.IsCancellationRequested ? Task.FromCanceled(token) : Task.CompletedTask),
        };

    private static async Task<JsonObject> Call(DesktopTools tools, string tool, JsonObject? args = null, CancellationToken token = default) =>
        (JsonObject)await tools.Execute(tool, args ?? new JsonObject(), token);

    private static async Task<HostToolException> Fails(DesktopTools tools, string tool, JsonObject args) =>
        await Assert.ThrowsAsync<HostToolException>(() => tools.Execute(tool, args, default));

    private static JsonObject Action(string frame, params JsonObject[] actions) =>
        new() { ["frame"] = frame, ["actions"] = new JsonArray(actions) };

    private static DesktopWindow Window(
        long handle = 0x101,
        int processId = 0x20,
        string application = "Editor",
        string title = "notes.txt",
        bool? minimized = false,
        int left = 100,
        int top = 50,
        int width = 1000,
        int height = 500,
        double scale = 1.0,
        string appId = ""
    ) => new(handle, processId, application, title, minimized, left, top, width, height, scale, appId);

    [Theory]
    [InlineData(3840, 2160, 1600, 900)]
    [InlineData(1920, 1080, 1600, 900)]
    [InlineData(1280, 720, 1280, 720)]
    [InlineData(3440, 1440, 1600, 670)]
    [InlineData(1080, 1920, 900, 1600)]
    [InlineData(2560, 2048, 1414, 1131)]
    [InlineData(1600, 1000, 1600, 1000)]
    public void Screenshot_size_keeps_aspect_never_enlarges_and_stays_within_bounds(int width, int height, int expectedWidth, int expectedHeight)
    {
        var (w, h) = DesktopImageSize.For(width, height);
        Assert.Equal((expectedWidth, expectedHeight), (w, h));
        Assert.True(Math.Max(w, h) <= DesktopImageSize.MaxEdge);
        Assert.True((long)w * h <= DesktopImageSize.MaxPixels);
    }

    [Fact]
    public void Displays_list_the_primary_first_and_image_pixels_map_to_pixel_centers()
    {
        var displays = DesktopDisplays.Assign(new FakeDriver().Displays.AsEnumerable().Reverse());
        Assert.Equal(["d1", "d2"], displays.Select(display => display.Id));
        Assert.True(displays[0].Primary);
        // A 1920 × 1080 display left of and above the primary, shown at 1600 × 900.
        var left = new DesktopFrame("f1", displays[1], 1600, 900);
        Assert.Equal((-1920, -200), left.ToScreen(0, 0));
        Assert.Equal((-1, 879), left.ToScreen(1599, 899));
        Assert.Equal((-1920 + 960, -200 + 540), left.ToScreen(800, 450));
        Assert.Equal(left.ToScreen(10, 10), left.ToScreen(10.9, 10.2));
        Assert.Throws<ArgumentOutOfRangeException>(() => left.ToScreen(1600, 0));
        Assert.Throws<ArgumentOutOfRangeException>(() => left.ToScreen(-1, 0));
        // A 4K primary at 2.4 screen pixels per image pixel.
        var primary = new DesktopFrame("f2", displays[0], 1600, 900);
        Assert.Equal((1921, 1081), primary.ToScreen(800, 450));
        Assert.Equal((3838, 2158), primary.ToScreen(1599, 899));
        Assert.Equal((800, 450), primary.ToImage(1920, 1080));
        Assert.Null(primary.ToImage(-5, 10));
        // An unscaled frame is the identity on its display.
        var exact = new DesktopFrame("f3", displays[1], 1920, 1080);
        Assert.Equal((-1920 + 37, -200 + 41), exact.ToScreen(37, 41));
    }

    [Theory]
    [InlineData("Ctrl", "ctrl")]
    [InlineData("control", "ctrl")]
    [InlineData("ESC", "escape")]
    [InlineData("Return", "enter")]
    [InlineData("PgDn", "pagedown")]
    [InlineData("ArrowLeft", "left")]
    [InlineData("F12", "f12")]
    [InlineData("A", "a")]
    [InlineData("/", "/")]
    [InlineData(" ", "space")]
    [InlineData("meta", "win")]
    [InlineData("cmd", "win")]
    [InlineData("option", "alt")]
    [InlineData("hyper", null)]
    [InlineData("\n", null)]
    [InlineData("", null)]
    public void Key_names_normalize_case_insensitively(string name, string? expected) =>
        Assert.Equal(expected, DesktopKeys.Normalize(name));

    [Fact]
    public async Task Status_reports_displays_and_unavailable_states_without_capturing()
    {
        var driver = new FakeDriver();
        var tools = Tools(driver);
        var status = await Call(tools, DesktopToolCopy.Status);
        Assert.True(status["ready"]!.GetValue<bool>());
        Assert.True(status["enabled"]!.GetValue<bool>());
        Assert.Equal("all", status["mode"]!.ToString());
        Assert.Equal("windows", status["platform"]!.ToString());
        var displays = status["displays"]!.AsArray();
        Assert.Equal(2, displays.Count);
        Assert.Equal("d2", displays[1]!["id"]!.ToString());
        Assert.Equal(-1920, displays[1]!["left"]!.GetValue<int>());

        driver.State = DesktopUnavailable.Locked;
        status = await Call(tools, DesktopToolCopy.Status);
        Assert.False(status["ready"]!.GetValue<bool>());
        Assert.Equal("locked", status["reason"]!.ToString());
        Assert.Equal("desktop_locked", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject())).Code);

        driver.State = DesktopUnavailable.NoInteractiveDesktop;
        Assert.Equal("no_interactive_desktop", (await Call(tools, DesktopToolCopy.Status))["reason"]!.ToString());
        Assert.Equal("desktop_unavailable", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject())).Code);

        driver.State = DesktopUnavailable.SecureDesktop;
        Assert.Equal("secure_desktop", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject())).Code);
        Assert.Empty(driver.Captures);

        // No display: not ready, consistent with the screenshot's error.
        driver.State = DesktopUnavailable.None;
        var monitors = driver.Displays;
        driver.Displays = [];
        status = await Call(tools, DesktopToolCopy.Status);
        Assert.False(status["ready"]!.GetValue<bool>());
        Assert.Equal("no_interactive_desktop", status["reason"]!.ToString());
        Assert.Empty(status["displays"]!.AsArray());
        Assert.Equal("desktop_unavailable", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject())).Code);
        driver.Displays = monitors;

        driver.State = DesktopUnavailable.None;
        tools.ChangeAccess(a => a with { Mode = DesktopMode.Off });
        status = await Call(tools, DesktopToolCopy.Status);
        Assert.False(status["enabled"]!.GetValue<bool>());
        Assert.Equal("off", status["reason"]!.ToString());
        Assert.Equal("off", status["mode"]!.ToString());
        Assert.Null(status["displays"]);
        Assert.Equal("desktop_off", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject())).Code);
        Assert.Empty(driver.Captures);
    }

    [Fact]
    public async Task Mac_permissions_distinguish_guidance_from_input_and_report_each_missing_grant()
    {
        var driver = new FakeDriver { Platform = "macos" };
        var tools = Tools(driver);
        foreach (var (state, code) in new[]
        {
            (DesktopUnavailable.ScreenRecordingRequired, "screen_recording_required"),
            (DesktopUnavailable.ScreenRecordingAndAccessibilityRequired, "screen_recording_and_accessibility_required"),
        })
        {
            driver.State = state;
            var status = await Call(tools, DesktopToolCopy.Status);
            Assert.False((bool)status["ready"]!);
            Assert.Equal(code, (string?)status["reason"]);
            Assert.Equal(code, (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject())).Code);
        }
        Assert.Empty(driver.Captures);
        driver.State = DesktopUnavailable.AccessibilityRequired;
        var unavailable = await Call(tools, DesktopToolCopy.Status);
        Assert.False((bool)unavailable["ready"]!);
        Assert.Equal("accessibility_required", (string?)unavailable["reason"]);
        var frame = (await Call(tools, DesktopToolCopy.Screenshot))["frame"]!.ToString();
        await Call(tools, DesktopToolCopy.Annotate, new JsonObject
        {
            ["frame"] = frame,
            ["marks"] = new JsonArray(new JsonObject { ["type"] = "circle", ["x"] = 10, ["y"] = 10 }),
        });
        Assert.NotNull(driver.Visible);
        var request = Action(frame,
            new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("cmd", "s") },
            new JsonObject { ["type"] = "double_click", ["x"] = 10, ["y"] = 10, ["modifiers"] = new JsonArray("option") });
        Assert.Equal("accessibility_required", (await Fails(tools, DesktopToolCopy.Action, request)).Code);
        Assert.Empty(driver.Events);
        driver.State = DesktopUnavailable.None;
        await Call(tools, DesktopToolCopy.Action, request);
        Assert.Equal(DesktopInput.KeyDown("win"), driver.Events[0]);
        Assert.Contains(DesktopInput.KeyDown("alt"), driver.Events);
        Assert.Equal([1, 1, 2, 2], driver.Events.Where(input => input.Kind is DesktopInputKind.ButtonDown or DesktopInputKind.ButtonUp).Select(input => input.ClickCount));
        tools.ChangeAccess(a => a with { Mode = DesktopMode.Off });
    }

    [Fact]
    public async Task Screenshot_returns_a_frame_with_the_image_carrier_and_cursor_in_image_pixels()
    {
        var driver = new FakeDriver();
        var tools = Tools(driver);
        var shot = await Call(tools, DesktopToolCopy.Screenshot);
        Assert.Equal("d1", shot["display"]!.ToString());
        Assert.False(shot.ContainsKey("window"));
        Assert.Equal(1600, shot["width"]!.GetValue<int>());
        Assert.Equal(900, shot["height"]!.GetValue<int>());
        Assert.Matches("^f[0-9a-f]{6}$", shot["frame"]!.ToString());
        Assert.Equal(800, shot["cursor"]!["x"]!.GetValue<int>());
        Assert.Equal("image/png", shot["inlineData"]!["mimeType"]!.ToString());
        Assert.Equal(Convert.ToBase64String([0x89, 0x50, 0x4E, 0x47]), shot["inlineData"]!["data"]!.ToString());
        Assert.Equal((driver.Displays[0], 1600, 900), driver.Captures[0]);

        var second = await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["display"] = "d2", ["delayMs"] = 200 });
        Assert.Equal("d2", second["display"]!.ToString());
        Assert.Null(second["cursor"]);
        Assert.Equal(driver.Displays[1], driver.Captures[1].Monitor);

        Assert.Equal("invalid_arguments", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["display"] = "d9" })).Code);
        Assert.Equal("invalid_arguments", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["delayMs"] = 5000 })).Code);
    }

    [Fact]
    public async Task Marks_use_the_screenshot_transform_and_share_one_click_through_layer()
    {
        var driver = new FakeDriver();
        var tools = Tools(driver);
        var second = tools.Scope();
        var shot = await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["display"] = "d2" });
        var request = JsonNode.Parse("""
            {"marks":[{"type":"circle","x":800.7,"y":450},
                      {"type":"box","x":0,"y":0,"toX":1599,"toY":899},
                      {"type":"arrow","x":10,"y":10,"toX":50,"toY":50},
                      {"type":"text","x":50,"y":50,"text":"Save 🦊"}]}
            """)!.AsObject();
        request["frame"] = (string?)shot["frame"];
        Assert.Equal("frame_expired", (await Fails(second, DesktopToolCopy.Annotate, request)).Code);
        var receipt = await Call(tools, DesktopToolCopy.Annotate, request);
        Assert.Equal(4, (int)receipt["shown"]!);
        var layer = Assert.IsType<DesktopAnnotations>(driver.Visible);
        second.ChangeAccess(a => a with { Mode = DesktopMode.Selected });
        Assert.Same(layer, driver.Visible);
        second.ChangeAccess(a => a with { Mode = DesktopMode.All });
        Assert.Equal(driver.Displays[1], layer.Monitor);
        Assert.Equal(new DesktopMark("circle", 960, 540), layer.Marks[0]);
        Assert.Equal(new DesktopMark("box", 0, 0, 1919, 1079), layer.Marks[1]);
        Assert.Equal(new DesktopMark("arrow", 12, 12, 60, 60), layer.Marks[2]);
        Assert.Equal("Save 🦊", layer.Marks[3].Text);
        Assert.Empty(driver.Sent);

        var invalid = new[]
        {
            new JsonObject { ["type"] = "box", ["x"] = 1, ["y"] = 1, ["toX"] = 1, ["toY"] = 2 },
            new JsonObject { ["type"] = "arrow", ["x"] = 1, ["y"] = 1, ["toX"] = 1.2, ["toY"] = 1 },
            new JsonObject { ["type"] = "circle", ["x"] = 1, ["y"] = 900 },
            new JsonObject { ["type"] = "circle", ["x"] = 1, ["y"] = 2, ["text"] = "stray" },
            new JsonObject { ["type"] = "text", ["x"] = 0, ["y"] = 0, ["text"] = "two\nlines" },
            new JsonObject { ["type"] = "text", ["x"] = 0, ["y"] = 0, ["text"] = new string('x', 49) },
        };
        foreach (var item in invalid)
        {
            var bad = request.DeepClone().AsObject();
            bad["marks"]!.AsArray().Add(item);
            var error = await Fails(tools, DesktopToolCopy.Annotate, bad);
            Assert.Equal("invalid_arguments", error.Code);
            Assert.Contains("marks[4]", error.Message);
            Assert.Same(layer, driver.Visible);
        }
        var replacement = request.DeepClone().AsObject();
        replacement["marks"] = new JsonArray(request["marks"]![0]!.DeepClone());
        await Call(tools, DesktopToolCopy.Annotate, replacement);
        Assert.Single(driver.Visible!.Marks);
        driver.Displays[1] = driver.Displays[1] with { Left = -2000 };
        Assert.Equal("display_changed", (await Fails(tools, DesktopToolCopy.Annotate, request)).Code);
        var clear = new JsonObject { ["marks"] = new JsonArray() };
        Assert.Equal(0, (int)(await Call(second, DesktopToolCopy.Annotate, clear))["shown"]!);
        Assert.Null(driver.Visible);
    }

    [Fact]
    public async Task Turning_off_clears_visible_marks_and_cancels_a_pending_draw_on_the_UI_thread()
    {
        var driver = new FakeDriver();
        var tools = Tools(driver);
        var request = new JsonObject
        {
            ["frame"] = (string?)(await Call(tools, DesktopToolCopy.Screenshot))["frame"],
            ["marks"] = new JsonArray(new JsonObject { ["type"] = "circle", ["x"] = 1, ["y"] = 2 }),
        };
        await Call(tools, DesktopToolCopy.Annotate, request);
        Assert.NotNull(driver.Visible);
        var queue = new Queue<Action>();
        driver.Post = queue.Enqueue;
        var pending = Call(tools, DesktopToolCopy.Annotate, request);
        tools.ChangeAccess(a => a with { Mode = DesktopMode.Off });
        queue.Dequeue()();
        Assert.Equal("desktop_off", (await Assert.ThrowsAsync<HostToolException>(() => pending)).Code);
        queue.Dequeue()();
        Assert.Null(driver.Visible);
        Assert.Equal("desktop_off", (await Fails(tools, DesktopToolCopy.Annotate, request)).Code);
    }

    [Fact]
    public async Task Actions_map_through_their_frame_and_release_what_they_press()
    {
        var driver = new FakeDriver();
        var tools = Tools(driver);
        var frame = (await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["display"] = "d2" }))["frame"]!.ToString();
        var receipt = await Call(
            tools,
            DesktopToolCopy.Action,
            Action(
                frame,
                new JsonObject { ["type"] = "click", ["x"] = 800, ["y"] = 450, ["modifiers"] = new JsonArray("ctrl") },
                new JsonObject { ["type"] = "type", ["text"] = "中文输入 and an emoji 🦊 at the chunk edge" },
                new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("Ctrl", "Shift", "T") },
                new JsonObject { ["type"] = "scroll", ["x"] = 0, ["y"] = 0, ["direction"] = "down", ["amount"] = 2 },
                new JsonObject { ["type"] = "drag", ["x"] = 0, ["y"] = 0, ["toX"] = 1599, ["toY"] = 899, ["button"] = "right" }
            )
        );
        Assert.Equal(5, receipt["performed"]!.GetValue<int>());
        Assert.False(receipt.ContainsKey("method"));
        var events = driver.Events;
        Assert.Equal(DesktopInput.MoveTo(-960, 340), events[0]);
        Assert.Equal(
            [DesktopInput.KeyDown("ctrl"), DesktopInput.Down(DesktopButton.Left), DesktopInput.Up(DesktopButton.Left), DesktopInput.KeyUp("ctrl")],
            events[1..5]
        );
        var text = events.Where(input => input.Kind == DesktopInputKind.Text).Select(input => input.Text).ToArray();
        Assert.Equal("中文输入 and an emoji 🦊 at the chunk edge", string.Concat(text));
        Assert.All(text, chunk => Assert.False(char.IsHighSurrogate(chunk[^1])));
        Assert.All(text, chunk => Assert.True(chunk.Length <= DesktopActions.TextChunk));
        var keys = events.Where(input => input.Kind is DesktopInputKind.KeyDown or DesktopInputKind.KeyUp).Skip(2).Take(6).ToArray();
        Assert.Equal(
            [
                DesktopInput.KeyDown("ctrl"), DesktopInput.KeyDown("shift"), DesktopInput.KeyDown("t"),
                DesktopInput.KeyUp("t"), DesktopInput.KeyUp("shift"), DesktopInput.KeyUp("ctrl"),
            ],
            keys
        );
        Assert.Equal(2, events.Count(input => input == DesktopInput.Wheel(-1, false)));
        Assert.Equal(DesktopInput.MoveTo(-1, 879), events.Last(input => input.Kind == DesktopInputKind.Move));
        Assert.Equal(DesktopInput.Up(DesktopButton.Right), events[^1]);
    }

    [Fact]
    public async Task An_invalid_group_is_rejected_before_any_input()
    {
        var driver = new FakeDriver();
        var tools = Tools(driver);
        var frame = (await Call(tools, DesktopToolCopy.Screenshot))["frame"]!.ToString();
        JsonObject Click() => new() { ["type"] = "click", ["x"] = 10, ["y"] = 10 };
        var invalid = new[]
        {
            new JsonObject { ["type"] = "click", ["x"] = 1600, ["y"] = 10 },
            new JsonObject { ["type"] = "type", ["text"] = "two\nlines" },
            new JsonObject { ["type"] = "type", ["text"] = "\ud83e" },
            new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("s", "ctrl") },
            new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("hyper") },
            new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("é") },
            new JsonObject { ["type"] = "scroll", ["x"] = 1, ["y"] = 1, ["direction"] = "sideways" },
            new JsonObject { ["type"] = "scroll", ["x"] = 1, ["y"] = 1, ["direction"] = "up", ["amount"] = 50 },
            new JsonObject { ["type"] = "wait", ["ms"] = 5000 },
            new JsonObject { ["type"] = "click", ["x"] = 1, ["y"] = 1, ["text"] = "stray" },
            new JsonObject { ["type"] = "click", ["x"] = 1, ["y"] = 1, ["button"] = "fourth" },
            // A wrong-typed optional field is an error, never its default.
            new JsonObject { ["type"] = "click", ["x"] = 1, ["y"] = 1, ["button"] = 2 },
            new JsonObject { ["type"] = "drag", ["x"] = 1, ["y"] = 1, ["toX"] = 2, ["toY"] = 2, ["button"] = null },
            new JsonObject { ["type"] = "scroll", ["x"] = 1, ["y"] = 1, ["direction"] = 1 },
            new JsonObject { ["type"] = 3 },
            new JsonObject { ["type"] = "click", ["x"] = 1, ["y"] = 1, ["modifiers"] = new JsonArray("a") },
            new JsonObject { ["type"] = "teleport" },
        };
        foreach (var action in invalid)
        {
            var error = await Fails(tools, DesktopToolCopy.Action, Action(frame, Click(), action));
            Assert.Equal("invalid_arguments", error.Code);
            Assert.Contains("actions[1]", error.Message);
        }
        Assert.Equal("invalid_arguments", (await Fails(tools, DesktopToolCopy.Action, Action(frame))).Code);
        Assert.Equal(
            "invalid_arguments",
            (await Fails(tools, DesktopToolCopy.Action, Action(frame, Enumerable.Range(0, 9).Select(_ => Click()).ToArray()))).Code
        );
        var longText = new string('x', 600);
        Assert.Equal(
            "invalid_arguments",
            (await Fails(
                tools,
                DesktopToolCopy.Action,
                Action(frame, new JsonObject { ["type"] = "type", ["text"] = longText }, new JsonObject { ["type"] = "type", ["text"] = longText })
            )).Code
        );
        Assert.Empty(driver.Events);
        Assert.Equal("frame_expired", (await Fails(tools, DesktopToolCopy.Action, Action("f000000", Click()))).Code);

        // A layout change invalidates frames taken before it.
        driver.Displays[0] = driver.Displays[0] with { Width = 2560, Height = 1440 };
        Assert.Equal("display_changed", (await Fails(tools, DesktopToolCopy.Action, Action(frame, Click()))).Code);
        Assert.Empty(driver.Events);
    }

    [Fact]
    public async Task Refused_input_stops_the_group_names_what_ran_and_releases_held_keys()
    {
        var driver = new FakeDriver();
        var tools = Tools(driver);
        var frame = (await Call(tools, DesktopToolCopy.Screenshot))["frame"]!.ToString();
        // Events: move, ctrl down, left down (refused).
        driver.RefuseAt = 2;
        var error = await Fails(
            tools,
            DesktopToolCopy.Action,
            Action(
                frame,
                new JsonObject { ["type"] = "click", ["x"] = 5, ["y"] = 5, ["modifiers"] = new JsonArray("ctrl") },
                new JsonObject { ["type"] = "type", ["text"] = "never" }
            )
        );
        Assert.Equal("input_blocked", error.Code);
        Assert.Contains("actions[0] (click)", error.Message);
        Assert.Contains("No earlier action was performed.", error.Message);
        Assert.Equal(DesktopInput.KeyUp("ctrl"), driver.Events[^1]);
        Assert.DoesNotContain(driver.Events, input => input.Kind == DesktopInputKind.Text);

        // A refused key-down may have been partly inserted (the shift a character needs), so it
        // is released too: events are ctrl down, ? down (refused).
        driver.Sent.Clear();
        driver.RefuseAt = 1;
        error = await Fails(tools, DesktopToolCopy.Action, Action(frame, new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("ctrl", "?") }));
        Assert.Equal("input_blocked", error.Code);
        Assert.Equal([DesktopInput.KeyDown("ctrl"), DesktopInput.KeyUp("?"), DesktopInput.KeyUp("ctrl")], driver.Events);
    }

    [Fact]
    public async Task Turning_desktop_control_off_stops_a_running_group_and_cancellation_releases_buttons()
    {
        var driver = new FakeDriver();
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tools = Tools(
            driver,
            async (milliseconds, token) =>
            {
                if (milliseconds == 1500)
                {
                    held.TrySetResult();
                    await Task.Delay(Timeout.Infinite, token);
                }
            }
        );
        var frame = (await Call(tools, DesktopToolCopy.Screenshot))["frame"]!.ToString();
        var running = tools.Execute(
            DesktopToolCopy.Action,
            Action(
                frame,
                new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("enter") },
                new JsonObject { ["type"] = "wait", ["ms"] = 1500 },
                new JsonObject { ["type"] = "type", ["text"] = "never" }
            ),
            default
        );
        await held.Task.WaitAsync(TimeSpan.FromSeconds(5));
        tools.ChangeAccess(a => a with { Mode = DesktopMode.Off });
        var error = await Assert.ThrowsAsync<HostToolException>(() => running);
        Assert.Equal("desktop_off", error.Code);
        Assert.Contains("actions[0] was performed.", error.Message);
        Assert.DoesNotContain(driver.Events, input => input.Kind == DesktopInputKind.Text);
        // Frames end with turning the desktop control access off.
        tools.ChangeAccess(a => a with { Mode = DesktopMode.All });
        Assert.Equal("frame_expired", (await Fails(tools, DesktopToolCopy.Action, Action(frame, new JsonObject { ["type"] = "wait", ["ms"] = 1 }))).Code);

        // Main's Stop mid-drag: the button that is down is released.
        frame = (await Call(tools, DesktopToolCopy.Screenshot))["frame"]!.ToString();
        using var stop = new CancellationTokenSource();
        driver.OnSend = input =>
        {
            if (input.Kind == DesktopInputKind.ButtonDown)
                stop.Cancel();
        };
        await Assert.ThrowsAnyAsync<OperationCanceledException>(
            () => tools.Execute(
                DesktopToolCopy.Action,
                Action(frame, new JsonObject { ["type"] = "drag", ["x"] = 1, ["y"] = 1, ["toX"] = 100, ["toY"] = 100 }),
                stop.Token
            )
        );
        Assert.Equal(DesktopInput.Up(DesktopButton.Left), driver.Events[^1]);
    }

    [Fact]
    public async Task Windows_lists_identity_minimized_state_and_generated_ids()
    {
        var driver = new FakeDriver();
        var first = Window(handle: 0x1a2b, processId: 0x42, application: "Editor", title: "notes.txt", minimized: false);
        var second = Window(handle: 0x99, processId: 0x7, application: "Terminal", title: "Build", minimized: true);
        var unknown = Window(handle: 0x1a2b, processId: 0x43, application: "Editor", title: "other", minimized: null);
        driver.OpenWindows.AddRange([first, second, unknown]);
        var tools = Tools(driver);

        var windows = (await Call(tools, DesktopToolCopy.Windows))["windows"]!.AsArray();
        Assert.Equal(3, windows.Count);
        Assert.Equal(
            [first.Id, second.Id, unknown.Id],
            windows.Select(entry => entry!["id"]!.ToString())
        );
        // The same handle in another process is another window.
        Assert.NotEqual(first.Id, unknown.Id);
        Assert.Equal(
            [("Editor", "notes.txt", false), ("Terminal", "Build", true)],
            windows.Take(2).Select(entry => (
                entry!["application"]!.ToString(),
                entry!["title"]!.ToString(),
                entry!["minimized"]!.GetValue<bool>()
            ))
        );
        Assert.False(windows[2]!.AsObject().ContainsKey("minimized"));

        driver.OpenWindows.Clear();
        Assert.Empty((await Call(tools, DesktopToolCopy.Windows))["windows"]!.AsArray());
    }

    [Fact]
    public async Task Windows_follow_the_toggle_and_desktop_state_without_listing()
    {
        var driver = new FakeDriver();
        driver.OpenWindows.Add(Window());
        var tools = Tools(driver);
        foreach (var (state, code) in new[]
        {
            (DesktopUnavailable.Locked, "desktop_locked"),
            (DesktopUnavailable.NoInteractiveDesktop, "desktop_unavailable"),
            (DesktopUnavailable.SecureDesktop, "secure_desktop"),
        })
        {
            driver.State = state;
            Assert.Equal(code, (await Fails(tools, DesktopToolCopy.Windows, new JsonObject())).Code);
        }
        Assert.Equal(0, driver.WindowListCalls);
        driver.State = DesktopUnavailable.None;
        tools.ChangeAccess(a => a with { Mode = DesktopMode.Off });
        Assert.Equal("desktop_off", (await Fails(tools, DesktopToolCopy.Windows, new JsonObject())).Code);
        Assert.Equal(0, driver.WindowListCalls);
    }

    [Fact]
    public async Task Null_display_does_not_conflict_with_a_window()
    {
        var driver = new FakeDriver();
        var window = Window();
        driver.OpenWindows.Add(window);
        var result = await Call(Tools(driver), DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id, ["display"] = null });
        Assert.Equal(window.Id, result["window"]!.ToString());
    }

    [Fact]
    public async Task Window_screenshot_returns_the_image_carrier_without_display_or_cursor()
    {
        var driver = new FakeDriver { Pointer = (400, 300) };
        var window = Window(left: -120, top: 80, width: 2000, height: 1000, scale: 1.5, minimized: null);
        driver.OpenWindows.Add(window);
        var delays = new List<int>();
        var tools = Tools(driver, (milliseconds, _) =>
        {
            delays.Add(milliseconds);
            return Task.CompletedTask;
        });

        var shot = await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id, ["delayMs"] = 120 });
        Assert.Contains(120, delays);
        Assert.Equal(1600, shot["width"]!.GetValue<int>());
        Assert.Equal(800, shot["height"]!.GetValue<int>());
        Assert.Equal(window.Id, shot["window"]!.ToString());
        Assert.False(shot.ContainsKey("display"));
        Assert.False(shot.ContainsKey("cursor"));
        Assert.Contains(shot["frame"]!.ToString(), shot["output"]!.ToString());
        Assert.Contains(window.Id, shot["output"]!.ToString());
        Assert.Equal("image/png", shot["inlineData"]!["mimeType"]!.ToString());
        Assert.Equal(Convert.ToBase64String([0x89, 0x50, 0x4E, 0x47]), shot["inlineData"]!["data"]!.ToString());
        var capture = Assert.Single(driver.WindowCaptures);
        Assert.Equal((window, 1600, 800, DesktopTools.MaxImageBytes), capture);
        Assert.Empty(driver.Captures);
    }

    [Fact]
    public async Task Window_screenshot_validates_mutual_exclusion_and_reports_window_errors()
    {
        var driver = new FakeDriver();
        var window = Window();
        driver.OpenWindows.Add(window);
        var tools = Tools(driver);

        foreach (var bad in new[]
        {
            new JsonObject { ["window"] = window.Id, ["display"] = "d1" },
            new JsonObject { ["window"] = "" },
            new JsonObject { ["window"] = "  " },
            new JsonObject { ["window"] = 7 },
            new JsonObject { ["window"] = null },
        })
            Assert.Equal("invalid_arguments", (await Fails(tools, DesktopToolCopy.Screenshot, bad)).Code);
        Assert.Empty(driver.WindowCaptures);

        Assert.Equal("window_unavailable", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = "w0-gone" })).Code);
        driver.OpenWindows[0] = window with { Minimized = true };
        Assert.Equal("window_minimized", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id })).Code);
        Assert.Empty(driver.WindowCaptures);
        driver.State = DesktopUnavailable.Locked;
        driver.OpenWindows[0] = window;
        Assert.Equal("desktop_locked", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id })).Code);
        driver.State = DesktopUnavailable.None;

        // Closed between desktop_windows and the screenshot.
        driver.OpenWindows.Clear();
        Assert.Equal("window_unavailable", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id })).Code);

        // Resized while it was being captured: the frame doesn't describe the window any more.
        driver.OpenWindows.Add(window);
        driver.OnCaptureWindow = _ => driver.OpenWindows[0] = window with { Width = 1200 };
        Assert.Equal("window_changed", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id })).Code);
        Assert.Single(driver.WindowCaptures);
    }

    [Fact]
    public async Task Window_action_maps_through_the_latest_position_and_title_and_reports_foreground()
    {
        var driver = new FakeDriver();
        var original = Window(handle: 0x200, processId: 0x30, left: 100, top: 50, width: 1000, height: 500);
        driver.OpenWindows.Add(original);
        var tools = Tools(driver);
        var frame = (await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = original.Id }))["frame"]!.ToString();
        var moved = original with { Left = 320, Top = -40, Title = "renamed" };
        driver.OpenWindows[0] = moved;

        var receipt = await Call(
            tools,
            DesktopToolCopy.Action,
            Action(frame, new JsonObject { ["type"] = "click", ["x"] = 200, ["y"] = 100 })
        );
        Assert.Equal(frame, receipt["frame"]!.ToString());
        Assert.Equal(1, receipt["performed"]!.GetValue<int>());
        Assert.Equal("foreground", receipt["method"]!.ToString());
        var activated = Assert.Single(driver.Activated);
        Assert.Equal(moved, activated);
        Assert.Equal(
            [DesktopInput.MoveTo(520, 60), DesktopInput.Down(DesktopButton.Left), DesktopInput.Up(DesktopButton.Left)],
            driver.Events
        );
        Assert.Equal((520, 60), driver.Pointer);
        Assert.Contains(driver.ForegroundChecks, check => check.Window == moved && check.Point == (520, 60));
    }

    private static async Task<(FakeDriver Driver, DesktopTools Tools, string Frame)> ControlWindow()
    {
        var driver = new FakeDriver();
        var window = Window();
        driver.OpenWindows.Add(window);
        var tools = Tools(driver);
        var frame = (await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id }))["frame"]!.ToString();
        return (driver, tools, frame);
    }

    private static JsonObject Replace(string text) => new() { ["type"] = "set_value", ["x"] = 200, ["y"] = 100, ["text"] = text };
    private static JsonObject ClickControl() => new() { ["type"] = "click", ["x"] = 10, ["y"] = 20 };

    [Fact]
    public async Task Background_controls_avoid_activation_and_only_report_verification_for_a_complete_readback()
    {
        var (driver, tools, frame) = await ControlWindow();
        driver.OnControl = (_, _, value, execute) => !execute ? DesktopControlResult.Available
            : value is null ? DesktopControlResult.Sent : DesktopControlResult.Verified;
        var receipt = await Call(tools, DesktopToolCopy.Action, Action(frame, Replace("")));
        Assert.True(receipt["verified"]!.GetValue<bool>());
        Assert.Contains(driver.ControlCalls, call => call.Execute && call.Value == "" && call.Point == (300, 150));
        receipt = await Call(tools, DesktopToolCopy.Action, Action(frame, ClickControl(), Replace("draft")));
        Assert.Equal(("background", 2), (receipt["method"]!.ToString(), receipt["performed"]!.GetValue<int>()));
        Assert.False(receipt.ContainsKey("verified"));
        Assert.Empty(driver.Activated);
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public async Task Type_forces_the_whole_group_to_the_foreground_but_replacement_still_uses_the_field()
    {
        var (driver, tools, frame) = await ControlWindow();
        driver.OnControl = (_, _, _, execute) => execute ? DesktopControlResult.Verified : DesktopControlResult.Available;
        var receipt = await Call(tools, DesktopToolCopy.Action,
            Action(frame, ClickControl(), Replace("new"), new JsonObject { ["type"] = "type", ["text"] = "!" }));
        Assert.Equal("foreground", receipt["method"]!.ToString());
        Assert.False(receipt.ContainsKey("verified"));
        Assert.Single(driver.Activated);
        Assert.Contains(DesktopInput.MoveTo(110, 70), driver.Sent);
        Assert.Contains(DesktopInput.Type("!"), driver.Sent);
        Assert.Equal("new", Assert.Single(driver.ControlCalls, call => call.Execute).Value);
    }

    [Fact]
    public async Task Invalid_replacements_reject_the_group_before_input_even_after_activation()
    {
        var (driver, tools, frame) = await ControlWindow();
        var display = (await Call(tools, DesktopToolCopy.Screenshot))["frame"]!.ToString();
        Assert.Equal("invalid_arguments", (await Fails(tools, DesktopToolCopy.Action, Action(display, Replace("")))).Code);
        foreach (var first in new[] { ClickControl(), new JsonObject { ["type"] = "type", ["text"] = "never" } })
            Assert.Equal("no_text_field", (await Fails(tools, DesktopToolCopy.Action, Action(frame, first, Replace("x")))).Code);
        Assert.DoesNotContain(driver.ControlCalls, call => call.Execute);
        Assert.Equal(2, driver.Activated.Count);
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public async Task Covered_field_is_hit_tested_after_activation_before_any_replacement()
    {
        var (driver, tools, frame) = await ControlWindow();
        driver.OnControl = (_, _, value, execute) => driver.Activated.Count == 0 ? DesktopControlResult.Unavailable
            : execute ? DesktopControlResult.Verified : DesktopControlResult.Available;
        var receipt = await Call(tools, DesktopToolCopy.Action, Action(frame, Replace("first\nsecond")));
        Assert.Equal("foreground", receipt["method"]!.ToString());
        Assert.Equal("first\nsecond", Assert.Single(driver.ControlCalls, call => call.Execute).Value);
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public async Task Single_line_field_rejects_newlines_before_a_group_is_sent()
    {
        var (driver, tools, frame) = await ControlWindow();
        driver.OnControl = (_, _, value, _) => value?.Contains('\n') == true ? DesktopControlResult.SingleLine : DesktopControlResult.Available;
        var error = await Fails(tools, DesktopToolCopy.Action, Action(frame, ClickControl(), Replace("a\r\nb")));
        Assert.Equal("invalid_arguments", error.Code);
        Assert.DoesNotContain(driver.ControlCalls, call => call.Execute);
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public async Task Modal_dialog_stops_background_and_foreground_actions_before_input()
    {
        var (driver, tools, frame) = await ControlWindow();
        driver.Blocked = true;
        foreach (var action in new[] { Replace("blocked"), new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("escape") } })
            Assert.Equal("window_blocked_by_dialog", (await Fails(tools, DesktopToolCopy.Action, Action(frame, action))).Code);
        Assert.Empty(driver.ControlCalls);
        Assert.Empty(driver.Activated);
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public void Windows_application_grants_follow_versioned_release_directories_only()
    {
        var first = DesktopAccess.WindowsAppId(@"C:\Programs\Editor\app-1.2.3\edit.exe");
        Assert.Equal(first, DesktopAccess.WindowsAppId(@"C:\Programs\Editor\app-2.4\edit.exe"));
        Assert.NotEqual(first, DesktopAccess.WindowsAppId(@"C:\Programs\Editor\app-release\edit.exe"));
        Assert.NotEqual(first, DesktopAccess.WindowsAppId(@"C:\Programs\Other\app-1.2.3\edit.exe"));
    }

    [Fact]
    public async Task Press_without_a_reply_counts_once_and_stops_the_group()
    {
        var (driver, tools, frame) = await ControlWindow();
        driver.OnControl = (_, _, value, execute) => !execute ? DesktopControlResult.Available
            : value is null ? DesktopControlResult.SentWithoutReply : DesktopControlResult.Verified;
        var receipt = await Call(tools, DesktopToolCopy.Action, Action(frame, Replace("draft"), ClickControl(), ClickControl()));
        Assert.Equal(("background", 2), (receipt["method"]!.ToString(), receipt["performed"]!.GetValue<int>()));
        Assert.False(receipt.ContainsKey("verified"));
        Assert.NotNull(receipt["message"]);
        Assert.Equal(2, driver.ControlCalls.Count(call => call.Execute));
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public async Task Control_failure_stops_the_group_without_retrying_or_sending_global_input()
    {
        var (driver, tools, frame) = await ControlWindow();
        driver.OnControl = (_, _, value, execute) => !execute ? DesktopControlResult.Available
            : value == "fail" ? DesktopControlResult.Failed : DesktopControlResult.Sent;
        var error = await Fails(tools, DesktopToolCopy.Action, Action(frame, ClickControl(), Replace("fail"), ClickControl()));
        Assert.Equal("control_failed", error.Code);
        Assert.Contains("actions[0] was performed", error.Message);
        Assert.Equal(2, driver.ControlCalls.Count(call => call.Execute));
        Assert.Empty(driver.Activated);
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public async Task Window_action_rejects_invalid_groups_before_activating_and_reports_window_changes()
    {
        var driver = new FakeDriver();
        var window = Window(left: 50, top: 60, width: 800, height: 400, scale: 1.0, minimized: false);
        driver.OpenWindows.Add(window);
        var tools = Tools(driver);
        var frame = (await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id }))["frame"]!.ToString();
        JsonObject Click() => new() { ["type"] = "click", ["x"] = 10, ["y"] = 10 };

        // The whole group is checked before the window is activated.
        var invalid = await Fails(
            tools,
            DesktopToolCopy.Action,
            Action(frame, Click(), new JsonObject { ["type"] = "move", ["x"] = 800, ["y"] = 10 })
        );
        Assert.Equal("invalid_arguments", invalid.Code);
        Assert.Contains("actions[1]", invalid.Message);
        Assert.Empty(driver.Activated);
        Assert.Empty(driver.Sent);

        // Moving and renaming keep the frame usable; a new size or scale does not.
        foreach (var changed in new[]
        {
            window with { Width = 801 },
            window with { Height = 401 },
            window with { Scale = 1.5 },
        })
        {
            driver.OpenWindows[0] = changed;
            Assert.Equal("window_changed", (await Fails(tools, DesktopToolCopy.Action, Action(frame, Click()))).Code);
            Assert.Empty(driver.Activated);
        }

        driver.OpenWindows[0] = window with { Minimized = true };
        Assert.Equal("window_minimized", (await Fails(tools, DesktopToolCopy.Action, Action(frame, Click()))).Code);
        Assert.Empty(driver.Activated);

        driver.OpenWindows.Clear();
        Assert.Equal("window_unavailable", (await Fails(tools, DesktopToolCopy.Action, Action(frame, Click()))).Code);
        // The same native number in another process must not inherit the old ID.
        driver.OpenWindows.Add(new DesktopWindow(window.Handle, window.ProcessId + 1, window.Application, window.Title, false, window.Left, window.Top, window.Width, window.Height, window.Scale));
        Assert.Equal("window_unavailable", (await Fails(tools, DesktopToolCopy.Action, Action(frame, Click()))).Code);
        Assert.Empty(driver.Activated);
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public async Task Window_action_stops_when_the_window_loses_the_foreground_and_releases_what_it_held()
    {
        var driver = new FakeDriver();
        var window = Window(left: 10, top: 20, width: 800, height: 600);
        driver.OpenWindows.Add(window);
        var tools = Tools(driver);
        var frame = (await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id }))["frame"]!.ToString();
        JsonObject Click() => new() { ["type"] = "click", ["x"] = 100, ["y"] = 200 };

        driver.Foreground = (_, _) => false;
        Assert.Equal("window_activation_failed", (await Fails(tools, DesktopToolCopy.Action, Action(frame, Click()))).Code);
        Assert.Empty(driver.Sent);

        // An unrelated window covers the destination before the move.
        driver.Foreground = (_, point) => point != (110, 220);
        Assert.Equal("window_not_foreground", (await Fails(tools, DesktopToolCopy.Action, Action(frame, Click()))).Code);
        Assert.Empty(driver.Sent);

        // The point becomes covered between moving and pressing, or before scrolling.
        foreach (var action in new[] { Click(), new JsonObject { ["type"] = "scroll", ["x"] = 100, ["y"] = 200, ["direction"] = "up" } })
        {
            driver.Sent.Clear();
            driver.Foreground = (_, point) => driver.Sent.Count == 0 || point != (110, 220);
            Assert.Equal("window_not_foreground", (await Fails(tools, DesktopToolCopy.Action, Action(frame, action))).Code);
            Assert.Equal([DesktopInput.MoveTo(110, 220)], driver.Events);
        }

        // A shortcut that closes the window on key-down still finishes its releases.
        driver.Sent.Clear();
        driver.Foreground = (_, _) => !driver.Sent.Contains(DesktopInput.KeyDown("f4"));
        var closed = await Call(tools, DesktopToolCopy.Action, Action(frame,
            new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("alt", "f4") }));
        Assert.Equal(1, (int)closed["performed"]!);
        Assert.Equal(DesktopInput.KeyUp("alt"), driver.Events.Last());

        // A focus loss during the click releases the held button and stops the group.
        driver.Sent.Clear();
        driver.Foreground = (_, _) => !driver.Sent.Any(input => input.Kind == DesktopInputKind.ButtonDown);
        var lost = await Fails(tools, DesktopToolCopy.Action, Action(frame, Click(), Click()));
        Assert.Equal("window_not_foreground", lost.Code);
        Assert.Contains("actions[0] was performed.", lost.Message);
        Assert.Equal(
            [DesktopInput.MoveTo(110, 220), DesktopInput.Down(DesktopButton.Left), DesktopInput.Up(DesktopButton.Left)],
            driver.Events
        );
    }

    [Fact]
    public async Task Annotations_reject_window_frames_and_leave_display_marks_untouched()
    {
        var driver = new FakeDriver();
        var window = Window();
        driver.OpenWindows.Add(window);
        var tools = Tools(driver);
        var displayFrame = (await Call(tools, DesktopToolCopy.Screenshot))["frame"]!.ToString();
        await Call(
            tools,
            DesktopToolCopy.Annotate,
            new JsonObject
            {
                ["frame"] = displayFrame,
                ["marks"] = new JsonArray(new JsonObject { ["type"] = "circle", ["x"] = 1, ["y"] = 2 }),
            }
        );
        var layer = driver.Visible;
        Assert.NotNull(layer);

        var windowFrame = (await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id }))["frame"]!.ToString();
        var rejected = await Fails(
            tools,
            DesktopToolCopy.Annotate,
            new JsonObject
            {
                ["frame"] = windowFrame,
                ["marks"] = new JsonArray(new JsonObject { ["type"] = "circle", ["x"] = 1, ["y"] = 2 }),
            }
        );
        Assert.Equal("invalid_arguments", rejected.Code);
        Assert.Contains("display", rejected.Message);
        Assert.Same(layer, driver.Visible);
    }

    [Fact]
    public async Task Concurrent_groups_never_interleave()
    {
        var driver = new FakeDriver();
        var tools = Tools(driver, (_, token) => Task.Delay(1, token));
        var frame = (await Call(tools, DesktopToolCopy.Screenshot))["frame"]!.ToString();
        var groups = new[] { "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
            .Select(text => tools.Execute(DesktopToolCopy.Action, Action(frame, new JsonObject { ["type"] = "type", ["text"] = text }), default))
            .ToArray();
        await Task.WhenAll(groups);
        var typed = string.Concat(driver.Events.Select(input => input.Text));
        Assert.Matches("^(a+b+|b+a+)$", typed);
    }

    [Fact]
    public async Task The_client_advertises_host_tools_dispatches_them_and_honors_tool_call_cancel()
    {
        using var root = new TempDirectory();
        await using var peer = await NodeCorePeer.Start();
        var driver = new FakeDriver();
        var window = Window();
        driver.OpenWindows.Add(window);
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tools = Tools(
            driver,
            async (milliseconds, token) =>
            {
                if (milliseconds == 2000)
                {
                    started.TrySetResult();
                    await Task.Delay(Timeout.Infinite, token);
                }
            }
        );
        await using var client = new NodeCoreClient(peer.Url, root.Path, options => options with { HostTools = tools }).Start();
        var socket = await peer.Accept();
        var registration = await socket.Register();
        var names = registration["capabilities"]!["tools"]!.AsArray().Select(tool => tool!["name"]!.ToString()).ToArray();
        Assert.Equal(1, (int)registration["capabilities"]!["services"]!["desktop-sharing"]!);
        await socket.Send(new JsonObject
        {
            ["type"] = "node_service_request", ["requestId"] = "sharing", ["service"] = "desktop-sharing",
            ["operation"] = "mode", ["args"] = new JsonObject(),
        });
        var mode = await socket.Next("node_service_response");
        Assert.Equal("all", mode["result"]!["mode"]!.ToString());
        Assert.Null(mode["result"]!["windows"]);
        Assert.Contains("desktop_status", names);
        Assert.Contains("desktop_windows", names);
        Assert.Contains("desktop_screenshot", names);
        Assert.Contains("desktop_action", names);
        Assert.Contains("desktop_annotate", names);
        Assert.Contains("read", names);

        await socket.Send(new JsonObject { ["type"] = "tool_call", ["callId"] = "c0", ["tool"] = "desktop_windows", ["args"] = new JsonObject(), ["agentName"] = "main" });
        var listed = await socket.Next("tool_call_response");
        Assert.Equal("c0", listed["callId"]!.ToString());
        Assert.Equal(window.Id, listed["result"]!["windows"]!.AsArray()[0]!["id"]!.ToString());

        await socket.Send(new JsonObject { ["type"] = "tool_call", ["callId"] = "c1", ["tool"] = "desktop_screenshot", ["args"] = new JsonObject(), ["agentName"] = "main" });
        var shot = await socket.Next("tool_call_response");
        Assert.Equal("c1", shot["callId"]!.ToString());
        var frame = shot["result"]!["frame"]!.ToString();

        await socket.Send(
            new JsonObject
            {
                ["type"] = "tool_call",
                ["callId"] = "c2",
                ["tool"] = "desktop_action",
                ["args"] = Action(frame, new JsonObject { ["type"] = "wait", ["ms"] = 2000 }),
                ["agentName"] = "main",
            }
        );
        await started.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await socket.Send(new JsonObject { ["type"] = "tool_call_cancel", ["callId"] = "c2" });
        var cancelled = await socket.Next("tool_call_error");
        Assert.Equal("c2", cancelled["callId"]!.ToString());

        await socket.Send(new JsonObject { ["type"] = "tool_call", ["callId"] = "c3", ["tool"] = "desktop_action", ["args"] = Action("f000000", new JsonObject { ["type"] = "wait", ["ms"] = 1 }), ["agentName"] = "main" });
        var expired = await socket.Next("tool_call_error");
        Assert.Equal("frame_expired", expired["error"]!["code"]!.ToString());
        Assert.StartsWith("frame_expired: ", expired["error"]!["message"]!.ToString());
    }

    [Fact]
    public async Task Desktop_access_is_per_connection_and_persists()
    {
        using var root = new TempDirectory();
        var paths = NodeAppPaths.Under(root.Path);
        Directory.CreateDirectory(paths.State);
        var selected = new DesktopAccess(DesktopMode.Selected) { Apps = [new DesktopApp("app.two", "Two")] };
        var entries = new NodeAppConnectionSettings[]
        {
            new("https://one.example", "one") { Paused = true },
            new("https://two.example", "two") { Id = "abcdef", Paused = true, Folder = "two.example", Access = selected },
        };
        new NodeAppSettings { Connections = entries }.Save(paths.Settings);
        foreach (var entry in entries)
            await new NodeCredentialFile(Path.Combine(paths.ConnectionState(entry), "credential.json")).Save(
                new NodeCredential(entry.NodeId, "synthetic-" + entry.Id) { BaseUrl = entry.BaseUrl }
            );
        using var log = new NodeAppLog(paths.Logs);
        var options = new NodeAppOptions(
            paths,
            "credential.json",
            file => new NodeCredentialFile(file),
            new NoLoginStart(),
            NodeAppPlatform.Windows,
            NodeAppStrings.English,
            log
        )
        {
            Desktop = new FakeDriver(),
        };
        await using (var app = new NodeAppController(options))
        {
            await app.Start();
            var (first, second) = (app.Connections[0], app.Connections[1]);
            Assert.NotNull(first.Desktop);
            Assert.NotNull(second.Desktop);
            Assert.NotSame(first.Desktop, second.Desktop);
            Assert.True(first.Desktop!.Enabled);
            Assert.Equal(DesktopMode.Selected, second.Desktop!.Access.Mode);
            Assert.Equal(new DesktopApp("app.two", "Two"), Assert.Single(second.Desktop!.Access.Apps));
            // Turning one connection off leaves the other's access and the saved file entry alone.
            first.Desktop!.ChangeAccess(a => a with { Mode = DesktopMode.Off });
            Assert.False(first.Desktop!.Enabled);
            Assert.True(second.Desktop!.Enabled);
            Assert.Equal(DesktopMode.Selected, second.Desktop!.Access.Mode);
            var saved = NodeAppSettings.Load(paths.Settings);
            Assert.Equal(DesktopMode.Off, saved.Connection(first.Id)!.Access.Mode);
            Assert.Equal(DesktopMode.Selected, saved.Connection(second.Id)!.Access.Mode);
            Assert.Equal(new DesktopApp("app.two", "Two"), Assert.Single(saved.Connection(second.Id)!.Access.Apps));
            Assert.False(saved.DesktopControl);
        }
        await using (var reopened = new NodeAppController(options))
        {
            await reopened.Start();
            var (first, second) = (reopened.Connections[0], reopened.Connections[1]);
            Assert.Equal(DesktopMode.Off, first.Desktop!.Access.Mode);
            Assert.Equal(
                "desktop_off",
                (await Assert.ThrowsAsync<HostToolException>(() => first.Desktop!.Execute(DesktopToolCopy.Screenshot, null, default))).Code
            );
            Assert.Equal(DesktopMode.Selected, second.Desktop!.Access.Mode);
            Assert.Equal(
                "window_required",
                (await Assert.ThrowsAsync<HostToolException>(() => second.Desktop!.Execute(DesktopToolCopy.Screenshot, null, default))).Code
            );
            // The old global switch is true only while every connection shares the whole desktop.
            first.Desktop!.ChangeAccess(a => a with { Mode = DesktopMode.All });
            Assert.False(NodeAppSettings.Load(paths.Settings).DesktopControl);
            second.Desktop!.ChangeAccess(a => a with { Mode = DesktopMode.All });
        }
        Assert.True(NodeAppSettings.Load(paths.Settings).DesktopControl);
        // Without a driver the connections have no desktop tools.
        await using var plain = new NodeAppController(options with { Desktop = null });
        await plain.Start();
        Assert.All(plain.Connections, connection => Assert.Null(connection.Desktop));
    }

    private sealed class NoLoginStart : INodeAppLoginStart
    {
        public bool IsEnabled => false;
        public void SetEnabled(bool value) { }
        public void ApplyDefault() { }
    }

    [Fact]
    public async Task Picker_confirms_app_access_and_preserves_choices_across_mode_changes()
    {
        var driver = new FakeDriver();
        var window = Window(appId: "app.editor");
        driver.OpenWindows.Add(window);
        var tools = Tools(driver);
        var menu = new DesktopSharing(tools, "example");
        Task Select(int index, bool accept, int choice = 0) => menu.Run(menu.Menu().Children[index],
            rows => Assert.Single(rows).Children[choice], _ => Task.FromResult(accept));
        await Select(1, false);
        Assert.Equal(DesktopMode.All, tools.Access.Mode);
        await Select(1, true);
        await Select(4, false);
        Assert.Single(tools.Access.Windows);
        await Select(4, false, 1);
        Assert.Empty(tools.Access.Apps);
        await Select(4, true, 1);
        await Select(0, false);
        await Select(1, true);
        Assert.Single(tools.Access.Windows);
        Assert.Single(tools.Access.Apps);
        var stopAll = menu.Menu().Children.Last().Children.Last();
        await menu.Run(stopAll, _ => null, _ => Task.FromResult(false));
        Assert.Empty(tools.Access.Windows);
        Assert.Empty(tools.Access.Apps);
    }

    [Fact]
    public async Task Sharing_service_lists_pickable_apps_and_updates_selected_grants()
    {
        var driver = new FakeDriver();
        var editor = Window(handle: 0x501, processId: 0x51, application: "Editor", title: "notes.txt", appId: "app.editor");
        var viewer = Window(handle: 0x502, processId: 0x52, application: "Viewer", title: "readme");
        driver.OpenWindows.AddRange([editor, viewer]);
        var tools = Tools(driver);
        tools.ChangeAccess(_ => new DesktopAccess(DesktopMode.Selected));

        var status = await tools.ManageSharing("status", new JsonObject(), default);
        Assert.Equal("selected", status["mode"]!.ToString());
        Assert.Empty(status["windows"]!.AsArray());
        Assert.Empty(status["apps"]!.AsArray());

        var windows = (await tools.ManageSharing("windows", new JsonObject(), default))["windows"]!.AsArray();
        var editorEntry = windows.Single(entry => entry!["id"]!.ToString() == editor.Id);
        Assert.Equal("app.editor", editorEntry!["appId"]!.ToString());
        Assert.True((bool)editorEntry["canShareApp"]!);
        var viewerEntry = windows.Single(entry => entry!["id"]!.ToString() == viewer.Id);
        Assert.False((bool)viewerEntry!["canShareApp"]!);
        Assert.Null(viewerEntry["appId"]);

        var shared = await tools.ManageSharing("share", new JsonObject { ["window"] = editor.Id, ["scope"] = "app" }, default);
        var app = Assert.Single(shared["apps"]!.AsArray());
        Assert.Equal("app.editor", app!["id"]!.ToString());
        Assert.Equal("Editor", app["name"]!.ToString());

        var stopped = await tools.ManageSharing("stop", new JsonObject { ["scope"] = "app", ["id"] = "app.editor" }, default);
        Assert.Empty(stopped["apps"]!.AsArray());
    }

    [Fact]
    public async Task Sharing_service_refuses_changes_when_off_but_still_stops_grants()
    {
        var driver = new FakeDriver();
        var editor = Window(handle: 0x511, processId: 0x53, application: "Editor", title: "notes.txt", appId: "app.editor");
        driver.OpenWindows.Add(editor);
        var tools = Tools(driver);
        tools.ChangeAccess(_ => new DesktopAccess(DesktopMode.Selected)
        {
            Windows = [editor],
            Apps = [new DesktopApp("app.editor", "Editor")],
        });
        tools.ChangeAccess(current => current with { Mode = DesktopMode.Off });

        Assert.Equal(
            "desktop_access_changed",
            (await Assert.ThrowsAsync<HostToolException>(() => tools.ManageSharing("windows", new JsonObject(), default))).Code
        );
        Assert.Equal(
            "desktop_access_changed",
            (await Assert.ThrowsAsync<HostToolException>(() => tools.ManageSharing(
                "share",
                new JsonObject { ["window"] = editor.Id, ["scope"] = "app" },
                default
            ))).Code
        );

        var stopped = await tools.ManageSharing("stop", new JsonObject { ["scope"] = "app", ["id"] = "app.editor" }, default);
        Assert.Equal("off", stopped["mode"]!.ToString());
        Assert.Empty(stopped["apps"]!.AsArray());
    }

    [Fact]
    public async Task Access_modes_are_reported_and_selected_shares_windows_and_apps()
    {
        var driver = new FakeDriver();
        var editor = Window(handle: 0x201, processId: 0x21, application: "Editor", title: "notes.txt", appId: "app.editor");
        var editor2 = Window(handle: 0x202, processId: 0x21, application: "Editor", title: "draft.txt", appId: "app.editor");
        var terminal = Window(handle: 0x301, processId: 0x31, application: "Terminal", title: "build", appId: "app.terminal");
        var terminal2 = Window(handle: 0x302, processId: 0x31, application: "Terminal", title: "shell", appId: "app.terminal");
        var calculator = Window(handle: 0x401, processId: 0x41, application: "Calculator", title: "calc", appId: "app.calc");
        driver.OpenWindows.AddRange([editor, editor2, terminal, terminal2, calculator]);
        var tools = Tools(driver);

        // All: every window and the displays.
        var status = await Call(tools, DesktopToolCopy.Status);
        Assert.Equal("all", status["mode"]!.ToString());
        Assert.Equal(5, (await Call(tools, DesktopToolCopy.Windows))["windows"]!.AsArray().Count);
        Assert.Equal("d1", (await Call(tools, DesktopToolCopy.Screenshot))["display"]!.ToString());

        // Selected: one window by ID and every window of a shared application, nothing else.
        tools.ChangeAccess(_ => new DesktopAccess(DesktopMode.Selected)
        {
            Windows = [editor],
            Apps = [new DesktopApp("app.terminal", "Terminal")],
        });
        Assert.True(tools.Enabled);
        status = await Call(tools, DesktopToolCopy.Status);
        Assert.True((bool)status["enabled"]!);
        Assert.True((bool)status["ready"]!);
        Assert.Equal("selected", status["mode"]!.ToString());
        Assert.Null(status["displays"]);
        Assert.Equal(
            [editor.Id, terminal.Id, terminal2.Id],
            (await Call(tools, DesktopToolCopy.Windows))["windows"]!.AsArray().Select(entry => entry!["id"]!.ToString())
        );
        var shot = await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = terminal.Id });
        var frame = shot["frame"]!.ToString();
        Assert.Equal(terminal.Id, shot["window"]!.ToString());
        Assert.Equal("window_unavailable", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = editor2.Id })).Code);
        Assert.Equal("window_unavailable", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = calculator.Id })).Code);
        Assert.Equal("window_required", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject())).Code);
        Assert.Equal("window_required", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject { ["display"] = "d1" })).Code);
        var marks = new JsonArray(new JsonObject { ["type"] = "circle", ["x"] = 1, ["y"] = 1 });
        Assert.Equal(
            "window_required",
            (await Fails(tools, DesktopToolCopy.Annotate, new JsonObject { ["frame"] = frame, ["marks"] = marks })).Code
        );
        Assert.Equal(
            "window_required",
            (await Fails(tools, DesktopToolCopy.Annotate, new JsonObject { ["marks"] = new JsonArray() })).Code
        );
        Assert.Null(driver.Visible);
        // A shared window's frame still drives foreground input.
        var receipt = await Call(
            tools,
            DesktopToolCopy.Action,
            Action(frame, new JsonObject { ["type"] = "click", ["x"] = 10, ["y"] = 10 })
        );
        Assert.Equal(("foreground", 1), (receipt["method"]!.ToString(), (int)receipt["performed"]!));
        Assert.Equal([terminal], driver.Activated);

        // Off: no tools at all.
        tools.ChangeAccess(a => a with { Mode = DesktopMode.Off });
        status = await Call(tools, DesktopToolCopy.Status);
        Assert.Equal(
            ("off", false, false, "off"),
            (status["mode"]!.ToString(), (bool)status["enabled"]!, (bool)status["ready"]!, status["reason"]!.ToString())
        );
        Assert.Null(status["displays"]);
        Assert.Equal("desktop_off", (await Fails(tools, DesktopToolCopy.Screenshot, new JsonObject())).Code);
    }

    [Fact]
    public async Task Closed_shared_window_is_forgotten_and_its_frame_stops_working()
    {
        var driver = new FakeDriver();
        var window = Window(handle: 0x210, processId: 0x33, application: "Editor", title: "notes.txt", appId: "app.editor");
        driver.OpenWindows.Add(window);
        var tools = Tools(driver);
        tools.ChangeAccess(_ => new DesktopAccess(DesktopMode.Selected) { Windows = [window] });
        var frame = (await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id }))["frame"]!.ToString();
        Assert.Single((await Call(tools, DesktopToolCopy.Windows))["windows"]!.AsArray());

        // Listing after the window closed drops its grant.
        driver.OpenWindows.Clear();
        Assert.Empty((await Call(tools, DesktopToolCopy.Windows))["windows"]!.AsArray());
        Assert.Empty(tools.Access.Windows);
        // The same window coming back does not inherit the old grant, and the old frame can't reach it.
        driver.OpenWindows.Add(window);
        Assert.Empty((await Call(tools, DesktopToolCopy.Windows))["windows"]!.AsArray());
        Assert.Equal(
            "window_unavailable",
            (await Fails(tools, DesktopToolCopy.Action, Action(frame, new JsonObject { ["type"] = "click", ["x"] = 1, ["y"] = 1 }))).Code
        );
        Assert.Empty(driver.Activated);
        Assert.Empty(driver.Sent);
    }

    [Fact]
    public async Task Narrowing_selected_access_cancels_a_running_action_and_forgets_frames()
    {
        var driver = new FakeDriver();
        var held = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var tools = Tools(
            driver,
            async (milliseconds, token) =>
            {
                if (milliseconds == 1500)
                {
                    held.TrySetResult();
                    await Task.Delay(Timeout.Infinite, token);
                }
            }
        );
        var window = Window(handle: 0x220, processId: 0x44, application: "Editor", title: "notes.txt", appId: "app.editor");
        driver.OpenWindows.Add(window);
        tools.ChangeAccess(_ => new DesktopAccess(DesktopMode.Selected) { Windows = [window] });
        var frame = (await Call(tools, DesktopToolCopy.Screenshot, new JsonObject { ["window"] = window.Id }))["frame"]!.ToString();
        var running = tools.Execute(
            DesktopToolCopy.Action,
            Action(
                frame,
                new JsonObject { ["type"] = "keypress", ["keys"] = new JsonArray("enter") },
                new JsonObject { ["type"] = "wait", ["ms"] = 1500 },
                new JsonObject { ["type"] = "type", ["text"] = "never" }
            ),
            default
        );
        await held.Task.WaitAsync(TimeSpan.FromSeconds(5));
        tools.ChangeAccess(a => a with { Windows = [] });
        var error = await Assert.ThrowsAsync<HostToolException>(() => running);
        Assert.Equal("desktop_access_changed", error.Code);
        Assert.Contains("actions[0] was performed.", error.Message);
        Assert.DoesNotContain(driver.Events, input => input.Kind == DesktopInputKind.Text);
        Assert.Equal("frame_expired", (await Fails(tools, DesktopToolCopy.Action, Action(frame, new JsonObject { ["type"] = "wait", ["ms"] = 1 }))).Code);
    }

    [Fact]
    public async Task Scopes_keep_their_own_access_and_frames()
    {
        var driver = new FakeDriver();
        var first = Tools(driver);
        var second = first.Scope();
        JsonObject Wait() => new() { ["type"] = "wait", ["ms"] = 1 };
        var frame = (await Call(first, "desktop_screenshot"))["frame"]!.ToString();
        // Another scope's screenshots don't push this scope's frame out, and it can't use it.
        for (var index = 0; index < DesktopTools.KeptFrames + 1; index++)
            await Call(second, "desktop_screenshot");
        Assert.Equal("frame_expired", (await Fails(second, "desktop_action", Action(frame, Wait()))).Code);
        Assert.Equal(1, (int)(await Call(first, "desktop_action", Action(frame, Wait())))["performed"]!);
        // Turning desktop control off on one connection leaves the other's access and frames alone.
        first.ChangeAccess(a => a with { Mode = DesktopMode.Off });
        Assert.False(first.Enabled);
        Assert.True(second.Enabled);
        Assert.Equal(DesktopMode.All, second.Access.Mode);
        Assert.Equal("desktop_off", (await Fails(first, "desktop_screenshot", new JsonObject())).Code);
        var other = (await Call(second, "desktop_screenshot"))["frame"]!.ToString();
        Assert.Equal(1, (int)(await Call(second, "desktop_action", Action(other, Wait())))["performed"]!);
        // Growing back restores only the first; its old frames were forgotten when it turned off.
        first.ChangeAccess(a => a with { Mode = DesktopMode.All });
        Assert.True(first.Enabled);
        Assert.Equal("frame_expired", (await Fails(first, "desktop_action", Action(frame, Wait()))).Code);
        // A restricted scope doesn't restrict the other scope's display access.
        first.ChangeAccess(a => a with { Mode = DesktopMode.Selected });
        Assert.Equal("window_required", (await Fails(first, "desktop_screenshot", new JsonObject())).Code);
        Assert.Equal("d1", (await Call(second, "desktop_screenshot"))["display"]!.ToString());
    }

    [Fact]
    public async Task Scopes_share_one_input_lane()
    {
        var driver = new FakeDriver();
        var release = new TaskCompletionSource();
        var waiting = new TaskCompletionSource();
        var first = Tools(
            driver,
            async (ms, token) =>
            {
                if (ms == 500)
                {
                    waiting.TrySetResult();
                    await release.Task.WaitAsync(token);
                }
            }
        );
        var second = first.Scope();
        var frame = (await Call(first, "desktop_screenshot"))["frame"]!.ToString();
        var other = (await Call(second, "desktop_screenshot"))["frame"]!.ToString();
        var holding = Call(first, "desktop_action", Action(frame, new JsonObject { ["type"] = "wait", ["ms"] = 500 }));
        await waiting.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var queued = Call(second, "desktop_action", Action(other, new JsonObject { ["type"] = "click", ["x"] = 1, ["y"] = 1 }));
        await Task.Delay(100);
        Assert.False(queued.IsCompleted);
        Assert.Empty(driver.Sent);
        release.SetResult();
        await holding;
        await queued;
        Assert.NotEmpty(driver.Sent);
    }

    [Fact]
    public void Definitions_are_stable_schemas_for_the_desktop_tools()
    {
        var tools = Tools(new FakeDriver());
        var definitions = tools.Definitions();
        Assert.Equal(
            ["desktop_status", "desktop_windows", "desktop_screenshot", "desktop_action", "desktop_annotate"],
            definitions.Select(definition => definition!["name"]!.ToString())
        );
        Assert.All(definitions, definition => Assert.Equal("object", definition!["parameters"]!["type"]!.ToString()));
        Assert.All(definitions, definition => Assert.True(tools.Handles(definition!["name"]!.ToString())));
        var windows = definitions[1]!["parameters"]!;
        Assert.Empty(windows["properties"]!.AsObject());
        Assert.Empty(windows["required"]!.AsArray());
        var screenshot = definitions[2]!["parameters"]!;
        Assert.Empty(screenshot["required"]!.AsArray());
        var screenshotProperties = screenshot["properties"]!.AsObject().Select(property => property.Key).ToArray();
        Assert.Contains("window", screenshotProperties);
        Assert.Contains("display", screenshotProperties);
        Assert.Contains("delayMs", screenshotProperties);
        var action = definitions[3]!["parameters"]!;
        Assert.Equal(["frame", "actions"], action["required"]!.AsArray().Select(name => name!.ToString()));
        Assert.Equal(
            DesktopActions.TypeNames,
            action["properties"]!["actions"]!["items"]!["properties"]!["type"]!["enum"]!.AsArray().Select(name => name!.ToString())
        );
        tools.ChangeAccess(a => a with { Mode = DesktopMode.Off });
        Assert.Equal(definitions.ToJsonString(), tools.Definitions().ToJsonString());
    }
}
