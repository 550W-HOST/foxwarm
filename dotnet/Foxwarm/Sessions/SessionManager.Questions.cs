using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed record AskUserResult(JsonObject Response, string? WaitQuestionId);

internal sealed partial class SessionManager
{
    /// <summary>
    /// `ask_user` effect: records a new open question (or closes one) in the Session's strict
    /// save lane. A blocking ask returns the question ID for the caller's terminal wait control.
    /// </summary>
    internal async Task<AskUserResult> AskUserAsync(
        SessionOwner owner,
        JsonObject args,
        string? toolCallId,
        long? callSeq = null
    )
    {
        Keys(args, ["questions", "context", "afterAsk", "close", "closeNote"], []);
        var asking = args.ContainsKey("questions");
        var closing = args.ContainsKey("close");
        if (asking == closing)
            throw new InvalidDataException("Provide either questions or close.");
        if (closing)
        {
            if (args.ContainsKey("afterAsk"))
                throw new InvalidDataException("afterAsk applies only when asking questions.");
            if (args.ContainsKey("context"))
                throw new InvalidDataException("context applies only when asking questions.");
            var target = RequiredString(args, "close").Trim();
            if (target.Length == 0)
                throw new InvalidDataException("close must name an open question.");
            var note = OptionalString(args, "closeNote")?.Trim();
            if (note is { Length: > SessionQuestions.MaxNoteLength })
                throw new InvalidDataException(
                    $"closeNote is longer than {SessionQuestions.MaxNoteLength} characters."
                );
            string? failure = null;
            await owner.Entry.SaveLane.MutateQuestionsAsync(meta =>
            {
                if (SessionQuestions.Resolve(meta, target, "closed", closeNote: note))
                    return target;
                failure = SessionQuestions.NotOpenMessage(meta, target);
                return null;
            });
            if (failure is not null)
                throw new InvalidOperationException(failure);
            return new(
                new JsonObject
                {
                    ["questionId"] = target,
                    ["status"] = "closed",
                },
                null
            );
        }
        if (args.ContainsKey("closeNote"))
            throw new InvalidDataException("closeNote applies only with close.");
        var questions = SessionQuestions.ParseQuestions(args["questions"]);
        var context = SessionQuestions.ParseContext(args["context"]);
        RequireNewSecretNames(
            questions.OfType<JsonObject>().Select(SessionQuestions.SecretName).OfType<string>()
        );
        return await OpenQuestionAsync(owner, questions, context, toolCallId, callSeq, OptionalString(args, "afterAsk"));
    }

    internal async Task<AskUserResult> RequestDesktopAccessAsync(
        SessionOwner owner, JsonObject args, string? toolCallId, long? callSeq, CancellationToken token)
    {
        Keys(args, ["node", "reason"], ["node", "reason"]);
        var node = RequiredString(args, "node");
        var reason = RequiredString(args, "reason").Trim();
        if (string.IsNullOrWhiteSpace(node) || reason.Length is 0 or > SessionQuestions.MaxQuestionLength)
            throw new InvalidDataException("Provide a Node and a short reason for requesting access.");
        var status = await DesktopSharingAsync(node, "mode", new(), token);
        var mode = SessionWait.Text(status["mode"]);
        if (mode != "selected")
        {
            var message = mode switch
            {
                "off" => "Desktop control is off on this computer. The person has to turn it on from the Foxwarm menu there.",
                "all" => "The entire desktop is already available on this computer. No request is needed.",
                _ => throw new InvalidDataException("Unknown desktop control mode."),
            };
            return new(new JsonObject { ["mode"] = mode, ["message"] = message }, null);
        }
        var question = new JsonObject
        {
            ["question"] = reason,
            ["desktopAccess"] = new JsonObject { ["node"] = node },
        };
        return await OpenQuestionAsync(owner, new JsonArray(question), null, toolCallId, callSeq, null);
    }

    private async Task<AskUserResult> OpenQuestionAsync(SessionOwner owner, JsonArray questions,
        string? context, string? toolCallId, long? callSeq, string? requested)
    {
        var envelope = owner.Entry.Snapshot().AuthorityEnvelope;
        var external = ExternalRuntimeState.IsExternal(envelope);
        var after = requested ?? (external ? "continue" : "wait");
        if (after is not ("wait" or "continue"))
            throw new InvalidDataException("afterAsk must be wait or continue.");
        if (external && after == "wait")
            throw new InvalidOperationException(
                "The "
                    + ExternalRuntimeState.DisplayName(envelope)
                    + " runtime supports only afterAsk=continue."
            );
        var id = SessionQuestions.NewId();
        JsonObject? record = null;
        await owner.Entry.SaveLane.MutateQuestionsAsync(meta =>
        {
            record = (JsonObject)
                SessionQuestions
                    .Add(meta, id, questions, toolCallId, after == "wait", context, callSeq)
                    .DeepClone();
            return id;
        });
        if (record is null)
            throw new InvalidOperationException(
                "The Session is stopping; the question was not asked."
            );
        // External channels have no answer card; they receive the question as text, and a channel
        // that renders buttons may add the options of a single-select question.
        Alert?.Invoke(owner, new("question", id));
        BroadcastPrompt(
            owner,
            new(
                "question",
                id,
                SessionQuestions.ChannelText(record),
                SessionQuestions.ChannelChoices(record)
            )
        );
        return new(
            new JsonObject
            {
                ["questionId"] = id,
                ["status"] = "open",
                ["note"] =
                    after == "wait"
                        ? "The Session waits for the user's answer after this tool batch."
                        : "The answer will arrive later as a user message.",
            },
            after == "wait" ? id : null
        );
    }

    internal JsonObject QuestionsView(SessionOwner owner) =>
        owner.Entry.WithState(state =>
        {
            var items = SessionQuestions
                .Records(state.Meta)
                .Select(record => (JsonNode?)record.DeepClone())
                .ToArray();
            var waited = SessionWait.Strings(SessionWait.Current(state.Meta)?["waitQuestionIds"]);
            return new JsonObject
            {
                ["revision"] = SessionQuestions.Revision(state.Meta),
                ["waitingQuestionIds"] = new JsonArray(
                    waited.Select(value => (JsonNode?)JsonValue.Create(value)).ToArray()
                ),
                ["questions"] = new JsonArray(items),
                ["approvals"] = new JsonArray(
                    SessionApprovals
                        .Records(state.Meta)
                        .Select(record => (JsonNode?)record.DeepClone())
                        .ToArray()
                ),
            };
        });

    /// <summary>
    /// Admits a structured WebUI answer as user input. The question must still be open when the
    /// owner admits it; a concurrent earlier answer wins and this one fails.
    /// </summary>
    internal async Task AnswerQuestionAsync(
        SessionOwner owner,
        string questionId,
        JsonObject body,
        JsonObject? sender = null,
        JsonObject? author = null,
        Action? beforeAdmission = null
    )
    {
        var record = owner.Entry.WithState(state =>
            SessionQuestions.Find(state.Meta, questionId)?.DeepClone() as JsonObject
        );
        if (record is null)
            throw new KeyNotFoundException(
                $"Question {questionId} does not exist in this Session."
            );
        if (SessionQuestions.Status(record) != "open")
            throw new QuestionNotOpenException(
                $"Question {questionId} is no longer open; it was {SessionQuestions.Status(record)}."
            );
        var entered = new List<SecretAnswer>();
        var answer = SessionQuestions.ParseAnswer(record, body, entered);
        var text = SessionQuestions.RenderAnswer(questionId, record, answer);
        var stored = (JsonObject)answer.DeepClone();
        stored["questionId"] = questionId;
        if (SessionQuestions.DesktopAccess(record) is { } access)
            stored["desktopAccess"] = access.DeepClone();
        // The message carries its question texts so the WebUI can show the answer as Q/A
        // pairs after the record itself has been pruned.
        stored["questions"] = new JsonArray(
            record["questions"]!
                .AsArray()
                .Select(question =>
                    (JsonNode?)JsonValue.Create(SessionWait.Text(question?["question"]) ?? "")
                )
                .ToArray()
        );
        var item = new QueueItem(
            QueueItemType.User,
            SessionBoundary.ChannelInput([new JsonObject { ["text"] = text }], "webui", Clock.Zone, author),
            OpenFields: InputSender.With(
                new JsonObject { ["userInput"] = true, ["questionAnswer"] = stored },
                sender,
                author
            )
        );
        // Entered secrets are stored before the answer is admitted, and removed again if it is
        // not, so the model never learns of a secret that was not kept.
        var storedSecrets = StoreSecretAnswers(owner, entered, sender);
        try
        {
            await new SessionRuntime(this).SubmitExternalAsync(
                owner,
                item,
                () =>
                {
                    if (!Accepting)
                        throw new HostShuttingDownException();
                    beforeAdmission?.Invoke();
                }
            );
        }
        catch
        {
            RemoveSecretAnswers(storedSecrets);
            throw;
        }
        await RestartSecretConsumersAsync(storedSecrets);
    }
}
