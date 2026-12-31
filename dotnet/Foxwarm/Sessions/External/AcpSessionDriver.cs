using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

// One process per run: initialize, create or resume the recorded context, confirm that the agent
// loaded this run's Foxwarm tools, then submit one prompt and observe updates until its result.
// Everything specific to one agent comes from its profile.
internal sealed class AcpSessionDriver(
    SessionManager manager,
    SessionOwner owner,
    LocalSessionTurnHost host
) : ExternalSessionDriver(manager, owner, host)
{
    internal const int ProtocolVersion = 1;
    private static readonly TimeSpan SetupTimeout = TimeSpan.FromSeconds(60);

    // How long the agent may take to fetch the Foxwarm tools after its context opens.
    internal static TimeSpan ToolsTimeout { get; set; } = TimeSpan.FromSeconds(30);

    // How long a Foxwarm tool call waits for a required tool-surface report before it is refused.
    internal static TimeSpan ToolSurfaceWait { get; set; } = TimeSpan.FromSeconds(10);

    // Replaces the profile budget in tests.
    internal static int? ToolBudgetOverride { get; set; }

    private readonly Dictionary<string, ToolCall> toolCalls = new(StringComparer.Ordinal);
    private AcpRuntimeConfiguration config = null!;
    private AcpConnection rpc = null!;
    private string? home;
    private string? contextId;
    private bool toolSurfaceReported;
    private readonly TaskCompletionSource toolSurface = new(
        TaskCreationOptions.RunContinuationsAsynchronously
    );
    private bool toolCallBeforeReport;
    private int echoStart = -1;
    private string? lastMessageId;
    private string? sessionId;
    private readonly AcpSessionOptions selectors = new();
    private JsonObject? selection;

    private sealed class ToolCall
    {
        internal JsonObject Fields { get; } = new();
        internal bool Foxwarm { get; set; }
        internal bool Recorded { get; set; }

        // A native call the profile admits, such as agy's read_file of offloaded tool media.
        internal bool Permitted { get; set; }
    }

    private AcpProfile Profile => config.Profile;

    protected override string DisplayName => config?.Label ?? "ACP runtime";

    protected override string RuntimeKind => ExternalRuntimeState.Acp;

    protected override TimeSpan CredentialLifetime => config.CredentialLifetime;

    protected override int? ToolResultTextBytes => Profile.ToolResultTextBytes;

    protected override bool PrefersStructuredContent => Profile.PrefersStructuredContent;

    protected override void Configure(JsonObject envelope)
    {
        var name =
            ExternalRuntimeState.RuntimeName(envelope)
            ?? throw new ExternalRuntimeException("ACP Session has no runtime name.");
        config = Manager.AcpRuntimes.TryGetValue(name, out var configured)
            ? configured
            : throw new ExternalRuntimeException(
                "ACP runtime "
                    + name
                    + " is not configured on the Main server. Restore acpRuntimes."
                    + name
                    + " and restart, then Continue; the input is kept."
            );
        home = config.HomeDirectory(Manager.DataRoot);
        contextId = SessionWait.Text(envelope["externalRuntime"]?["contextId"]);
        selection = envelope["acpSelection"] as JsonObject;
    }

    // The private directory is keyed by a Foxwarm context ID: the agent assigns its own session
    // ID only after the directory is passed to session/new.
    protected override string ContextDirectory(string externalId) =>
        config.ContextDirectory(Manager.DataRoot, contextId ?? externalId);

    protected override string? UnavailableReason(string cwd) =>
        config.UnavailableReason(Manager, cwd);

    protected override void ValidateResume()
    {
        if (Profile.ResumeUnavailable(Cwd, ResumeId!) is { } reason)
            throw new ExternalRuntimeException(reason);
    }

    protected override void PrepareCheckpoint() => Checkpoint["contextId"] ??= ExternalId;

    // The tool-surface report arrives on the agent's stdio, a tool call over HTTP; nothing orders
    // the two, so a call can reach Foxwarm before the driver has read a report the agent already
    // sent. The call waits outside the run lane, which the report's observation needs, until the
    // report is accepted or the wait ends. Claude Code reports before its first model request, so a
    // real call follows the report by at least a model round trip.
    protected override async Task BeforeToolCallAsync(CancellationToken token)
    {
        if (!Profile.RequiresToolSurfaceReport || toolSurface.Task.IsCompleted)
            return;
        try
        {
            await toolSurface.Task.WaitAsync(ToolSurfaceWait, token);
        }
        catch (TimeoutException) { }
    }

    // A Foxwarm tool call is admitted only after the agent reported an accepted tool surface.
    // A refused call also fails the turn at the next update.
    protected override string? ToolCallRefusal()
    {
        if (!Profile.RequiresToolSurfaceReport || toolSurfaceReported)
            return null;
        toolCallBeforeReport = true;
        return DisplayName + " called a Foxwarm tool before reporting its tool configuration.";
    }

    private async Task<JsonArray> WithHandoffAsync(JsonArray input)
    {
        var inputBytes = input.Sum(part => (long)Encoding.UTF8.GetByteCount(SessionWait.Text(part?["text"]) ?? ""));
        if (inputBytes >= RuntimeTransfer.PromptBytes)
            return input;
        var budget = RuntimeTransfer.PromptBytes - (int)inputBytes;
        var transfer = RuntimeTransfer.ForExternal(Snapshot, Owner.Archive, Manager.Models.Capture(),
            RuntimeTransfer.Frontier(Checkpoint), budget, Manager.Capabilities.MasterNode);
        if (transfer.Text.Length == 0)
            return input;
        var text = RedactInput(TextInput(transfer.Text));
        if (Encoding.UTF8.GetByteCount(SessionWait.Text(text["text"]) ?? "") > budget)
            return input;
        var history = new JsonArray(text);
        if (transfer.Images.Length > 0)
        {
            var images = new JsonObject
            {
                ["role"] = "user",
                ["parts"] = new JsonArray(transfer.Images.Select(part => part.DeepClone()).ToArray()),
            };
            var projected = await Manager.Images.HydrateAsync([images], "anthropic", compactPlan: true,
                token: Run.Cancellation.Token);
            foreach (var part in projected[0]["parts"]!.AsArray().OfType<JsonObject>())
                if (part["inlineData"] is JsonObject inline)
                    history.Add(ImageInput(inline));
        }
        foreach (var part in input)
            history.Add(part!.DeepClone());
        return history;
    }

    protected override JsonObject TextInput(string text) =>
        new() { ["type"] = "text", ["text"] = text };

    protected override JsonObject ImageInput(JsonObject inline) =>
        new()
        {
            ["type"] = "image",
            ["mimeType"] = inline["mimeType"]?.DeepClone(),
            ["data"] = inline["data"]?.DeepClone(),
        };

    protected override async Task ExecuteAsync(IReadOnlyList<JsonObject> input)
    {
        if (!OperatingSystem.IsLinux())
            throw new PlatformNotSupportedException();
        if (home is not null)
        {
            PrivateDirectory(AcpRuntimeConfiguration.RootDirectory(Manager.DataRoot, config.Name));
            PrivateDirectory(home);
            Profile.PrepareHome(home);
        }
        var start = ExternalProcess.StartInfo(config.Executable, Cwd, Profile.Arguments(home));
        foreach (var name in Profile.ClearedEnvironment)
            start.Environment.Remove(name);
        var process = StartProcess(start);
        rpc = new AcpConnection(process, DisplayName, Run.Cancellation.Token);
        var initialized = await SetupAsync(
            "initialize",
            new JsonObject
            {
                ["protocolVersion"] = ProtocolVersion,
                ["clientCapabilities"] = new JsonObject
                {
                    ["fs"] = new JsonObject { ["readTextFile"] = false, ["writeTextFile"] = false },
                    ["terminal"] = false,
                },
                ["clientInfo"] = new JsonObject
                {
                    ["name"] = "foxwarm",
                    ["version"] = ProductVersion.Value,
                },
            }
        );
        if (SessionWait.Number(initialized["protocolVersion"]) != ProtocolVersion)
            throw new ExternalRuntimeException(
                DisplayName + " does not support ACP protocol version 1."
            );
        var version = SessionWait.Text(initialized["agentInfo"]?["version"]);
        if (Profile.QualifiedVersion is { } qualified && version != qualified)
            throw new ExternalRuntimeException(
                DisplayName
                    + " adapter "
                    + (version ?? "(unknown version)")
                    + " isn't the release this Foxwarm version supports ("
                    + qualified
                    + "). Install it on the Main server with `"
                    + Profile.InstallCommand
                    + "`, then Continue; the input is kept."
            );
        if (version is { Length: > 0 })
            Checkpoint["agentVersion"] = version;
        var parameters = new JsonObject
        {
            ["cwd"] = Cwd,
            ["mcpServers"] = new JsonArray(
                new JsonObject
                {
                    ["type"] = "http",
                    ["name"] = "foxwarm",
                    ["url"] = Manager.RuntimeMcpEndpoint!.AbsoluteUri,
                    ["headers"] = new JsonArray(
                        new JsonObject
                        {
                            ["name"] = "Authorization",
                            ["value"] = "Bearer " + Run.Token,
                        }
                    ),
                }
            ),
            ["_meta"] = Profile.SessionMeta(Instructions()),
        };
        if (Profile.SessionConfigOptions is { } options)
            parameters["configOptions"] = options;
        JsonObject opened;
        if (ResumeId is null)
        {
            opened = await SetupAsync("session/new", parameters, "start a new context");
            sessionId = SessionWait.Text(opened["sessionId"]) is { Length: > 0 and <= 4096 } created
                ? created
                : throw new ExternalRuntimeException(DisplayName + " did not return a context ID.");
            Checkpoint["sessionId"] = sessionId;
        }
        else
        {
            sessionId = ResumeId;
            parameters["sessionId"] = sessionId;
            opened = await SetupAsync(
                "session/resume",
                parameters,
                "resume this Session's context"
            );
        }
        await SaveCheckpointAsync();
        ObserveConfiguration(opened);
        await ToolsListedAsync();
        try
        {
            await ApplySelectionAsync();
        }
        catch (ExternalRuntimeException)
        {
            // The input is still pending. Offer the newly discovered choices for correcting
            // the setting, while restoring the original context and submission frontier.
            CaptureOptions();
            throw;
        }
        var prompt = new JsonArray(input.Select(part => (JsonNode)part.DeepClone()).ToArray());
        foreach (var block in prompt.OfType<JsonObject>())
            if (SessionWait.Text(block["type"]) == "text")
                block["text"] = Profile.EscapePrompt(SessionWait.Text(block["text"]) ?? "");
        var request = RedactInput(new JsonObject { ["sessionId"] = sessionId, ["prompt"] = prompt });
        if (Checkpoint.ContainsKey(RuntimeTransfer.Pending))
            request["prompt"] = await WithHandoffAsync(request["prompt"]!.AsArray());
        BeginDraft();
        await MarkSubmittedAsync();
        var id = await rpc.RequestAsync("session/prompt", request);
        while (true)
        {
            var message =
                await rpc.ReceiveAsync(Run.Cancellation.Token)
                ?? throw new ExternalRuntimeException(
                    DisplayName
                        + " ended without a result. The input outcome is unknown and will not be replayed automatically."
                );
            if (AcpConnection.IsResponse(message, id))
            {
                await ObserveAsync(() => ResultAsync(message));
                break;
            }
            await HandleAsync(message);
        }
        await rpc.CloseInputAsync();
        if (!await process.ExitedWithinAsync(TimeSpan.FromSeconds(2)))
            await process.StopAsync();
    }

    // A request whose failure is known to precede input submission.
    private async Task<JsonObject> SetupAsync(
        string method,
        JsonObject parameters,
        string? purpose = null
    )
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Run.Cancellation.Token);
        timeout.CancelAfter(SetupTimeout);
        var id = await rpc.RequestAsync(method, parameters.DeepClone());
        try
        {
            while (true)
            {
                var message =
                    await rpc.ReceiveAsync(timeout.Token)
                    ?? throw new ExternalRuntimeException(
                        DisplayName + " exited before answering " + method + "."
                    );
                if (AcpConnection.IsResponse(message, id))
                    return AcpConnection.Result(message);
                await HandleAsync(message);
            }
        }
        catch (OperationCanceledException) when (!Run.Cancellation.IsCancellationRequested)
        {
            throw new ExternalRuntimeException(
                DisplayName + " did not answer " + method + " in time."
            );
        }
        catch (AcpRequestException error) when (error.Code == -32000)
        {
            throw new ExternalRuntimeException(SignInRequired());
        }
        catch (AcpRequestException error) when (method == "session/resume")
        {
            throw new ExternalRuntimeException(
                DisplayName
                    + " could not resume this Session's context ("
                    + error.Message
                    + "). Clear this Session to start a new context; previous input will not be replayed."
            );
        }
        catch (AcpRequestException error)
        {
            throw new ExternalRuntimeException(
                DisplayName
                    + " could not "
                    + (purpose ?? method)
                    + ": "
                    + error.Message
                    + (method == "session/set_config_option" ? SelectionRecovery : "")
            );
        }
    }

    private string SignInRequired() =>
        Profile.LoginArguments(home) is { } arguments
            ? DisplayName
                + " requires sign-in. As the account that runs the Main server, run `"
                + string.Join(" ", new[] { config.Executable }.Concat(arguments).Select(ShellWord))
                + "` in a terminal, open the link it prints and paste the code back, then Continue."
            : DisplayName
                + " requires sign-in. Sign in as the account that runs the Main server, then Continue.";

    private static string ShellWord(string word) =>
        word.Length > 0 && word.All(c => char.IsAsciiLetterOrDigit(c) || "_./:=@%+-".Contains(c))
            ? word
            : "'" + word.Replace("'", "'\\''") + "'";

    // The agent loads MCP tools without reporting failure, so confirm that this run's credential
    // fetched the tool list and that the agent can declare all of it.
    private async Task ToolsListedAsync()
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(Run.Cancellation.Token);
        timeout.CancelAfter(ToolsTimeout);
        var listed = Run.ToolsListed;
        try
        {
            while (!listed.IsCompleted)
            {
                var available = rpc.AvailableAsync(timeout.Token);
                await Task.WhenAny(listed, available);
                if (listed.IsCompleted)
                    break;
                if (!await available)
                    throw new ExternalRuntimeException(
                        DisplayName + " exited before loading the Foxwarm tools."
                    );
                if (await rpc.ReceiveAsync(timeout.Token) is { } message)
                    await HandleAsync(message);
            }
        }
        catch (OperationCanceledException) when (!Run.Cancellation.IsCancellationRequested)
        {
            throw new ExternalRuntimeException(
                DisplayName
                    + " did not load the Foxwarm tools. Check that it can reach the Main server's HTTP listener."
            );
        }
        var bytes = await listed;
        if ((ToolBudgetOverride ?? Profile.ToolBudgetBytes) is int budget && bytes > budget)
            throw new ExternalRuntimeException(
                "This Session's Foxwarm tool list is "
                    + bytes
                    + " bytes, over the "
                    + budget
                    + "-byte limit that "
                    + DisplayName
                    + " declares in full; the turn was not started. Reduce the MCP tools available to this Session, then Continue."
            );
    }

    private async Task HandleAsync(JsonObject message)
    {
        var method = SessionWait.Text(message["method"]);
        if (method is null)
            return; // A late or unrelated reply.
        var parameters = message["params"] as JsonObject ?? new JsonObject();
        if (message.ContainsKey("id"))
        {
            if (method == "session/request_permission")
            {
                var reply = await ObservePermissionAsync(parameters);
                await rpc.RespondAsync(message["id"], reply);
            }
            else
                await rpc.RespondErrorAsync(message["id"], -32601, "Method not found");
            return;
        }
        if (method == "session/update" && parameters["update"] is JsonObject update)
        {
            if (
                SessionWait.Text(update["sessionUpdate"])
                    is "config_option_update"
                        or "usage_update"
                && sessionId is not null
                && SessionWait.Text(parameters["sessionId"]) != sessionId
            )
                return;
            // Any update shows the agent is alive, including one without text such as its tools'.
            Owner.NoteExternalActivity();
            await ObserveAsync(() => UpdateAsync(update));
        }
        else
            await ObserveAsync(() =>
            {
                if (Profile.ObserveNotification(method, parameters, Checkpoint))
                {
                    toolSurfaceReported = true;
                    toolSurface.TrySetResult();
                }
                return Task.CompletedTask;
            });
    }

    private async Task<JsonObject> ObservePermissionAsync(JsonObject parameters)
    {
        var toolCall = parameters["toolCall"] as JsonObject ?? new JsonObject();
        if (SessionWait.Text(toolCall["toolCallId"]) is { } callId)
            await ObserveAsync(() => ToolCallAsync(callId, toolCall));
        // Foxwarm authorizes its own tools inside /runtime/mcp; every native tool is refused
        // except one the profile admits.
        var allowed =
            Profile.IsFoxwarmTool(Profile.ToolName(toolCall))
            || Profile.PermitsNativeTool(toolCall, home, sessionId);
        var options = (parameters["options"] as JsonArray ?? []).OfType<JsonObject>().ToArray();
        var choice = allowed
            ? options.FirstOrDefault(o => SessionWait.Text(o["kind"]) == "allow_once")
            : options.FirstOrDefault(o => SessionWait.Text(o["kind"]) == "reject_once")
                ?? options.FirstOrDefault(o => SessionWait.Text(o["kind"]) == "reject_always");
        return new JsonObject
        {
            ["outcome"] = choice is null
                ? new JsonObject { ["outcome"] = "cancelled" }
                : new JsonObject
                {
                    ["outcome"] = "selected",
                    ["optionId"] = choice["optionId"]?.DeepClone(),
                },
        };
    }

    // Refuses model output that precedes the agent's required report of its tool surface.
    private void RequireToolSurface()
    {
        if (toolCallBeforeReport || Profile.RequiresToolSurfaceReport && !toolSurfaceReported)
            throw ToolSurfaceMissing();
    }

    private ExternalRuntimeException ToolSurfaceMissing() =>
        new(
            DisplayName
                + " did not report its tool configuration before the model responded. The input outcome is unknown and will not be replayed automatically."
        );

    private async Task UpdateAsync(JsonObject update)
    {
        var previousModel = SessionWait.Text(Checkpoint["model"]);
        Profile.ObserveUpdate(update, Checkpoint);
        var kind = SessionWait.Text(update["sessionUpdate"]);
        if (kind is "agent_message_chunk" or "agent_thought_chunk" or "tool_call")
            RequireToolSurface();
        switch (kind)
        {
            case "agent_message_chunk":
                if (Profile.IsAgentNotice(update))
                    break;
                if (ChunkText(update) is { } text)
                {
                    // Remember where a message that may echo a request error starts, so a
                    // failed request can remove it from the partial text.
                    var messageId = SessionWait.Text(update["messageId"]);
                    if (Text.Length == 0 || messageId != lastMessageId)
                        echoStart = Profile.MayEchoError(update) ? Text.Length : -1;
                    lastMessageId = messageId;
                    Text.Append(text);
                    PublishDraft();
                }
                break;
            case "agent_thought_chunk":
                if (ChunkText(update) is { } thought)
                {
                    Reasoning.Append(thought);
                    PublishDraft();
                }
                break;
            case "tool_call":
            case "tool_call_update":
                if (SessionWait.Text(update["toolCallId"]) is { } callId)
                    await ToolCallAsync(callId, update);
                break;
            case "usage_update":
                var changed = AcpUsage.Update(Checkpoint, update);
                if (
                    InputMayBeAccepted
                    && (changed || previousModel != SessionWait.Text(Checkpoint["model"]))
                )
                    await SaveCheckpointAsync();
                break;
            case "config_option_update":
                ObserveConfiguration(update);
                if (InputMayBeAccepted && CaptureOptions())
                    await SaveCheckpointAsync();
                break;
        }
    }

    private static string? ChunkText(JsonObject update) =>
        update["content"] is JsonObject content && SessionWait.Text(content["type"]) == "text"
            ? SessionWait.Text(content["text"])
            : null;

    private async Task ToolCallAsync(string callId, JsonObject update)
    {
        if (!toolCalls.TryGetValue(callId, out var call))
        {
            call = new ToolCall();
            toolCalls[callId] = call;
        }
        foreach (var key in new[] { "title", "kind", "status" })
            if (update[key] is JsonValue value)
                call.Fields[key] = value.DeepClone();
        if (Profile.ToolName(update) is { } toolName)
            call.Fields["name"] = toolName;
        if (Profile.IsFoxwarmTool(SessionWait.Text(call.Fields["name"])))
        {
            // Foxwarm writes the call and its result itself; the echo is only a text boundary.
            if (!call.Foxwarm)
                await CommitTextAsync();
            call.Foxwarm = true;
            return;
        }
        if (update["args"] is JsonObject || update["rawInput"] is JsonObject)
        {
            var input = new JsonObject { ["name"] = call.Fields["name"]?.DeepClone() };
            foreach (var key in new[] { "args", "rawInput" })
                input[key] = update[key]?.DeepClone();
            call.Permitted = Profile.PermitsNativeTool(input, home, sessionId);
        }
        var status = SessionWait.Text(call.Fields["status"]);
        if (status is not ("completed" or "failed") || call.Recorded)
            return;
        if (call.Permitted)
        {
            // Admitted in every layer; its result belongs to the agent's own context.
            call.Recorded = true;
            return;
        }
        call.Recorded = true;
        await CommitTextAsync();
        var detail = (JsonObject)call.Fields.DeepClone();
        detail["id"] = callId;
        await ObservationAsync("native_tool", detail);
        if (status == "completed")
            await NativeToolExecutedAsync(call);
    }

    private async Task NativeToolExecutedAsync(ToolCall call)
    {
        try
        {
            await rpc.NotifyAsync("session/cancel", new JsonObject { ["sessionId"] = sessionId });
        }
        catch (IOException) { }
        throw new ExternalRuntimeException(
            DisplayName
                + " ran its own tool "
                + (SessionWait.Text(call.Fields["name"] ?? call.Fields["title"]) ?? "(unnamed)")
                + " outside Foxwarm's authorization. The turn was stopped; check the agent's configuration before continuing."
        );
    }

    private async Task CommitTextAsync()
    {
        var parts = new JsonArray();
        if (Reasoning.Length > 0)
            parts.Add(new JsonObject { ["thinking"] = Reasoning.ToString() });
        if (!string.IsNullOrWhiteSpace(Text.ToString()))
            parts.Add(new JsonObject { ["text"] = Text.ToString() });
        if (parts.Count > 0)
            await AssistantAsync(parts);
        else
            Text.Clear();
        echoStart = -1;
        lastMessageId = null;
    }

    private void ObserveConfiguration(JsonObject source)
    {
        if (
            Profile.ConfigurationNamesModel
            && SessionWait.Text(source["models"]?["currentModelId"]) is { Length: > 0 } model
        )
            Checkpoint["model"] = model;
        if (source["configOptions"] is JsonArray entries)
            selectors.Observe(entries, Checkpoint, Profile.ConfigurationNamesModel);
    }

    private bool CaptureOptions()
    {
        // An empty list is a discovery result. Before discovery (e.g. after Clear) the
        // list is absent, so the picker can distinguish unavailable from still unknown.
        if (JsonNode.DeepEquals(AcpControls["configOptions"], selectors.Options))
            return false;
        AcpControls["configOptions"] = selectors.Options.DeepClone();
        return true;
    }

    // A new process may reopen a different default. Only this process can say which values
    // are offered; the reply to changing the model replaces the effort list as well.
    private async Task ApplySelectionAsync()
    {
        foreach (var field in AcpSessionOptions.Fields)
        {
            if (SessionWait.Text(selection?[field]) is not { } requested)
                continue;
            var label = field == AcpSessionOptions.Model ? "model" : "reasoning effort";
            if (selectors.ConfigId(field, requested) is not { } id)
                throw SelectionFailure(label, requested);
            if (SessionWait.Text(selectors.Options[field]?["currentValue"]) == requested)
                continue;
            var response = await SetupAsync(
                "session/set_config_option",
                new JsonObject
                {
                    ["sessionId"] = sessionId,
                    ["configId"] = id,
                    ["value"] = requested,
                },
                "set the selected " + label
            );
            ObserveConfiguration(response);
            if (
                response["configOptions"] is not JsonArray
                || SessionWait.Text(selectors.Options[field]?["currentValue"]) != requested
            )
                throw SelectionFailure(label, requested);
        }
        if (
            SessionWait.Text(selection?["model"]) is { } model
            && SessionWait.Text(selectors.Options["model"]?["currentValue"]) != model
        )
            throw SelectionFailure("model", model);
        CaptureOptions();
        if (selection is null)
            AcpControls.Remove("appliedSelection");
        else
            AcpControls["appliedSelection"] = selection.DeepClone();
    }

    private const string SelectionRecovery =
        ". Choose another value or let the runtime choose, then Continue; the input is kept.";

    private ExternalRuntimeException SelectionFailure(string label, string requested) =>
        new(
            DisplayName
                + " could not apply the selected "
                + label
                + " ("
                + requested
                + ")"
                + SelectionRecovery
        );

    private async Task ResultAsync(JsonObject reply)
    {
        // The agent may stream a request error as a message before failing the request.
        if (reply["error"] is not null && echoStart >= 0 && echoStart <= Text.Length)
            Text.Length = echoStart;
        JsonObject result;
        try
        {
            result = AcpConnection.Result(reply);
        }
        catch (AcpRequestException error) when (error.Code == -32000)
        {
            throw new ExternalRuntimeException(
                SignInRequired()
                    + " The input outcome is unknown and will not be replayed automatically."
            );
        }
        catch (AcpRequestException error)
        {
            throw new ExternalRuntimeException(
                DisplayName
                    + " reported an error: "
                    + error.Message
                    + ". The input outcome is unknown and will not be replayed automatically."
            );
        }
        // A native tool that never reached a final status may have run.
        if (
            toolCalls.Values.FirstOrDefault(c => !c.Foxwarm && !c.Recorded && !c.Permitted) is
            { } open
        )
        {
            open.Recorded = true;
            await ObservationAsync("native_tool", (JsonObject)open.Fields.DeepClone());
            await NativeToolExecutedAsync(open);
        }
        var stopReason = SessionWait.Text(result["stopReason"]) ?? "end_turn";
        var usage = result["usage"] as JsonObject;
        if (Profile.FailedTurn(stopReason, usage, Text.ToString()) is { } failure)
        {
            var remaining = Profile.WithoutFailure(Text.ToString());
            Text.Clear().Append(remaining);
            throw new ExternalRuntimeException(
                DisplayName
                    + " reported a failed turn: "
                    + failure
                    + ". Its input and tool outcomes will not be replayed automatically."
            );
        }
        if (stopReason == "cancelled")
            throw new ExternalRuntimeException(
                DisplayName
                    + " cancelled the turn. The input outcome is unknown and will not be replayed automatically."
            );
        // A refused tool call fails the turn even when no output followed it.
        if (toolCallBeforeReport)
            throw ToolSurfaceMissing();
        // Fence admission before result publication and process termination.
        Manager.RuntimeCredentials.Retire(Run);
        await CommitTextAsync();
        await CompleteAsync(AcpUsage.Result(Checkpoint, stopReason, usage));
    }
}
