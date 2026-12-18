using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Foxwarm.Channels;
using Foxwarm.Sessions;

namespace Foxwarm;

internal sealed partial class MessageRouter
{
    private ChannelAuthorization Authorization(ExternalChannelContext source) =>
        runtime.Manager.ChannelAuthorization?.Inspect(source)
        ?? throw new InvalidOperationException("External channel ingress is not initialized.");

    internal async Task HandleExternalMessageAsync(
        ExternalChannelContext source,
        ExternalChannelMessage message
    )
    {
        var receivedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        if (!runtime.Manager.Accepting)
        {
            if (source.Polled) throw new OperationCanceledException();
            return;
        }
        // Reject a malformed mount before any effect, and register its credentials for masking
        // before the input can reach the queue or a log.
        if (message.SessionMcp is { } mount)
            runtime.Manager.OutboundMcp.SessionServers.Admit(mount);
        var text = message.Text;
        if (await TryExternalCommandAsync(source, text, whoamiOnly: true))
            return;
        SessionOwner? owner = null;
        var authorizedAtIngress = Authorization(source).Authorized;
        if (!authorizedAtIngress)
        {
            try
            {
                owner = await runtime.Manager.ProvisionChannelGuestAsync(source);
            }
            catch (Exception error) when (!source.Polled || error is InvalidDataException { InnerException: GuestPolicyDenied })
            {
                Console.Error.WriteLine("Channel guest provisioning failed: " + error.Message);
            }
            if (owner is null && !Authorization(source).Authorized)
            {
                await source.Reply(Authorization(source).Describe(source, unauthorized: true));
                return;
            }
        }
        if (await TryExternalCommandAsync(source, text))
            return;
        try
        {
            owner ??= await runtime.Manager.ResolveChannelAsync(source.Target);
        }
        catch (Exception error)
        {
            await source.Reply(error.Message);
            if (source.Polled) throw;
            return;
        }
        // Selection (including guest provisioning) is finished. Pin that identity before media
        // materialization; after that first effect, neither selection nor delivery is replayed.
        using var ownerUse = runtime.Manager.TryUseOwner(owner) ?? await runtime.Manager.UseRequiredAsync(owner.Id);
        owner = ownerUse.Owner;
        IReadOnlyList<JsonObject> parts = message.BindReceivedFiles is { } bind ? await bind(owner) : message.Parts;
        if (authorizedAtIngress && message.MaterializeParts is { } materialize)
            try
            {
                parts = await materialize(owner);
            }
            catch (Exception error)
            {
                Console.Error.WriteLine("Channel media materialization failed: " + error.Message);
            }
        if (message.IngressMetadataParts is { } metadata)
            parts = metadata.Concat(parts).ToArray();
        await runtime.Manager.RecordLastChannelAsync(owner, source);
        var sendOnly = runtime.Manager.IsChannelSendOnly(source.Target);
        var item = new QueueItem(
            QueueItemType.User,
            SessionBoundary.ExternalChannelInput(parts, source, sendOnly, runtime.Manager.Clock.Zone),
            Source: new QueueSource(
                source.Type,
                source.Conversation,
                source.Instance,
                source.Type,
                source.Conversation,
                source.Username,
                source.Sender
            ),
            OpenFields: new JsonObject { ["userInput"] = true, ["receivedAt"] = receivedAt }
        )
        {
            SessionMcp = message.SessionMcp is { } pending ? new SessionMcpPending(pending) : null,
        };
        // Ordinary channel input uses the existing best-effort queue lane; external identity is not Session authority.
        try
        {
            await runtime.SubmitChannelAsync(
                owner,
                item, source.Polled, source.Receipt,
                source.BeforeQueueAdmission is { } beforeAdmission
                    ? () => beforeAdmission(owner.Id)
                    : null
            );
            runtime.Manager.Overview.InputAdmitted(owner.Id, "channel", source.Instance);
            // Input bringing its own mount supersedes a restore the next turn is waiting for.
            if (item.SessionMcp is not null)
                runtime.Manager.OutboundMcp.SessionServers.Recheck(owner);
        }
        catch (AgentFrozenException error)
        {
            await source.Reply(error.Message);
        }
    }

    private async Task<bool> TryExternalCommandAsync(
        ExternalChannelContext source,
        string text,
        bool whoamiOnly = false
    )
    {
        if (
            !string.IsNullOrWhiteSpace(source.SelfName)
            && text.StartsWith("@" + source.SelfName, StringComparison.Ordinal)
        )
        {
            var rest = text[(source.SelfName.Length + 1)..];
            if (Regex.IsMatch(rest, @"^\s+"))
                text = Regex.Replace(rest, @"^\s+", "");
        }
        if (
            !TryReadCommand(text, out var command, out var rawArgs, allowMention: true)
            || whoamiOnly && !IsWhoami(command, rawArgs)
        )
            return false;
        var auth = Authorization(source);
        if (!IsWhoami(command, rawArgs) && auth.Override && !auth.Direct && !auth.Wildcard)
            return false;
        return await HandleExternalCommandAsync(source, command, rawArgs);
    }

    private static Task ReplyRouteAsync(ExternalChannelContext source, MessageRouteResult result)
    {
        var value = JsonData.SerializeToNode(result.Value)!.AsObject();
        return source.Reply(
            SessionWait.Text(value["commandResponse"])
                ?? SessionWait.Text(value["error"])
                ?? "Command completed."
        );
    }

    private string FormatChannelStatus(string? filter)
    {
        var rows = (runtime.Manager.ManagedChannels?.Statuses() ?? new JsonArray())
            .OfType<JsonObject>()
            .ToArray();
        if (filter is not null)
            rows = rows.Any(row => SessionWait.Text(row["channelId"]) == filter)
                ? rows.Where(row => SessionWait.Text(row["channelId"]) == filter).ToArray()
                : rows.Where(row => SessionWait.Text(row["type"]) == filter).ToArray();
        static string Flag(JsonNode? value) => SessionCatalog.Flag(value) ? "yes" : "no";
        return rows.Length == 0
            ? "No known channel runtime status found."
            : "*Channel runtime status*\n"
                + string.Join(
                    "\n",
                    rows.Select(row =>
                        $"- `{row["channelId"]}` (type=`{row["type"]}`): running=`{Flag(row["running"])}`, managed=`{Flag(row["managed"])}`, configured=`{Flag(row["configured"])}`, enabled=`{Flag(row["enabled"])}`"
                        + (
                            row["details"] is JsonArray details && details.Count > 0
                                ? "; " + string.Join("; ", details.Select(SessionWait.Text))
                                : ""
                        )
                        + (
                            SessionWait.Text(row["lastError"]) is { } error
                                ? "; lastError=" + error
                                : ""
                        )
                    )
                );
    }
}
