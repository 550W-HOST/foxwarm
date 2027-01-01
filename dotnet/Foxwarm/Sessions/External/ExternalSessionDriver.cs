using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Tools;

namespace Foxwarm.Sessions;

// One trusted Main-local external CLI run for one committed input. The Session processor owns
// its lifetime. This base owns the protocol-independent run: checkpoint preflight, the private
// context directory, input after the committed frontier and Continue text, the exact-run
// credential and its tool callback, frontier recording before submission, partial text and the
// interrupted/restored checkpoint on failure, lane joins and canonical assistant/observation
// rows. A protocol driver supplies only process launch and the wire mapping.
internal abstract class ExternalSessionDriver(
    SessionManager manager,
    SessionOwner owner,
    LocalSessionTurnHost host
)
{
    // Continue is new explicit input, never a replay of a possibly accepted message.
    internal const string ContinueText =
        "Continue from the existing conversation. The prior input may already have been processed; do not repeat completed tool effects.";

    private readonly HashSet<string> observed = new(StringComparer.Ordinal);
    private CancellationTokenRegistration processStop;
    private string? stream;

    protected bool InputMayBeAccepted { get; private set; }
    protected SessionManager Manager => manager;
    protected SessionOwner Owner => owner;
    protected LocalSessionTurnHost Host => host;
    protected StringBuilder Text { get; } = new();
    protected StringBuilder Reasoning { get; } = new();
    protected JsonObject Checkpoint { get; set; } = new();
    protected JsonObject AcpControls { get; private set; } = null!;
    protected JsonObject? LastAssistant { get; private set; }
    protected SessionSnapshot Snapshot { get; private set; } = null!;
    protected ExternalRuntimeRun Run { get; private set; } = null!;
    protected ExternalProcess? Process { get; private set; }

    // The recorded external context, or null when this run starts a new one.
    protected string? ResumeId { get; private set; }

    // The external context ID for a resumed context, or a fresh UUID a driver may use.
    protected string ExternalId { get; private set; } = "";

    protected string Cwd { get; private set; } = "";

    // Product name for errors and observations, for example "Claude Code".
    protected abstract string DisplayName { get; }

    // Persisted runtime kind, used for row metadata and the usage source label.
    protected abstract string RuntimeKind { get; }

    protected abstract TimeSpan CredentialLifetime { get; }

    // Capture configuration before any checkpoint mutation; throw when it is missing or invalid.
    protected abstract void Configure(JsonObject envelope);

    protected abstract string ContextDirectory(string externalId);

    // Local launch prerequisites only. Never runs the CLI or reads its account.
    protected abstract string? UnavailableReason(string cwd);

    // Runtime-specific resume preconditions, checked after the private directories exist.
    protected virtual void ValidateResume() { }

    // Checkpoint fields set before the run starts. By default the context ID is chosen by Foxwarm.
    protected virtual void PrepareCheckpoint() => Checkpoint["sessionId"] = ExternalId;

    protected abstract JsonObject TextInput(string text);

    protected abstract JsonObject ImageInput(JsonObject inline);

    // Launch, submit and observe until a successful result. Throwing leaves the base to settle
    // the run: a failure before MarkSubmittedAsync restores the previous checkpoint, a later
    // one marks it interrupted.
    protected abstract Task ExecuteAsync(IReadOnlyList<JsonObject> input);

    // Waits, outside the run lane, for state a tool call's admission depends on that arrives on
    // another transport than the call itself.
    protected virtual Task BeforeToolCallAsync(CancellationToken token) => Task.CompletedTask;

    // Runtime-specific admission of a Foxwarm tool call: a reason refuses it without effect.
    protected virtual string? ToolCallRefusal() => null;

    // Removes per-run files after the process and admitted tool work have drained.
    protected virtual void Cleanup() { }

    // Largest tool-result text the agent hands its model in full, or null (AcpProfile).
    protected virtual int? ToolResultTextBytes => null;

    // Whether the agent reads structuredContent in place of text blocks (AcpProfile).
    protected virtual bool PrefersStructuredContent => false;

    internal async Task<ChatResult> RunAsync(CancellationToken token)
    {
        if (!OperatingSystem.IsLinux())
            throw new PlatformNotSupportedException(
                DisplayName + " Session hosting currently requires Linux."
            );
        Snapshot = owner.Entry.Snapshot();
        Configure(Snapshot.AuthorityEnvelope);
        Checkpoint = (JsonObject)(
            Snapshot.AuthorityEnvelope["externalRuntime"]?.DeepClone()
            ?? new JsonObject { ["status"] = "new" }
        );
        var previousCheckpoint = (JsonObject)Checkpoint.DeepClone();
        AcpControls = Snapshot.AuthorityEnvelope["acpControls"]?.DeepClone().AsObject() ?? new();
        ResumeId = SessionWait.Text(Checkpoint["sessionId"]);
        ExternalId = ResumeId ?? Guid.NewGuid().ToString();
        Cwd = ContextDirectory(ExternalId);
        if (UnavailableReason(Cwd) is { } unavailable)
            throw new ExternalRuntimeException(unavailable);
        if (ResumeId is not null && SessionWait.Text(Checkpoint["cwd"]) != Cwd)
            throw new ExternalRuntimeException(
                DisplayName
                    + " context does not use this Main server's private runtime directory. Clear this Session to start a new private context; previous input will not be replayed."
            );
        if (ResumeId is not null && !Directory.Exists(Cwd))
            throw new ExternalRuntimeException(
                DisplayName
                    + " private working directory is unavailable. Restore it or Clear this Session; previous input will not be replayed."
            );
        PrivateDirectory(Path.GetDirectoryName(Cwd)!);
        PrivateDirectory(Cwd);
        if (ResumeId is not null)
            ValidateResume();
        Checkpoint["cwd"] = Cwd;
        PrepareCheckpoint();
        // A Node or cwd change made outside the agent's own tool calls reaches it as it reaches a
        // native Session's model: one persisted notice, submitted with the next input.
        if (
            await owner.Entry.SaveLane.AdoptRuntimePlacementAsync(
                SessionManager.ResolveExecutionNode(Snapshot.AuthorityEnvelope),
                SessionWait.Text(Snapshot.AuthorityEnvelope["cwd"]) ?? ""
            )
        )
            Snapshot = owner.Entry.Snapshot();
        var inputParts = await InputAsync(token);
        // A long run only needs the submitted sequence and instruction snapshot from here.
        Snapshot = Snapshot with
        {
            History = Checkpoint.ContainsKey(RuntimeTransfer.Pending) ? Snapshot.History : SessionHistory.Empty,
        };
        Checkpoint["submittedThroughSeq"] ??= 0;
        Checkpoint["status"] = "running";
        try
        {
            await SaveCheckpointAsync();
        }
        catch (AuthorityCommittedException)
        {
            Checkpoint = previousCheckpoint;
            await SaveCheckpointAsync();
            throw;
        }
        ExternalRuntimeRun? run = null;
        run = manager.RuntimeCredentials.Issue(
            owner,
            CredentialLifetime,
            () =>
                manager.Accepting
                && manager.Find(owner.Id) == owner
                && owner.Entry.HasProcessor
                && owner.Entry.WithState(s => s.Busy && !s.Stopping)
                && !owner.Registry.Runner.Closing
                && ReferenceEquals(host.RuntimeTools.ExternalRun, run)
        );
        Run = run;
        host.RuntimeTools.ExternalRun = run;
        ToolAuthorizationUnavailableException? policyFailure = null;
        run.Definitions = () => manager.RuntimeModelDefinitions(owner);
        run.Call = async (name, args, requestToken) =>
        {
            await BeforeToolCallAsync(requestToken);
            await run.Lane.WaitAsync(requestToken);
            try
            {
                run.Require();
                if (ToolCallRefusal() is { } refusal)
                    return McpInboundCatalog.Error(refusal);
                var parsed = FunctionCallArguments.Parse(args);
                var call = new JsonObject
                {
                    ["id"] = "runtime-" + Guid.NewGuid().ToString("N"),
                    ["name"] = name,
                    ["args"] = parsed.Args,
                };
                if (parsed.ArgsParseError is { } error)
                {
                    call["argsParseError"] = error;
                    call["rawArgsText"] = parsed.RawArgsText;
                }
                var result = await host.ExecuteRuntimeToolAsync(
                    call,
                    requestToken,
                    textOnly: PrefersStructuredContent
                );
                owner.NoteExternalActivity();
                return await WithMidTurnInputAsync(result, requestToken);
            }
            catch (ToolAuthorizationUnavailableException error)
            {
                policyFailure = error;
                manager.RuntimeCredentials.Retire(run);
                throw;
            }
            finally
            {
                run.Lane.Release();
            }
        };
        using var cancellation = token.Register(run.Revoke);
        using var identityCancellation = owner.Entry.IdentityLossToken.Register(run.Revoke);
        using var renewalStop = new CancellationTokenSource();
        var renewal = RenewAsync(run, CredentialLifetime, renewalStop.Token);
        try
        {
            run.Require();
            owner.BeginExternalGeneration();
            await ExecuteAsync(inputParts);
            return new ChatResult(LastAssistant) { Terminal = false };
        }
        catch
        {
            manager.RuntimeCredentials.Retire(run);
            if (Process is not null)
                await Process.StopAsync();
            // Join admitted tool effects before publishing interruption or releasing the processor.
            await run.Lane.WaitAsync();
            try
            {
                if (Text.Length > 0 || Reasoning.Length > 0)
                {
                    var partial = new JsonArray();
                    if (Reasoning.Length > 0)
                        partial.Add(new JsonObject { ["thinking"] = Reasoning.ToString() });
                    if (Text.Length > 0)
                        partial.Add(new JsonObject { ["text"] = Text.ToString() });
                    await AssistantAsync(partial, incomplete: true);
                }
                if (InputMayBeAccepted)
                    Checkpoint["status"] = "interrupted";
                else
                    Checkpoint = previousCheckpoint;
                await SaveCheckpointAsync();
            }
            finally
            {
                run.Lane.Release();
            }
            if (policyFailure is not null)
                System
                    .Runtime.ExceptionServices.ExceptionDispatchInfo.Capture(policyFailure)
                    .Throw();
            token.ThrowIfCancellationRequested();
            throw;
        }
        finally
        {
            manager.RuntimeCredentials.Retire(run);
            owner.ClearDraft();
            owner.EndExternalGeneration();
            renewalStop.Cancel();
            await renewal;
            processStop.Dispose();
            if (Process is not null)
                await Process.DisposeAsync();
            await run.Lane.WaitAsync();
            try
            {
                host.RuntimeTools.ExternalRun = null;
                run.Call = null;
                run.Definitions = null;
            }
            finally
            {
                run.Lane.Release();
            }
            // No credential survives the run; the CLI's own account and transcript are not touched.
            Cleanup();
        }
    }

    private async Task<List<JsonObject>> InputAsync(CancellationToken token)
    {
        var frontier = RuntimeTransfer.Frontier(Checkpoint);
        var messages = Snapshot
            .History.Where(row => row.Sequence > frontier && row.Role == "user" && row.IsModelVisible)
            .Select(row => row.ToJson())
            .ToArray();
        var inputParts = new List<JsonObject>();
        var notices = 0;
        if (messages.Length > 0)
        {
            var hydrated = await manager.Images.HydrateAsync(messages, "anthropic", token: token);
            foreach (var row in hydrated)
            foreach (var part in (row["parts"] as JsonArray ?? []).OfType<JsonObject>())
            {
                if (SessionWait.Text(part["text"] ?? part["system"]) is { } value)
                {
                    inputParts.Add(TextInput(value));
                    if (
                        part["system"] is not null
                        && value.StartsWith(SettingsNotice, StringComparison.Ordinal)
                    )
                        notices++;
                }
                if (part["inlineData"] is JsonObject inline)
                    inputParts.Add(ImageInput(inline));
            }
        }
        // A settings notice alone is not input: it accompanies Continue or waits for input.
        if (inputParts.Count == notices)
        {
            if (!ExternalRuntimeState.Interrupted(Snapshot.AuthorityEnvelope)
                && !SessionCatalog.Flag(Checkpoint[RuntimeTransfer.Continue]))
                throw new ExternalRuntimeException("No unsubmitted input is available.");
            inputParts.Add(TextInput(ContinueText));
        }
        return inputParts;
    }

    private const string SettingsNotice = "<foxwarm-system kind=\"session-settings-changed\"";

    // The committed instruction snapshot, after the same secret stage as model requests.
    protected string Instructions() =>
        Foxwarm.Secrets.SecretRequestStage.Text(
            manager.Secrets,
            SessionWait.Text(Snapshot.AuthorityEnvelope["persistentMemorySnapshot"]) ?? "",
            "model-request",
            owner.Id
        );

    protected JsonNode RedactInput(JsonNode input) =>
        manager.Secrets?.Redact(input, "model-request", owner.Id) ?? input;

    protected ExternalProcess StartProcess(ProcessStartInfo start)
    {
        var process = ExternalProcess.Start(start, DisplayName);
        Process = process;
        Run.ChildAlive = () => !process.HasExited;
        processStop = Run.Cancellation.Token.Register(process.Interrupt);
        return process;
    }

    // Input that arrived during the turn reaches the agent in the result of its next Foxwarm tool
    // call, after the call's own content, as a native Session reads queued input at its next
    // step: the same rows and blocks a prompt would carry. Only after the prompt was submitted, so
    // the advanced frontier stays ahead of MarkSubmittedAsync. A protocol that can steer a running
    // turn itself would replace this carrier, not the selection and commit in the host.
    private async Task<JsonObject> WithMidTurnInputAsync(JsonObject result, CancellationToken token)
    {
        if (
            !InputMayBeAccepted
            || token.IsCancellationRequested
            || result["content"] is not JsonArray content
        )
            return result;
        var candidates = host.MidTurnCandidates();
        if (candidates.Count == 0)
            return result;
        // Each candidate is prepared as the agent would receive it. Only the leading ones that are
        // ready and fit are taken: within the agent's inline text limit, since text it moves out
        // of its model's view would hide the input, and within the bridge's result limit. The rest
        // stays queued in order for a later call or the next turn.
        var text = RuntimeMcpService.TextBytes(content);
        long bytes = Encoding.UTF8.GetByteCount(result.ToJsonText());
        var selected = new List<QueueItem>();
        foreach (var candidate in candidates)
        {
            JsonNode[] blocks;
            try
            {
                var prepared = await manager.Images.HydrateAsync(
                    candidate.Rows,
                    "anthropic",
                    token: token
                );
                blocks = [.. RuntimeMcpService.InputContent(prepared).Select(RedactInput)];
            }
            catch (Exception)
            {
                // A cancelled call takes nothing; input that can't be prepared waits, in order.
                if (token.IsCancellationRequested)
                    return result;
                break;
            }
            text += RuntimeMcpService.TextBytes(blocks);
            bytes += blocks.Sum(block => Encoding.UTF8.GetByteCount(block.ToJsonText()) + 1L);
            if (text > ToolResultTextBytes || bytes > McpInboundHttp.MaxResultBytes - ResultMargin)
                break;
            selected.Add(candidate.Item);
        }
        IReadOnlyList<JsonObject> rows;
        try
        {
            rows = await host.AppendMidTurnInputAsync(Checkpoint, selected, token);
        }
        catch (AuthorityCommittedException)
        {
            // The input is submitted even though the call reports the failure: a later
            // checkpoint save must not write the older frontier back.
            AdoptPublishedFrontier();
            throw;
        }
        if (rows.Count == 0)
            return result;
        AdoptPublishedFrontier();
        IReadOnlyList<JsonObject> delivered;
        try
        {
            delivered = await manager.Images.HydrateAsync(
                rows,
                "anthropic",
                token: CancellationToken.None
            );
        }
        catch (Exception)
        {
            // Prepared a moment ago; should it fail now, the committed text still arrives.
            delivered = rows;
        }
        foreach (var block in RuntimeMcpService.InputContent(delivered))
            content.Add(RedactInput(block));
        return result;
    }

    // Room left in the bridge's result limit for the committed rows' sequence numbers, which
    // can differ slightly from the prepared candidates'.
    private const int ResultMargin = 64 * 1024;

    // Takes over the input frontier the host committed with mid-turn input.
    private void AdoptPublishedFrontier()
    {
        var published = owner.Entry.WithState(state =>
            SessionWait.Number(state.AuthorityEnvelope["externalRuntime"]?["submittedThroughSeq"])
        );
        if (published > (SessionWait.Number(Checkpoint["submittedThroughSeq"]) ?? 0))
            Checkpoint["submittedThroughSeq"] = (long)published!.Value;
    }

    // Records the input frontier before the input is written: from here its outcome is unknown.
    protected async Task MarkSubmittedAsync()
    {
        var handoff = Checkpoint.Remove(RuntimeTransfer.Pending);
        Checkpoint.Remove(RuntimeTransfer.Continue);
        Checkpoint["submittedThroughSeq"] = Snapshot.NextMessageSeq - 1;
        try
        {
            await SaveCheckpointAsync(handoff ? Snapshot.HistoryVersion : null);
            Snapshot = Snapshot with { History = SessionHistory.Empty };
        }
        catch (AuthorityCommittedException)
        {
            // The frontier was published. Never let interruption restore the old checkpoint.
            InputMayBeAccepted = true;
            throw;
        }
        InputMayBeAccepted = true;
    }

    protected Task SaveCheckpointAsync(long? expectedVersion = null) =>
        host.AppendHistoryMessageStrictAsync(
            null,
            externalRuntime: Checkpoint,
            acpControls: AcpControls,
            expectedVersion: expectedVersion
        );

    // Runs one observation inside the run lane, after tool calls admitted before it.
    protected async Task ObserveAsync(Func<Task> observe)
    {
        await Run.Lane.WaitAsync(Run.Cancellation.Token);
        try
        {
            Run.RequireObservation();
            await observe();
        }
        finally
        {
            Run.Lane.Release();
        }
    }

    protected void BeginDraft() => stream = owner.BeginDraft(externalRuntime: true);

    protected void PublishDraft()
    {
        if (owner.DraftSnapshot().Count == 0)
            BeginDraft();
        owner.PublishDraftProgress(new(Reasoning.ToString(), Text.ToString(), []));
    }

    // False when this ID was already observed in this run, so a repeated record is ignored.
    protected bool FirstObservation(string? id) => id is null || observed.Add(id);

    protected async Task AssistantAsync(JsonArray parts, bool incomplete = false)
    {
        var row = new JsonObject
        {
            ["role"] = "model",
            ["parts"] = parts,
            ["__meta"] = new JsonObject
            {
                ["runtime"] = RuntimeKind,
                ["runtimeStreamId"] = stream,
                ["runtimePartial"] = incomplete,
            },
        };
        LastAssistant = (await host.AppendHistoryMessageStrictAsync(row))[^1];
        owner.NoteExternalActivity();
        if (owner.Entry.AssistantCommitted is { } present)
            await present(LastAssistant);
        Text.Clear();
        Reasoning.Clear();
    }

    // A model-invisible row recording runtime activity that is not a Foxwarm tool effect.
    protected async Task ObservationAsync(string kind, JsonObject detail)
    {
        await host.AppendHistoryMessageStrictAsync(
            new JsonObject
            {
                ["role"] = "model",
                ["modelVisible"] = false,
                ["parts"] = new JsonArray(new JsonObject { ["text"] = DisplayName + " " + kind }),
                ["__meta"] = new JsonObject
                {
                    ["runtimeObservation"] = kind,
                    ["detail"] = detail.DeepClone(),
                },
            }
        );
    }

    // Publishes a successful result: assistant controls first, then the complete checkpoint.
    protected async Task CompleteAsync(JsonObject lastResult)
    {
        await host.FinalizeAssistantControlsAsync(LastAssistant);
        Checkpoint["lastResult"] = lastResult;
        Checkpoint["status"] = "complete";
        await SaveCheckpointAsync();
    }

    [System.Runtime.Versioning.SupportedOSPlatform("linux")]
    protected static void PrivateDirectory(string path)
    {
        var mode = UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute;
        Directory.CreateDirectory(path, mode);
        File.SetUnixFileMode(path, mode);
    }

    protected static async Task PrivateFileAsync(string path, string value)
    {
        if (!OperatingSystem.IsLinux())
            throw new PlatformNotSupportedException();
        await using var file = new FileStream(
            path,
            new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
            }
        );
        await file.WriteAsync(Encoding.UTF8.GetBytes(value));
    }

    private static async Task RenewAsync(
        ExternalRuntimeRun run,
        TimeSpan lifetime,
        CancellationToken token
    )
    {
        try
        {
            while (true)
            {
                await Task.Delay(lifetime / 3, token);
                if (!run.Renew())
                {
                    if (run.ChildAlive?.Invoke() != false)
                        run.Revoke();
                    return;
                }
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }
}
