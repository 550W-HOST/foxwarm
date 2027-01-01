using System.Globalization;
using System.Text;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Foxwarm.Sessions;

/// <summary>
/// Session-owned `ask_user` questions. Records live in authority `meta.questions` so an
/// answerable question survives compaction of its originating tool call and restart.
/// Every transition runs inside the owner's save lane together with the wait/queue state.
/// </summary>
internal static class SessionQuestions
{
    internal const int MaxQuestions = 4;
    internal const int MaxOptions = 6;
    internal const int MaxQuestionLength = 4000;
    internal const int MaxLabelLength = 200;
    internal const int MaxDescriptionLength = 1000;
    internal const int MaxAnswerTextLength = 8000;
    internal const int MaxNoteLength = 2000;
    internal const int MaxContextLength = 8000;
    internal const int MaxOpen = 32;
    internal const int RetainedResolved = 20;

    internal static readonly string[] Statuses = ["open", "answered", "skipped", "closed"];

    internal static JsonArray Items(JsonObject meta) =>
        meta["questions"]?["items"] as JsonArray ?? new JsonArray();

    internal static JsonObject[] Records(JsonObject meta) =>
        Items(meta).OfType<JsonObject>().ToArray();

    internal static JsonObject[] Open(JsonObject meta) =>
        Records(meta).Where(record => Status(record) == "open").ToArray();

    internal static JsonObject? Find(JsonObject meta, string id) =>
        Records(meta).FirstOrDefault(record => SessionWait.Text(record["id"]) == id);

    internal static string Status(JsonObject record) =>
        SessionWait.Text(record["status"]) ?? "open";

    internal static long Revision(JsonObject meta) =>
        (long)(SessionWait.Number(meta["questions"]?["revision"]) ?? 0);

    internal static string NewId() => "q-" + Guid.NewGuid().ToString("N")[..10];

    internal static JsonObject Container(JsonObject meta)
    {
        if (meta["questions"] is not JsonObject container)
            meta["questions"] = container = new JsonObject();
        if (container["items"] is not JsonArray)
            container["items"] = new JsonArray();
        return container;
    }

    internal static void Touch(JsonObject meta)
    {
        var container = Container(meta);
        container["revision"] = Revision(meta) + 1;
        SessionApprovals.Prune(container);
        var items = container["items"]!.AsArray();
        var resolved = items
            .OfType<JsonObject>()
            .Where(record => Status(record) != "open")
            .ToArray();
        // Keep every open question and only a short tail of resolved outcomes for presentation.
        foreach (var stale in resolved.Take(Math.Max(0, resolved.Length - RetainedResolved)))
            items.Remove(stale);
    }

    /// <summary>Validates model arguments and returns the stored question list.</summary>
    internal static JsonArray ParseQuestions(JsonNode? node)
    {
        if (node is not JsonArray array || array.Count is < 1 or > MaxQuestions)
            throw new InvalidDataException(
                $"questions must be an array of 1 to {MaxQuestions} questions."
            );
        var result = new JsonArray();
        foreach (var (entry, index) in array.Select((entry, index) => (entry, index)))
        {
            var label = $"questions[{index}]";
            if (entry is not JsonObject question)
                throw new InvalidDataException($"{label} must be an object.");
            if (
                question.Any(pair =>
                    pair.Key is not ("question" or "options" or "multiSelect" or "secret")
                )
            )
                throw new InvalidDataException(
                    $"{label} accepts only question, options, multiSelect and secret."
                );
            var text = RequiredText(question["question"], $"{label}.question", MaxQuestionLength);
            var stored = new JsonObject { ["question"] = text };
            if (question.ContainsKey("secret"))
            {
                if (question.ContainsKey("options") || question.ContainsKey("multiSelect"))
                    throw new InvalidDataException(
                        $"{label} asks for a secret, which takes no options or multiSelect."
                    );
                stored["secret"] = ParseSecret(question["secret"], $"{label}.secret");
                if (result.Any(other => SecretName(other!.AsObject()) == SecretName(stored)))
                    throw new InvalidDataException(
                        $"{label} asks for the secret `{SecretName(stored)}` a second time."
                    );
                result.Add(stored);
                continue;
            }
            if (question.ContainsKey("options"))
            {
                if (question["options"] is not JsonArray options || options.Count > MaxOptions)
                    throw new InvalidDataException(
                        $"{label}.options must be an array of at most {MaxOptions} options."
                    );
                var parsed = new JsonArray();
                var labels = new HashSet<string>(StringComparer.Ordinal);
                foreach (var (raw, optionIndex) in options.Select((raw, i) => (raw, i)))
                {
                    var optionLabel = $"{label}.options[{optionIndex}]";
                    if (raw is not JsonObject option)
                        throw new InvalidDataException($"{optionLabel} must be an object.");
                    if (
                        option.Any(pair =>
                            pair.Key is not ("label" or "description" or "recommended")
                        )
                    )
                        throw new InvalidDataException(
                            $"{optionLabel} accepts only label, description and recommended."
                        );
                    var name = RequiredText(
                        option["label"],
                        $"{optionLabel}.label",
                        MaxLabelLength
                    );
                    if (!labels.Add(name))
                        throw new InvalidDataException(
                            $"{label}.options contains the label '{name}' more than once."
                        );
                    var storedOption = new JsonObject { ["label"] = name };
                    if (option.ContainsKey("description"))
                    {
                        var description = OptionalText(
                            option["description"],
                            $"{optionLabel}.description",
                            MaxDescriptionLength
                        );
                        if (description is not null)
                            storedOption["description"] = description;
                    }
                    if (option.ContainsKey("recommended"))
                    {
                        if (Bool(option["recommended"]) is not bool recommended)
                            throw new InvalidDataException(
                                $"{optionLabel}.recommended must be a boolean."
                            );
                        if (recommended)
                            storedOption["recommended"] = true;
                    }
                    parsed.Add(storedOption);
                }
                if (parsed.Count > 0)
                    stored["options"] = parsed;
            }
            if (question.ContainsKey("multiSelect"))
            {
                if (Bool(question["multiSelect"]) is not bool multi)
                    throw new InvalidDataException($"{label}.multiSelect must be a boolean.");
                if (multi)
                    stored["multiSelect"] = true;
            }
            result.Add(stored);
        }
        return result;
    }

    // A question that asks for a secret: the answer goes to the store, never to the model.
    private static JsonObject ParseSecret(JsonNode? node, string label)
    {
        if (node is not JsonObject secret)
            throw new InvalidDataException($"{label} must be an object.");
        if (secret.Any(pair => pair.Key is not ("name" or "description")))
            throw new InvalidDataException($"{label} accepts only name and description.");
        var name = SessionWait.Text(secret["name"])?.Trim() ?? "";
        Foxwarm.Secrets.SecretStore.ValidateName(name);
        var stored = new JsonObject { ["name"] = name };
        if (secret.ContainsKey("description"))
        {
            if (
                secret["description"] is not JsonValue value
                || !value.TryGetValue<string>(out var text)
            )
                throw new InvalidDataException($"{label}.description must be a string.");
            if (
                Foxwarm.Secrets.SecretStore.NormalizeDescription(text) is
                { Length: > 0 } description
            )
                stored["description"] = description;
        }
        return stored;
    }

    /// <summary>
    /// Validates the optional Markdown `context` of an ask: what the user weighs before
    /// answering. Surrounding blank lines and trailing whitespace are dropped; blank is absent.
    /// </summary>
    internal static string? ParseContext(JsonNode? node)
    {
        if (node is null)
            return null;
        if (SessionWait.Text(node) is not { } text)
            throw new InvalidDataException("context must be a string.");
        text = Regex.Replace(text.TrimEnd(), @"\A(?:[ \t]*\r?\n)+", "");
        if (text.Length == 0)
            return null;
        if (text.Length > MaxContextLength)
            throw new InvalidDataException(
                $"context is longer than {MaxContextLength.ToString(CultureInfo.InvariantCulture)} characters."
            );
        return text;
    }

    internal static string? SecretName(JsonObject question) =>
        SessionWait.Text(question["secret"]?["name"]);

    internal static JsonObject? DesktopAccess(JsonObject record) =>
        record["questions"] is JsonArray { Count: 1 } questions ? questions[0]?["desktopAccess"] as JsonObject : null;

    // Names of the secrets a question set asks for.
    internal static string[] SecretNames(JsonObject record) =>
        record["questions"] is JsonArray questions
            ? questions.OfType<JsonObject>().Select(SecretName).OfType<string>().ToArray()
            : [];

    internal static JsonObject Add(
        JsonObject meta,
        string id,
        JsonArray questions,
        string? toolCallId,
        bool waiting,
        string? context = null,
        long? callSeq = null
    )
    {
        if (Open(meta).Length >= MaxOpen)
            throw new InvalidOperationException(
                $"This Session already has {MaxOpen} open questions. Close questions that are no longer needed first."
            );
        var record = new JsonObject
        {
            ["id"] = id,
            ["status"] = "open",
            ["createdAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ["questions"] = questions.DeepClone(),
        };
        if (context is not null)
            record["context"] = context;
        if (!string.IsNullOrEmpty(toolCallId))
            record["toolCallId"] = toolCallId;
        // The history message holding the asking ask_user call, where its timeline card is;
        // absent for an ask from a ToolScript, which has no card of its own.
        if (callSeq is not null)
            record["callSeq"] = callSeq;
        if (waiting)
            record["afterAsk"] = "wait";
        Container(meta)["items"]!.AsArray().Add(record);
        Touch(meta);
        return record;
    }

    /// <summary>Moves one open question to a final state; returns false when it was not open.</summary>
    internal static bool Resolve(
        JsonObject meta,
        string id,
        string status,
        JsonObject? answer = null,
        string? closeNote = null
    )
    {
        var record = Find(meta, id);
        if (record is null || Status(record) != "open")
            return false;
        record["status"] = status;
        record["resolvedAt"] = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (answer is not null)
            record["answer"] = answer.DeepClone();
        if (!string.IsNullOrWhiteSpace(closeNote))
            record["closeNote"] = closeNote.Trim();
        Touch(meta);
        return true;
    }

    internal static string NotOpenMessage(JsonObject meta, string id) =>
        Find(meta, id) is { } record
            ? $"Question {id} is no longer open; it was {Status(record)}."
            : $"Question {id} does not exist in this Session.";

    /// <summary>
    /// Bounded list/catalog projection: open count, waiting flag, change revision and the
    /// question IDs the current wait lists (`waitingQuestionIds`, as the questions view reports
    /// them). The IDs change whenever a question wait is declared or ends, including inside a
    /// busy tool batch, where neither the revision nor the runtime state's wait changes.
    /// </summary>
    internal static JsonObject? Projection(JsonObject meta)
    {
        if (meta["questions"] is not JsonObject)
            return null;
        var open = Open(meta);
        var waited = SessionWait.Strings(SessionWait.Current(meta)?["waitQuestionIds"]);
        // A pending tool approval is an open request the Session is waiting on.
        var approvals = SessionApprovals.Pending(meta).Length;
        var result = new JsonObject
        {
            ["open"] = open.Length + approvals,
            ["revision"] = Revision(meta),
        };
        if (approvals > 0)
            result["approvals"] = approvals;
        if (approvals > 0 || open.Any(record => waited.Contains(SessionWait.Text(record["id"]))))
            result["waiting"] = true;
        if (waited.Length > 0)
            result["waitingQuestionIds"] = new JsonArray(
                waited.Take(MaxOpen).Select(id => (JsonNode?)JsonValue.Create(id)).ToArray()
            );
        return result;
    }

    // ---- Admission -------------------------------------------------------------------

    internal static bool IsUserInput(QueueItem item) =>
        item.Type == QueueItemType.User
        && item.OpenFields?["userInput"] is JsonValue flag
        && flag.TryGetValue<bool>(out var value)
        && value;

    internal static string? StructuredAnswerId(QueueItem item) =>
        item.OpenFields?["questionAnswer"] is JsonObject answer
        && SessionWait.Text(answer["questionId"]) is { } id
            ? id
            : null;

    /// <summary>
    /// Applies question effects of one admitted item before the ordinary wait transition.
    /// A structured answer must still find its question open (first answer wins); an ordinary
    /// user message answers only waited questions that existed when it arrived.
    /// </summary>
    internal static QueueItem ApplyAdmission(
        JsonObject meta,
        QueueItem item,
        bool structured = true
    )
    {
        if (StructuredAnswerId(item) is { } id)
        {
            if (!structured)
                return item;
            var answer = (JsonObject)item.OpenFields!["questionAnswer"]!.DeepClone();
            var status = SessionWait.Text(answer["status"]) == "skipped" ? "skipped" : "answered";
            answer.Remove("questionId");
            answer.Remove("status");
            answer.Remove("questions");
            answer.Remove("desktopAccess");
            if (!Resolve(meta, id, status, answer))
                throw new QuestionNotOpenException(NotOpenMessage(meta, id));
            return item;
        }
        if (!IsUserInput(item) || !item.Trigger)
            return item;
        if (item.OpenFields?["questionAnswer"] is not null)
            return item;
        var waited = SessionWait.Strings(SessionWait.Current(meta)?["waitQuestionIds"]);
        // StartWaitAsync replays queued input, including messages received before the ask.
        if (
            waited.Length == 0
            || SessionWait.Number(item.OpenFields?["receivedAt"]) is not double receivedAt
        )
            return item;
        var answered = new List<string>();
        var text = Bound(PlainText(item.Parts ?? []), MaxAnswerTextLength);
        foreach (var questionId in waited)
            // A secret is entered only in the WebUI answer form, never as a message, so a
            // question set that asks for one stays open.
            if (
                Find(meta, questionId) is { } record
                && SessionWait.Number(record["createdAt"]) < receivedAt
                && SecretNames(record).Length == 0
                && DesktopAccess(record) is null
                && Resolve(
                    meta,
                    questionId,
                    "answered",
                    new JsonObject { ["text"] = text, ["viaMessage"] = true }
                )
            )
                answered.Add(questionId);
        if (answered.Count == 0)
            return item;
        var fields = (JsonObject)item.OpenFields!.DeepClone();
        fields["questionAnswer"] = new JsonObject
        {
            ["questionIds"] = new JsonArray(
                answered.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray()
            ),
            ["status"] = "answered",
            ["viaMessage"] = true,
        };
        var ids = string.Join(", ", answered);
        var parts = (item.Parts ?? [])
            .Select(part => (JsonObject)part.DeepClone())
            .Append(
                new JsonObject
                {
                    ["system"] =
                        "<foxwarm-system kind=\"question-answer\" questionIds=\""
                        + LocalSessionTurnHost.EscapeFoxwarmAttribute(ids)
                        + "\">\nThe user's message above answers "
                        + (answered.Count == 1 ? "question " : "questions ")
                        + ids
                        + ", which this Session was waiting on.\n</foxwarm-system>",
                }
            )
            .ToArray();
        return item with { Parts = parts, OpenFields = fields };
    }

    /// <summary>Visible user text of channel-wrapped input parts, without Foxwarm wrappers.</summary>
    internal static string PlainText(IReadOnlyList<JsonObject> parts)
    {
        var builder = new StringBuilder();
        foreach (var part in parts)
        {
            var text = SessionWait.Text(part["text"]);
            if (text is null && SessionWait.Text(part["system"]) is { } system)
            {
                var trimmed = system.Trim();
                if (Regex.IsMatch(trimmed, @"^<foxwarm-[a-zA-Z-]+\b[^>]*/>$"))
                    continue;
                text = Regex.Replace(trimmed, @"^<foxwarm-[a-zA-Z-]+\b[^>]*>\n?", "");
                text = Regex.Replace(text, @"\n?</foxwarm-[a-zA-Z-]+>$", "");
                if (text.Trim().Length == 0)
                    continue;
            }
            if (text is null)
                continue;
            if (builder.Length > 0)
                builder.Append('\n');
            builder.Append(text);
        }
        return Foxwarm.Channels.ChannelFileNames.WithoutHints(builder.ToString().Trim());
    }

    // ---- Answer input -----------------------------------------------------------------

    /// <summary>
    /// Validates a WebUI answer against the question record and returns the stored answer.
    /// `answers[i]` pairs with `questions[i]`: selected option labels and/or free text.
    /// </summary>
    internal static JsonObject ParseAnswer(
        JsonObject record,
        JsonObject body,
        List<SecretAnswer>? secrets = null
    )
    {
        if (DesktopAccess(record) is not null)
        {
            if (body.Count == 1 && Bool(body["skip"]) == true)
                return new JsonObject { ["status"] = "skipped" };
            if (body.Count != 1 || body["answers"] is not JsonArray { Count: 1 } choices
                || choices[0] is not JsonObject { Count: 1 } choice || Bool(choice["shared"]) != true)
                throw new InvalidDataException("Confirm desktop sharing or skip this request.");
            return new JsonObject { ["status"] = "answered", ["answers"] = choices.DeepClone() };
        }
        if (body.Any(pair => pair.Key is not ("answers" or "note" or "skip")))
            throw new InvalidDataException("Answer accepts only answers, note and skip.");
        var questions = record["questions"]!.AsArray().OfType<JsonObject>().ToArray();
        if (body.ContainsKey("skip") && Bool(body["skip"]) is null)
            throw new InvalidDataException("skip must be a boolean.");
        var skip = Bool(body["skip"]) == true;
        var note = body.ContainsKey("note")
            ? OptionalText(body["note"], "note", MaxNoteLength)
            : null;
        var result = new JsonObject { ["status"] = skip ? "skipped" : "answered" };
        if (note is not null)
            result["note"] = note;
        if (skip)
        {
            if (body.ContainsKey("answers"))
                throw new InvalidDataException("A skipped question has no answers.");
            return result;
        }
        if (body["answers"] is not JsonArray answers || answers.Count != questions.Length)
            throw new InvalidDataException(
                $"answers must contain one entry for each of the {questions.Length} questions."
            );
        var stored = new JsonArray();
        var any = false;
        for (var index = 0; index < questions.Length; index++)
        {
            if (answers[index] is not JsonObject answer)
                throw new InvalidDataException($"answers[{index}] must be an object.");
            if (SecretName(questions[index]) is { } secretName)
            {
                // The value goes to the store; the stored answer only says it was stored.
                if (answer.Any(pair => pair.Key != "value"))
                    throw new InvalidDataException(
                        $"answers[{index}] asks for a secret and accepts only value."
                    );
                var secretEntry = new JsonObject();
                if (answer["value"] is { } node)
                {
                    if (node is not JsonValue raw || !raw.TryGetValue<string>(out var value))
                        throw new InvalidDataException($"answers[{index}].value must be a string.");
                    if (value.Length > 0)
                    {
                        if (secrets is null)
                            throw new InvalidDataException("This answer cannot store a secret.");
                        secrets.Add(
                            new(
                                secretName,
                                value,
                                SessionWait.Text(questions[index]["secret"]?["description"])
                            )
                        );
                        secretEntry["secret"] = secretName;
                        secretEntry["stored"] = true;
                    }
                }
                any |= secretEntry.Count > 0;
                stored.Add(secretEntry);
                continue;
            }
            if (answer.Any(pair => pair.Key is not ("selected" or "text")))
                throw new InvalidDataException($"answers[{index}] accepts only selected and text.");
            var labels = questions[index]["options"] is JsonArray options
                ? options
                    .OfType<JsonObject>()
                    .Select(option => SessionWait.Text(option["label"])!)
                    .ToArray()
                : [];
            string?[] selected = answer.ContainsKey("selected")
                ? answer["selected"] is JsonArray chosen
                    ? chosen.Select(SessionWait.Text).ToArray()
                    : throw new InvalidDataException(
                        $"answers[{index}].selected must be an array of option labels."
                    )
                : [];
            if (selected.Any(label => label is null || !labels.Contains(label)))
                throw new InvalidDataException(
                    $"answers[{index}].selected contains an unknown option."
                );
            if (selected.Distinct(StringComparer.Ordinal).Count() != selected.Length)
                throw new InvalidDataException(
                    $"answers[{index}].selected contains an option more than once."
                );
            if (selected.Length > 1 && questions[index]["multiSelect"]?.GetValue<bool>() != true)
                throw new InvalidDataException($"Question {index + 1} accepts only one option.");
            var text = answer.ContainsKey("text")
                ? OptionalText(answer["text"], $"answers[{index}].text", MaxAnswerTextLength)
                : null;
            var entry = new JsonObject();
            if (selected.Length > 0)
                entry["selected"] = new JsonArray(
                    selected.Select(label => (JsonNode?)JsonValue.Create(label)).ToArray()
                );
            if (text is not null)
                entry["text"] = text;
            any |= entry.Count > 0;
            stored.Add(entry);
        }
        if (!any)
            throw new InvalidDataException("Choose an option or write an answer, or skip.");
        result["answers"] = stored;
        return result;
    }

    /// <summary>Model-facing text of a WebUI answer that pairs each question with its answer.</summary>
    internal static string RenderAnswer(string id, JsonObject record, JsonObject answer)
    {
        var questions = record["questions"]!.AsArray().OfType<JsonObject>().ToArray();
        var builder = new StringBuilder();
        if (DesktopAccess(record) is not null)
            return $"Answer to question {id}: " + (SessionWait.Text(answer["status"]) == "skipped"
                ? "Nothing was shared." : "Desktop access was shared.");
        var note = SessionWait.Text(answer["note"]);
        if (SessionWait.Text(answer["status"]) == "skipped")
        {
            builder.Append("I skipped question ").Append(id).Append(" without answering.");
            if (note is not null)
                builder.Append("\nNote: ").Append(note);
            return builder.ToString();
        }
        builder.Append("Answer to question ").Append(id).Append(':');
        var answers = answer["answers"]?.AsArray().OfType<JsonObject>().ToArray() ?? [];
        for (var index = 0; index < questions.Length; index++)
        {
            builder.Append("\n\n");
            if (questions.Length > 1)
                builder.Append(index + 1).Append(". ");
            builder.Append("Q: ").Append(SessionWait.Text(questions[index]["question"]));
            var entry = index < answers.Length ? answers[index] : null;
            var selected = SessionWait.Strings(entry?["selected"]);
            var text = SessionWait.Text(entry?["text"]);
            builder.Append("\nA: ");
            if (SessionWait.Text(entry?["secret"]) is { } secret)
                builder.Append("(stored as secret `").Append(secret).Append("`)");
            else if (selected.Length == 0 && text is null)
                builder.Append("(no answer)");
            else
            {
                builder.Append(string.Join("; ", selected));
                if (text is not null)
                    builder.Append(selected.Length > 0 ? "; " : "").Append(text);
            }
        }
        if (note is not null)
            builder.Append("\n\nNote: ").Append(note);
        return builder.ToString();
    }

    // The options a channel may offer as buttons: only for one waited, single-select question
    // with options. Other question sets are answered by a reply, so their prompt is text alone.
    internal static IReadOnlyList<Foxwarm.Channels.ChannelChoice> ChannelChoices(JsonObject record)
    {
        if (
            SessionWait.Text(record["afterAsk"]) != "wait"
            || record["questions"] is not JsonArray { Count: 1 } questions
            || questions[0] is not JsonObject question
            || SecretName(question) is not null
            || question["multiSelect"]?.GetValue<bool>() == true
            || question["options"] is not JsonArray options
        )
            return [];
        return options
            .OfType<JsonObject>()
            .Select(
                (option, index) =>
                    new Foxwarm.Channels.ChannelChoice(
                        (index + 1).ToString(System.Globalization.CultureInfo.InvariantCulture),
                        index + 1,
                        SessionWait.Text(option["label"]) ?? "",
                        option["recommended"]?.GetValue<bool>() == true
                    )
            )
            .ToArray();
    }

    /// <summary>Plain-text rendering for external channels, which have no answer card.</summary>
    internal static string ChannelText(JsonObject record)
    {
        var questions = record["questions"]!.AsArray().OfType<JsonObject>().ToArray();
        var builder = new StringBuilder();
        // The context is Markdown written for the user; it leads, as it does in the WebUI.
        if (SessionWait.Text(record["context"]) is { Length: > 0 } context)
            builder.Append(context);
        for (var index = 0; index < questions.Length; index++)
        {
            if (builder.Length > 0)
                builder.Append("\n\n");
            if (questions.Length > 1)
                builder.Append(index + 1).Append(". ");
            builder.Append(SessionWait.Text(questions[index]["question"]));
            if (SecretName(questions[index]) is { } secret)
            {
                builder.Append("\n(Secret `").Append(secret).Append("`: enter it in the WebUI.)");
                continue;
            }
            if (questions[index]["options"] is not JsonArray options)
                continue;
            if (questions[index]["multiSelect"]?.GetValue<bool>() == true)
                builder.Append("\n(choose one or more)");
            foreach (
                var (option, optionIndex) in options
                    .OfType<JsonObject>()
                    .Select((option, i) => (option, i))
            )
            {
                builder
                    .Append('\n')
                    .Append(questions.Length > 1 ? "   " : "")
                    .Append(optionIndex + 1)
                    .Append(") ")
                    .Append(SessionWait.Text(option["label"]));
                if (option["recommended"]?.GetValue<bool>() == true)
                    builder.Append(" (recommended)");
                if (SessionWait.Text(option["description"]) is { } description)
                    builder.Append(" — ").Append(description);
            }
        }
        // Secret entry and desktop sharing both require the WebUI.
        if (SecretNames(record).Length > 0 || DesktopAccess(record) is not null)
            builder.Append("\n\nAnswer in the WebUI.");
        return builder.ToString();
    }

    // ---- Persisted validation -----------------------------------------------------------

    internal static void Validate(JsonObject meta)
    {
        if (!meta.ContainsKey("questions"))
            return;
        if (meta["questions"] is not JsonObject container)
            throw SessionAuthorityErrors.Invalid("Question state must be an object.");
        if (container["items"] is not JsonArray items)
            throw SessionAuthorityErrors.Invalid("Question state requires items.");
        var ids = new HashSet<string>(StringComparer.Ordinal);
        foreach (var node in items)
        {
            if (
                node is not JsonObject record
                || SessionWait.Text(record["id"]) is not { Length: > 0 } id
                || !ids.Add(id)
                || !Statuses.Contains(SessionWait.Text(record["status"]))
                || record["context"] is { } context && SessionWait.Text(context) is null
                || record["questions"] is not JsonArray { Count: > 0 } questions
                || questions.Any(question =>
                    question is not JsonObject value || SessionWait.Text(value["question"]) is null
                )
            )
                throw SessionAuthorityErrors.Invalid("Invalid question record.");
        }
        SessionApprovals.Validate(container);
    }

    // ---- Helpers ----------------------------------------------------------------------

    private static string RequiredText(JsonNode? node, string label, int max) =>
        OptionalText(node, label, max) ?? throw new InvalidDataException($"{label} is required.");

    private static string? OptionalText(JsonNode? node, string label, int max)
    {
        if (node is null)
            return null;
        if (SessionWait.Text(node) is not { } text)
            throw new InvalidDataException($"{label} must be a string.");
        text = text.Trim();
        if (text.Length == 0)
            return null;
        if (text.Length > max)
            throw new InvalidDataException(
                $"{label} is longer than {max.ToString(CultureInfo.InvariantCulture)} characters."
            );
        return text;
    }

    private static bool? Bool(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<bool>(out var flag) ? flag : null;

    private static string Bound(string value, int max) =>
        value.Length > max ? value[..(max - 1)] + "…" : value;
}

internal sealed class QuestionNotOpenException(string message) : InvalidOperationException(message);

// A secret entered in a WebUI answer, before it is stored.
internal sealed record SecretAnswer(string Name, string Value, string? Description);
