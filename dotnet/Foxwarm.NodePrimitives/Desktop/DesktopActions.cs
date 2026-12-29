using System.Text.Json.Nodes;

namespace Foxwarm.DesktopControl;

internal enum DesktopActionType
{
    Move,
    Click,
    DoubleClick,
    Drag,
    Scroll,
    Keypress,
    Type,
    Wait,
    SetValue,
}

// One validated step of a desktop_action group, in image pixels of its frame.
internal sealed record DesktopAction(DesktopActionType Type)
{
    internal double X { get; init; }
    internal double Y { get; init; }
    internal double ToX { get; init; }
    internal double ToY { get; init; }
    internal DesktopButton Button { get; init; }
    // Canonical modifier names held during a click, double click, drag or scroll.
    internal IReadOnlyList<string> Modifiers { get; init; } = [];
    // Canonical key names of a keypress, pressed in order and released in reverse.
    internal IReadOnlyList<string> Keys { get; init; } = [];
    internal string Direction { get; init; } = "";
    internal int Amount { get; init; }
    internal string Text { get; init; } = "";
    internal int Milliseconds { get; init; }
}

// A step of the input plan: an event, or a pause before the next one.
internal readonly record struct DesktopStep(DesktopInput? Input, int Delay)
{
    internal static DesktopStep Event(DesktopInput input) => new(input, 0);

    internal static DesktopStep Pause(int milliseconds) => new(null, milliseconds);
}

internal sealed class DesktopArgumentException(string message) : Exception(message);

// Parses and validates a desktop_action group completely before any input, and turns each
// action into low-level steps in screen coordinates.
internal static class DesktopActions
{
    internal const int MaxActions = 8;
    internal const int MaxTextUnits = 1024;
    internal const int MaxWait = 2000;
    internal const int MaxTotalWait = 5000;
    internal const int MaxScroll = 20;
    internal const int DefaultScroll = 3;
    internal const int MaxKeys = 5;

    internal static readonly IReadOnlyList<string> TypeNames =
        ["move", "click", "double_click", "drag", "scroll", "keypress", "type", "wait", "set_value"];

    private static readonly HashSet<string> Fields =
        ["type", "x", "y", "toX", "toY", "button", "modifiers", "direction", "amount", "keys", "text", "ms"];

    // Text chunk size for injection; cancellation is checked between chunks.
    internal const int TextChunk = 16;

    internal static IReadOnlyList<DesktopAction> Parse(
        JsonNode? value,
        DesktopFrame frame,
        Func<string, bool> canPress
    )
    {
        if (value is not JsonArray actions)
            throw new DesktopArgumentException("actions must be an array of 1 to " + MaxActions + " actions.");
        if (actions.Count is 0 or > MaxActions)
            throw new DesktopArgumentException("actions must contain 1 to " + MaxActions + " actions; got " + actions.Count + ".");
        var result = new List<DesktopAction>(actions.Count);
        var textUnits = 0;
        var waited = 0;
        for (var index = 0; index < actions.Count; index++)
        {
            var label = "actions[" + index + "]";
            if (actions[index] is not JsonObject item)
                throw new DesktopArgumentException(label + " must be an object.");
            foreach (var (key, _) in item)
                if (!Fields.Contains(key))
                    throw new DesktopArgumentException(label + " has an unknown field '" + key + "'.");
            var type = Text(item, "type", label) ?? throw new DesktopArgumentException(label + ".type is required: one of " + string.Join(", ", TypeNames) + ".");
            var action = type switch
            {
                "move" => new DesktopAction(DesktopActionType.Move),
                "click" => new DesktopAction(DesktopActionType.Click),
                "double_click" => new DesktopAction(DesktopActionType.DoubleClick),
                "drag" => new DesktopAction(DesktopActionType.Drag),
                "scroll" => new DesktopAction(DesktopActionType.Scroll),
                "keypress" => new DesktopAction(DesktopActionType.Keypress),
                "type" => new DesktopAction(DesktopActionType.Type),
                "set_value" when frame.Target is DesktopWindow => new DesktopAction(DesktopActionType.SetValue),
                "set_value" => throw new DesktopArgumentException(label + ": set_value requires a window screenshot."),
                "wait" => new DesktopAction(DesktopActionType.Wait),
                _ => throw new DesktopArgumentException(label + ".type '" + type + "' is not one of " + string.Join(", ", TypeNames) + "."),
            };
            var allowed = action.Type switch
            {
                DesktopActionType.Move => new[] { "x", "y" },
                DesktopActionType.Click or DesktopActionType.DoubleClick => ["x", "y", "button", "modifiers"],
                DesktopActionType.Drag => ["x", "y", "toX", "toY", "button", "modifiers"],
                DesktopActionType.Scroll => ["x", "y", "direction", "amount", "modifiers"],
                DesktopActionType.Keypress => ["keys"],
                DesktopActionType.Type => ["text"],
                DesktopActionType.SetValue => ["x", "y", "text"],
                _ => ["ms"],
            };
            foreach (var (key, _) in item)
                if (key != "type" && !allowed.Contains(key))
                    throw new DesktopArgumentException(label + ": '" + key + "' doesn't apply to " + type + ".");
            if (action.Type is not (DesktopActionType.Keypress or DesktopActionType.Type or DesktopActionType.Wait))
            {
                var (x, y) = Point(item, "x", "y", frame, label);
                action = action with { X = x, Y = y };
            }
            if (action.Type == DesktopActionType.Drag)
            {
                var (toX, toY) = Point(item, "toX", "toY", frame, label);
                action = action with { ToX = toX, ToY = toY };
            }
            if (action.Type is DesktopActionType.Click or DesktopActionType.DoubleClick or DesktopActionType.Drag)
                action = action with
                {
                    Button = Text(item, "button", label) switch
                    {
                        null or "left" => DesktopButton.Left,
                        "right" => DesktopButton.Right,
                        "middle" => DesktopButton.Middle,
                        var other => throw new DesktopArgumentException(label + ".button '" + other + "' is not left, right or middle."),
                    },
                };
            if (item.ContainsKey("modifiers"))
                action = action with { Modifiers = ModifierList(item["modifiers"], label, canPress) };
            switch (action.Type)
            {
                case DesktopActionType.Scroll:
                    var direction = Text(item, "direction", label) ?? throw new DesktopArgumentException(label + ".direction is required: up, down, left or right.");
                    if (direction is not ("up" or "down" or "left" or "right"))
                        throw new DesktopArgumentException(label + ".direction '" + direction + "' is not up, down, left or right.");
                    var amount = DefaultScroll;
                    if (item.ContainsKey("amount") && (!Integer(item["amount"], out amount) || amount < 1 || amount > MaxScroll))
                        throw new DesktopArgumentException(label + ".amount must be an integer from 1 to " + MaxScroll + ".");
                    action = action with { Direction = direction, Amount = amount };
                    break;
                case DesktopActionType.Keypress:
                    action = action with { Keys = KeyList(item["keys"], label, canPress) };
                    break;
                case DesktopActionType.Type:
                case DesktopActionType.SetValue:
                    var text = item["text"] is JsonValue textValue && textValue.TryGetValue<string>(out var literal) ? literal : null;
                    if (text is null || (text.Length == 0 && action.Type == DesktopActionType.Type))
                        throw new DesktopArgumentException(label + (action.Type == DesktopActionType.Type ? ".text must be a nonempty string." : ".text must be a string."));
                    CheckText(text, label, action.Type == DesktopActionType.SetValue);
                    textUnits += text.Length;
                    if (textUnits > MaxTextUnits)
                        throw new DesktopArgumentException("Total text in one group is limited to " + MaxTextUnits + " UTF-16 units; split it across calls.");
                    action = action with { Text = text };
                    break;
                case DesktopActionType.Wait:
                    if (!Integer(item["ms"], out var ms) || ms < 1 || ms > MaxWait)
                        throw new DesktopArgumentException(label + ".ms must be an integer from 1 to " + MaxWait + ".");
                    waited += ms;
                    if (waited > MaxTotalWait)
                        throw new DesktopArgumentException("waits in one group are limited to " + MaxTotalWait + " ms in total.");
                    action = action with { Milliseconds = ms };
                    break;
            }
            result.Add(action);
        }
        return result;
    }

    // The input steps of one action, in screen coordinates.
    internal static IReadOnlyList<DesktopStep> Plan(DesktopAction action, DesktopFrame frame)
    {
        var steps = new List<DesktopStep>();
        void Add(DesktopInput input) => steps.Add(DesktopStep.Event(input));
        void Wait(int milliseconds) => steps.Add(DesktopStep.Pause(milliseconds));
        void Hold()
        {
            foreach (var modifier in action.Modifiers)
                Add(DesktopInput.KeyDown(modifier));
            if (action.Modifiers.Count > 0)
                Wait(20);
        }
        void Release()
        {
            for (var index = action.Modifiers.Count - 1; index >= 0; index--)
                Add(DesktopInput.KeyUp(action.Modifiers[index]));
        }
        switch (action.Type)
        {
            case DesktopActionType.Move:
            {
                var (x, y) = frame.ToScreen(action.X, action.Y);
                Add(DesktopInput.MoveTo(x, y));
                break;
            }
            case DesktopActionType.Click or DesktopActionType.DoubleClick:
            {
                var (x, y) = frame.ToScreen(action.X, action.Y);
                Add(DesktopInput.MoveTo(x, y));
                Wait(30);
                Hold();
                var clicks = action.Type == DesktopActionType.DoubleClick ? 2 : 1;
                for (var click = 0; click < clicks; click++)
                {
                    if (click > 0)
                        Wait(60);
                    Add(DesktopInput.Down(action.Button) with { ClickCount = click + 1 });
                    Wait(30);
                    Add(DesktopInput.Up(action.Button) with { ClickCount = click + 1 });
                }
                Release();
                break;
            }
            case DesktopActionType.Drag:
            {
                var (x, y) = frame.ToScreen(action.X, action.Y);
                var (toX, toY) = frame.ToScreen(action.ToX, action.ToY);
                Add(DesktopInput.MoveTo(x, y));
                Wait(30);
                Hold();
                Add(DesktopInput.Down(action.Button));
                Wait(80);
                const int segments = 12;
                for (var segment = 1; segment <= segments; segment++)
                {
                    Add(DesktopInput.MoveTo(x + (toX - x) * segment / segments, y + (toY - y) * segment / segments));
                    Wait(20);
                }
                Wait(60);
                Add(DesktopInput.Up(action.Button));
                Release();
                break;
            }
            case DesktopActionType.Scroll:
            {
                var (x, y) = frame.ToScreen(action.X, action.Y);
                Add(DesktopInput.MoveTo(x, y));
                Wait(30);
                Hold();
                var sign = action.Direction is "up" or "right" ? 1 : -1;
                var horizontal = action.Direction is "left" or "right";
                for (var notch = 0; notch < action.Amount; notch++)
                {
                    if (notch > 0)
                        Wait(30);
                    Add(DesktopInput.Wheel(sign, horizontal));
                }
                Release();
                break;
            }
            case DesktopActionType.Keypress:
                foreach (var key in action.Keys)
                {
                    Add(DesktopInput.KeyDown(key));
                    Wait(15);
                }
                for (var index = action.Keys.Count - 1; index >= 0; index--)
                {
                    Add(DesktopInput.KeyUp(action.Keys[index]));
                    if (index > 0)
                        Wait(10);
                }
                break;
            case DesktopActionType.Type:
                var offset = 0;
                while (offset < action.Text.Length)
                {
                    var length = Math.Min(TextChunk, action.Text.Length - offset);
                    // Never split a surrogate pair across chunks.
                    if (offset + length < action.Text.Length && char.IsHighSurrogate(action.Text[offset + length - 1]))
                        length--;
                    if (offset > 0)
                        Wait(10);
                    Add(DesktopInput.Type(action.Text.Substring(offset, length)));
                    offset += length;
                }
                break;
            case DesktopActionType.Wait:
                Wait(action.Milliseconds);
                break;
        }
        return steps;
    }

    internal static (double X, double Y) Point(JsonObject item, string xName, string yName, DesktopFrame frame, string label)
    {
        if (!Number(item[xName], out var x) || !Number(item[yName], out var y))
            throw new DesktopArgumentException(label + "." + xName + " and ." + yName + " are required numbers in screenshot pixels.");
        if (!frame.Contains(x, y))
            throw new DesktopArgumentException(
                label + ": (" + Format(x) + ", " + Format(y) + ") is outside screenshot " + frame.Id + " (0 ≤ x < " + frame.ImageWidth + ", 0 ≤ y < " + frame.ImageHeight + ")."
            );
        return (x, y);
    }

    private static IReadOnlyList<string> ModifierList(JsonNode? value, string label, Func<string, bool> canPress)
    {
        if (value is not JsonArray list || list.Count > DesktopKeys.Modifiers.Count)
            throw new DesktopArgumentException(label + ".modifiers must be an array of modifier keys.");
        var result = new List<string>();
        foreach (var entry in list)
        {
            var name = entry is JsonValue text && text.TryGetValue<string>(out var raw) ? DesktopKeys.Normalize(raw) : null;
            if (name is null || !DesktopKeys.IsModifier(name))
                throw new DesktopArgumentException(label + ".modifiers must contain only ctrl, alt, shift, win, cmd or option.");
            if (!canPress(name))
                throw new DesktopArgumentException(label + ": the key '" + name + "' isn't available on this computer.");
            if (result.Contains(name))
                throw new DesktopArgumentException(label + ".modifiers lists '" + name + "' twice.");
            result.Add(name);
        }
        return result;
    }

    private static IReadOnlyList<string> KeyList(JsonNode? value, string label, Func<string, bool> canPress)
    {
        if (value is not JsonArray list || list.Count is 0 or > MaxKeys)
            throw new DesktopArgumentException(label + ".keys must be an array of 1 to " + MaxKeys + " key names, such as [\"ctrl\", \"s\"].");
        var result = new List<string>();
        for (var index = 0; index < list.Count; index++)
        {
            var raw = list[index] is JsonValue text && text.TryGetValue<string>(out var name) ? name : null;
            var key = DesktopKeys.Normalize(raw)
                ?? throw new DesktopArgumentException(label + ".keys[" + index + "] '" + raw + "' is not a key name. Use type for text.");
            if (result.Contains(key))
                throw new DesktopArgumentException(label + ".keys lists '" + key + "' twice.");
            if (!DesktopKeys.IsModifier(key) && index != list.Count - 1)
                throw new DesktopArgumentException(label + ".keys: only the last key may be a non-modifier, as in [\"ctrl\", \"shift\", \"t\"].");
            if (!canPress(key))
                throw new DesktopArgumentException(label + ": the key '" + key + "' can't be pressed on this keyboard layout. Use type for text.");
            result.Add(key);
        }
        return result;
    }

    internal static void CheckText(string text, string label, bool allowLineBreaks = false)
    {
        for (var index = 0; index < text.Length; index++)
        {
            var unit = text[index];
            if (char.IsHighSurrogate(unit))
            {
                if (index + 1 >= text.Length || !char.IsLowSurrogate(text[index + 1]))
                    throw new DesktopArgumentException(label + ".text contains an unpaired surrogate at " + index + ".");
                index++;
                continue;
            }
            if (char.IsLowSurrogate(unit))
                throw new DesktopArgumentException(label + ".text contains an unpaired surrogate at " + index + ".");
            if (char.IsControl(unit) && !(allowLineBreaks && unit is '\r' or '\n'))
                throw new DesktopArgumentException(
                    label + ".text contains a control character (U+" + ((int)unit).ToString("X4") + ")."
                );
        }
    }

    // A string field: null only when the field is absent. Any other JSON type, including null,
    // is an argument error, so a wrong-typed optional field never falls back to its default.
    private static string? Text(JsonObject item, string key, string label)
    {
        if (!item.ContainsKey(key))
            return null;
        if (item[key] is JsonValue value && value.GetValueKind() == System.Text.Json.JsonValueKind.String)
            return value.GetValue<string>();
        throw new DesktopArgumentException(label + "." + key + " must be a string.");
    }

    internal static bool Number(JsonNode? node, out double result)
    {
        result = 0;
        // In-memory values (an int from a host or test) and parsed JSON numbers alike.
        return node is JsonValue value
            && value.GetValueKind() == System.Text.Json.JsonValueKind.Number
            && double.TryParse(
                value.ToJsonString(),
                System.Globalization.NumberStyles.Float,
                System.Globalization.CultureInfo.InvariantCulture,
                out result
            )
            && double.IsFinite(result);
    }

    internal static bool Integer(JsonNode? node, out int result)
    {
        result = 0;
        if (!Number(node, out var number) || number != Math.Truncate(number) || number < int.MinValue || number > int.MaxValue)
            return false;
        result = (int)number;
        return true;
    }

    private static string Format(double value) => value.ToString(System.Globalization.CultureInfo.InvariantCulture);
}
