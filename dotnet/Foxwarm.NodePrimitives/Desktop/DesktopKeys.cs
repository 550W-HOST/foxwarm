namespace Foxwarm.DesktopControl;

// Key names for desktop_action keypress and click modifiers. Names are case-insensitive;
// aliases map to one canonical name. A single printable character names the key that
// produces it on the current keyboard layout; whether the driver can press it is checked
// before any input.
internal static class DesktopKeys
{
    internal static readonly IReadOnlyList<string> Modifiers = ["ctrl", "alt", "shift", "win"];
    internal static IEnumerable<string> ModifierNames => [.. Modifiers, "cmd", "option"];

    private static readonly Dictionary<string, string> Aliases = new(StringComparer.OrdinalIgnoreCase)
    {
        ["control"] = "ctrl",
        ["cmd"] = "win",
        ["option"] = "alt",
        ["meta"] = "win",
        ["super"] = "win",
        ["windows"] = "win",
        ["esc"] = "escape",
        ["return"] = "enter",
        ["del"] = "delete",
        ["ins"] = "insert",
        ["pgup"] = "pageup",
        ["pgdn"] = "pagedown",
        ["page_up"] = "pageup",
        ["page_down"] = "pagedown",
        ["arrowup"] = "up",
        ["arrowdown"] = "down",
        ["arrowleft"] = "left",
        ["arrowright"] = "right",
        ["apps"] = "menu",
        ["contextmenu"] = "menu",
        ["prtsc"] = "printscreen",
        ["print"] = "printscreen",
        ["spacebar"] = "space",
    };

    private static readonly HashSet<string> Named = new(StringComparer.Ordinal)
    {
        "ctrl", "alt", "shift", "win",
        "enter", "escape", "tab", "space", "backspace", "delete", "insert",
        "home", "end", "pageup", "pagedown", "up", "down", "left", "right",
        "capslock", "numlock", "scrolllock", "printscreen", "pause", "menu",
        "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
        "f13", "f14", "f15", "f16", "f17", "f18", "f19", "f20", "f21", "f22", "f23", "f24",
    };

    internal static IEnumerable<string> NamedKeys => Named;

    internal static bool IsModifier(string canonical) => Modifiers.Contains(canonical);

    // The canonical name, or null when the text names no key.
    internal static string? Normalize(string? name)
    {
        if (string.IsNullOrEmpty(name))
            return null;
        if (name.Length == 1)
        {
            var single = name[0];
            if (char.IsControl(single) || char.IsSurrogate(single) || char.IsWhiteSpace(single))
                return single == ' ' ? "space" : null;
            return char.IsAsciiLetterUpper(single) ? char.ToLowerInvariant(single).ToString() : name;
        }
        var trimmed = name.Trim();
        if (trimmed.Length == 1)
            return Normalize(trimmed);
        if (Aliases.TryGetValue(trimmed, out var alias))
            return alias;
        var lower = trimmed.ToLowerInvariant();
        return Named.Contains(lower) ? lower : null;
    }
}
