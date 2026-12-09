using System.Globalization;
using System.Text.Json.Nodes;

namespace Foxwarm.Channels;

// The custom keyboard of a C2C/group Markdown message that offers a prompt's choices. Message
// choices (question options) are command buttons (action type 2): a press sends, or in a group
// places in the input box, the option label or number as an ordinary user message and carries
// no authority of its own. Callback choices (approval decisions) are callback buttons (action
// type 1) whose press arrives as INTERACTION_CREATE.
internal static class QQBotKeyboard
{
    // render_data.label holds at most 10 characters.
    internal const int LabelLength = 10;

    // The platform documents no limit for action.data and rejects one that is too long with
    // 40034108. Labels above this conservative bound send the option number instead.
    internal const int CommandLength = 32;

    private const int PerRow = 2;

    // The modal confirmation text holds at most 40 characters and no URL.
    private const int ConfirmLength = 40;

    // The keyboard for a prompt; null when it has no choices. `direct` (C2C) sends a command
    // press at once; elsewhere the client places it in the input box for the user to send.
    internal static JsonObject? Options(ChannelPrompt prompt, bool direct)
    {
        var choices = prompt.Choices;
        if (choices.Count == 0)
            return null;
        // Plain labels when they all fit; otherwise numbered, so shortened labels stay distinct.
        var numbered = choices.Any(choice => Length(choice.Label.Trim()) > LabelLength);
        var rows = new JsonArray();
        foreach (var row in choices.Chunk(PerRow))
            rows.Add(
                new JsonObject
                {
                    ["buttons"] = new JsonArray(
                        row.Select(choice =>
                                (JsonNode?)Button(prompt.RecordId, choice, numbered, direct)
                            )
                            .ToArray()
                    ),
                }
            );
        return new JsonObject { ["content"] = new JsonObject { ["rows"] = rows } };
    }

    // The text a press sends: the label when the platform can carry it, otherwise the number.
    internal static string Command(ChannelChoice choice)
    {
        var label = choice.Label.Trim();
        return label.Length > 0 && Length(label) <= CommandLength && !label.Contains('\n')
            ? label
            : choice.Number.ToString(CultureInfo.InvariantCulture);
    }

    // The button caption, within the platform's label length.
    internal static string Caption(ChannelChoice choice, bool numbered)
    {
        var label = choice.Label.Trim();
        if (!numbered)
            return label;
        var prefix = choice.Number.ToString(CultureInfo.InvariantCulture) + ". ";
        var room = LabelLength - prefix.Length;
        return prefix
            + (
                Length(label) <= room
                    ? label
                    : new StringInfo(label).SubstringByTextElements(0, room - 1) + "…"
            );
    }

    private static JsonObject Button(
        string recordId,
        ChannelChoice choice,
        bool numbered,
        bool direct
    )
    {
        var caption = Caption(choice, numbered);
        // Everyone may press; the server decides what a press may do.
        var action = new JsonObject { ["permission"] = new JsonObject { ["type"] = 2 } };
        if (choice.Callback)
        {
            action["type"] = 1;
            action["data"] = ChannelPress.Data(recordId, choice.Id);
            action["unsupport_tips"] = "Decide in the WebUI.";
            if (choice.Confirm is { } confirm)
                action["modal"] = new JsonObject
                {
                    ["content"] =
                        Length(confirm) <= ConfirmLength
                            ? confirm
                            : new StringInfo(confirm).SubstringByTextElements(0, ConfirmLength),
                };
        }
        else
        {
            action["type"] = 2;
            action["data"] = Command(choice);
            action["unsupport_tips"] = "Reply with the option to answer.";
            if (direct)
                action["enter"] = true;
        }
        return new JsonObject
        {
            ["id"] = choice.Id,
            ["render_data"] = new JsonObject
            {
                ["label"] = caption,
                ["visited_label"] = caption,
                ["style"] = choice.Primary ? 1 : 0,
            },
            ["action"] = action,
        };
    }

    private static int Length(string value) => new StringInfo(value).LengthInTextElements;
}
