using System.Text.Json.Nodes;

namespace Foxwarm.DesktopControl;

// Definitions of the desktop_* tools: names and parameter schemas are the contract; the
// descriptions are model-facing copy owned by the coordinator (approved 2026-12-21).
internal static class DesktopToolCopy
{
    internal const string Status = "desktop_status";
    internal const string Windows = "desktop_windows";
    internal const string Screenshot = "desktop_screenshot";
    internal const string Action = "desktop_action";
    internal const string Annotate = "desktop_annotate";

    internal const string StatusDescription =
        "Report whether this computer's desktop can be observed and controlled now. Returns platform, mode, ready and, when not ready, a reason: off, no_interactive_desktop, disconnected, locked or secure_desktop, or on macOS screen_recording_required, accessibility_required or screen_recording_and_accessibility_required, which the person grants in System Settings › Privacy & Security. mode is off, selected (only windows and apps the person has shared; list them with desktop_windows) or all (the entire desktop). With only accessibility missing, screenshots still work but input does not. In all mode, each display has an id (d1 is the primary display), its position and its size in screen coordinates (points on macOS).";

    internal const string WindowsDescription =
        "List the open windows you can use on this computer. Returns each window's ID, application, title and, when known, whether it is minimized. In selected mode, only shared windows are listed; use desktop_request_access to ask for more.";

    internal const string ScreenshotDescription =
        "Capture one window, even if other windows cover it, or a whole display. Returns the image, its width and height, and a frame for desktop_action. A minimized window can't be captured. Some Windows dialogs have to be brought to the front to be captured; the result then has foreground: true. A display capture also returns the cursor position when the pointer is on it. In run_script, return the result or a dict containing it to see the image.";

    internal const string ScreenshotWindow =
        "Window ID from desktop_windows. Don't combine with display. Required in selected mode.";

    internal const string ScreenshotDisplay =
        "Display ID from desktop_status. Defaults to the primary display when window is omitted.";

    internal const string ScreenshotDelay =
        "Milliseconds to wait before capturing, 0 to 1000, for example to let a window finish drawing. Defaults to 0.";

    internal const string ActionDescription =
        "Send 1 to 8 mouse and keyboard actions in order. The whole group is checked before any input and stops at the first failure; nothing is undone or retried. With a window's frame, clicks on recognized controls and set_value run in the background when possible, without moving the pointer or taking focus; otherwise the window is brought to the front, and input stops if it loses focus. method reports which was used. verified appears only when the result was read back from the control. performed counts the actions sent, not their effect: take a new screenshot to check the result before continuing or retrying. Before typing, make sure the right field has focus. If the result has a message and performed is less than the number of actions, take a new screenshot before sending the rest.";

    internal const string ActionFrame =
        "Frame from desktop_screenshot. Coordinates are pixels from the image's top left. Take a new screenshot after the window is resized or the display layout changes.";

    internal const string ActionList =
        "Actions in order, each with a type: move {x, y}; click and double_click {x, y, button?, modifiers?}; drag {x, y, toX, toY, button?, modifiers?} from (x, y) to (toX, toY); scroll {x, y, direction, amount?}; keypress {keys}; type {text}; set_value {x, y, text}; wait {ms}. Up to 1024 characters of text per group.";

    internal const string ActionType = "The kind of action.";
    internal const string ActionX = "Horizontal position in screenshot pixels.";
    internal const string ActionY = "Vertical position in screenshot pixels.";
    internal const string ActionToX = "drag: horizontal end position in screenshot pixels.";
    internal const string ActionToY = "drag: vertical end position in screenshot pixels.";
    internal const string ActionButton = "Mouse button for click, double_click and drag. Defaults to left.";
    internal const string ActionModifiers = "Keys held during a click, double_click, drag or scroll. On macOS, win is Command (also cmd) and alt is Option (also option).";
    internal const string ActionDirection = "scroll: the direction to scroll the content under (x, y).";
    internal const string ActionAmount = "scroll: wheel notches, 1 to 20. Defaults to 3.";

    internal const string ActionKeys =
        "keypress: one key or a chord, modifiers first, such as [\"enter\"] or [\"ctrl\", \"shift\", \"t\"]. Keys are pressed in order and released in reverse. Names: ctrl, alt, shift, win, enter, escape, tab, space, backspace, delete, insert, home, end, pageup, pagedown, up, down, left, right, f1 to f24, capslock, menu, printscreen, or a single letter, digit or punctuation character. On macOS, win is Command (also cmd) and alt is Option (also option); backspace is the key labelled delete; insert, menu, printscreen and keys above f20 are not available.";

    internal const string ActionText =
        "type: literal text, any Unicode including CJK and emoji. No line breaks or tabs: press enter or tab with keypress. set_value: Replace the whole text of the field at this point. Works only with a window's frame. Fails with no_text_field if no editable field is recognized there; then click the field, select all and use type.";

    internal const string ActionWait = "wait: milliseconds to pause, 1 to 2000; at most 5000 per group.";

    internal const string AnnotateDescription =
        "Draw marks over this computer's desktop to point something out to the person at it, such as the button to click. Marks are click-through and never take focus or input. Each call replaces the marks shown on this desktop; they disappear after 60 seconds, and an empty marks list removes them at once. Coordinates are pixels of the screenshot named by frame. Returns shown, the number of marks drawn. Works only in all mode.";

    internal const string AnnotateFrame =
        "Frame from a display screenshot. Required unless marks is empty. Take a new screenshot after the display layout changes.";

    internal const string Marks =
        "Marks to show, up to 8, each with a type: circle {x, y} rings a point; box {x, y, toX, toY} outlines the rectangle between two corners; arrow {x, y, toX, toY} points from (x, y) to (toX, toY); text {x, y, text} writes a short label with its top left at (x, y). An empty list removes the marks.";

    internal const string MarkType = "The kind of mark.";
    internal const string MarkToX = "box and arrow: horizontal end position in screenshot pixels.";
    internal const string MarkToY = "box and arrow: vertical end position in screenshot pixels.";
    internal const string MarkText = "text: one line of at most 48 characters.";

    internal static JsonArray Definitions() =>
        new(
            new JsonObject
            {
                ["name"] = Status,
                ["description"] = StatusDescription,
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["properties"] = new JsonObject(),
                    ["required"] = new JsonArray(),
                },
            },
            new JsonObject
            {
                ["name"] = Windows,
                ["description"] = WindowsDescription,
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["properties"] = new JsonObject(),
                    ["required"] = new JsonArray(),
                },
            },
            new JsonObject
            {
                ["name"] = Screenshot,
                ["description"] = ScreenshotDescription,
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["properties"] = new JsonObject
                    {
                        ["window"] = new JsonObject { ["type"] = "string", ["description"] = ScreenshotWindow },
                        ["display"] = new JsonObject { ["type"] = "string", ["description"] = ScreenshotDisplay },
                        ["delayMs"] = new JsonObject
                        {
                            ["type"] = "integer",
                            ["minimum"] = 0,
                            ["maximum"] = DesktopTools.MaxDelay,
                            ["description"] = ScreenshotDelay,
                        },
                    },
                    ["required"] = new JsonArray(),
                },
            },
            new JsonObject
            {
                ["name"] = Action,
                ["description"] = ActionDescription,
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["properties"] = new JsonObject
                    {
                        ["frame"] = new JsonObject { ["type"] = "string", ["description"] = ActionFrame },
                        ["actions"] = new JsonObject
                        {
                            ["type"] = "array",
                            ["minItems"] = 1,
                            ["maxItems"] = DesktopActions.MaxActions,
                            ["description"] = ActionList,
                            ["items"] = ActionSchema(),
                        },
                    },
                    ["required"] = new JsonArray("frame", "actions"),
                },
            },
            new JsonObject
            {
                ["name"] = Annotate,
                ["description"] = AnnotateDescription,
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["properties"] = new JsonObject
                    {
                        ["frame"] = new JsonObject { ["type"] = "string", ["description"] = AnnotateFrame },
                        ["marks"] = new JsonObject
                        {
                            ["type"] = "array",
                            ["maxItems"] = DesktopAnnotations.MaxMarks,
                            ["description"] = Marks,
                            ["items"] = MarkSchema(),
                        },
                    },
                    ["required"] = new JsonArray("marks"),
                },
            }
        );

    private static JsonObject Number(string description) => new() { ["type"] = "number", ["description"] = description };
    private static JsonArray Names(IEnumerable<string> names) => new(names.Select(name => (JsonNode?)JsonValue.Create(name)).ToArray());

    private static JsonObject MarkSchema() =>
        new()
        {
            ["type"] = "object",
            ["properties"] = new JsonObject
            {
                ["type"] = new JsonObject { ["type"] = "string", ["enum"] = Names(DesktopAnnotations.Types), ["description"] = MarkType },
                ["x"] = Number(ActionX),
                ["y"] = Number(ActionY),
                ["toX"] = Number(MarkToX),
                ["toY"] = Number(MarkToY),
                ["text"] = new JsonObject { ["type"] = "string", ["maxLength"] = DesktopAnnotations.MaxText, ["description"] = MarkText },
            },
            ["required"] = new JsonArray("type", "x", "y"),
        };

    private static JsonObject ActionSchema()
    {
        return new JsonObject
        {
            ["type"] = "object",
            ["properties"] = new JsonObject
            {
                ["type"] = new JsonObject
                {
                    ["type"] = "string",
                    ["enum"] = Names(DesktopActions.TypeNames),
                    ["description"] = ActionType,
                },
                ["x"] = Number(ActionX),
                ["y"] = Number(ActionY),
                ["toX"] = Number(ActionToX),
                ["toY"] = Number(ActionToY),
                ["button"] = new JsonObject
                {
                    ["type"] = "string",
                    ["enum"] = Names(["left", "right", "middle"]),
                    ["description"] = ActionButton,
                },
                ["modifiers"] = new JsonObject
                {
                    ["type"] = "array",
                    ["items"] = new JsonObject { ["type"] = "string", ["enum"] = Names(DesktopKeys.ModifierNames) },
                    ["description"] = ActionModifiers,
                },
                ["direction"] = new JsonObject
                {
                    ["type"] = "string",
                    ["enum"] = Names(["up", "down", "left", "right"]),
                    ["description"] = ActionDirection,
                },
                ["amount"] = new JsonObject
                {
                    ["type"] = "integer",
                    ["minimum"] = 1,
                    ["maximum"] = DesktopActions.MaxScroll,
                    ["description"] = ActionAmount,
                },
                ["keys"] = new JsonObject
                {
                    ["type"] = "array",
                    ["items"] = new JsonObject { ["type"] = "string" },
                    ["minItems"] = 1,
                    ["maxItems"] = DesktopActions.MaxKeys,
                    ["description"] = ActionKeys,
                },
                ["text"] = new JsonObject { ["type"] = "string", ["description"] = ActionText },
                ["ms"] = new JsonObject
                {
                    ["type"] = "integer",
                    ["minimum"] = 1,
                    ["maximum"] = DesktopActions.MaxWait,
                    ["description"] = ActionWait,
                },
            },
            ["required"] = new JsonArray("type"),
        };
    }
}
