using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Transfer;

internal sealed partial class AgentExport
{
    private async Task TransferDocuments(bool verify)
    {
        async Task Document(string file, JsonObject selected)
        {
            if (!verify)
                await WriteJson(file, selected);
            else if (
                !JsonNode.DeepEquals(
                    selected,
                    JsonNode.Parse(await File.ReadAllTextAsync(Target(file), token))
                )
            )
                throw new IOException("Export verification failed for " + file);
        }
        var legacyPath = Source("vscode-web/foxwarm.code-workspace");
        var legacy = File.Exists(legacyPath)
            ? JsonNode.Parse(await File.ReadAllTextAsync(legacyPath, token))!.AsObject()
            : null;
        var groups =
            legacy == null ? [] : Foxwarm.Code.CodeWorkbench.LegacyWorkspaceFolders(legacy);
        var workspaceCount = 0;
        foreach (var node in nodes)
        {
            var file = "vscode-web/node-" + Uri.EscapeDataString(node) + ".code-workspace";
            var path = Source(file);
            if (groups.TryGetValue(node, out var group))
            {
                var existing = File.Exists(path)
                    ? JsonNode.Parse(await File.ReadAllTextAsync(path, token))!.AsObject()
                    : null;
                if (!verify)
                    Directory.CreateDirectory(Target("vscode-web"));
                await Document(
                    file,
                    Foxwarm.Code.CodeWorkbench.NodeWorkspace(existing, legacy!, group)
                );
            }
            else if (File.Exists(path))
            {
                if (!verify)
                    Copy(path, Target(file));
                else if (!copies.ContainsKey(Target(file)))
                    throw new IOException("Workspace selection changed during export.");
            }
            else
                continue;
            workspaceCount++;
        }
        if (!verify)
            counts["codeWorkspaces"] = workspaceCount;
        else if ((int?)counts["codeWorkspaces"] != workspaceCount)
            throw new IOException("Workspace selection changed during export.");
        if (File.Exists(Source("timers.json")))
        {
            var input = JsonNode.Parse(await File.ReadAllTextAsync(Source("timers.json"), token))![
                "timers"
            ]!.AsArray();
            var selected = new JsonArray(
                input
                    .Where(timer => identities.Contains((string?)timer?["sessionId"] ?? ""))
                    .Select(timer => timer!.DeepClone())
                    .ToArray()
            );
            await Document("timers.json", new() { ["timers"] = selected });
            if (!verify)
            {
                counts["timers"] = selected.Count;
                Omit(
                    "timers.json",
                    "Timers owned by other Sessions.",
                    input.Count - selected.Count
                );
            }
        }
        if (File.Exists(Source("channels.json")))
        {
            var input = JsonNode.Parse(
                await File.ReadAllTextAsync(Source("channels.json"), token)
            )!["channels"]!.AsObject();
            var selected = new JsonObject();
            foreach (var (key, value) in input)
            {
                var session = value is JsonObject binding
                    ? SessionWait.Text(binding["sessionId"])
                    : SessionWait.Text(value);
                if (session == null || !identities.Contains(session))
                    continue;
                selected[key] = value!.DeepClone();
                channels.Add(key.Split(':')[0]);
            }
            await Document("channels.json", new() { ["channels"] = selected });
            if (!verify)
            {
                counts["channelBindings"] = selected.Count;
                Omit("channels.json", "Bindings to other Sessions.", input.Count - selected.Count);
            }
        }
        const string ledger = "session-id-reservations.jsonl";
        if (File.Exists(Source(ledger)))
        {
            var selected = new List<string>();
            foreach (
                var line in File.ReadLines(Source(ledger))
                    .Where(line => !string.IsNullOrWhiteSpace(line))
            )
            {
                var row = JsonNode.Parse(line)!;
                if (identities.Contains((string)row["canonicalSessionId"]!))
                    selected.Add(line);
            }
            if (!verify)
            {
                await File.WriteAllLinesAsync(Target(ledger), selected, token);
                counts["identityLedger"] = selected.Count;
            }
            else if (!File.ReadLines(Target(ledger)).SequenceEqual(selected))
                throw new IOException("Identity ledger verification failed.");
        }
        if (Directory.Exists(Source("toolscript-runs")))
        {
            var count = 0;
            var excluded = 0;
            foreach (var path in Directory.EnumerateFiles(Source("toolscript-runs")))
            {
                token.ThrowIfCancellationRequested();
                if (Path.GetExtension(path) != ".json")
                {
                    excluded++;
                    continue;
                }
                _ = Source("toolscript-runs/" + Path.GetFileName(path));
                var row = await new Foxwarm.ToolScript.ToolScriptDataBudget().ReadRecordAsync(
                    path,
                    token
                );
                if (!identities.Contains((string?)row["ownerSessionId"] ?? ""))
                {
                    excluded++;
                    continue;
                }
                var filename = Path.GetFileName(path);
                if (filename != (string?)row["runId"] + ".json")
                    throw new InvalidDataException("ToolScript run identity mismatch.");
                var target = Target("toolscript-runs/" + filename);
                if (!verify)
                    Copy(path, target);
                else if (!copies.ContainsKey(target))
                    throw new IOException("ToolScript selection changed during export.");
                count++;
            }
            if (!verify)
            {
                counts["toolScriptRuns"] = count;
                Omit("toolscript-runs", "Other Sessions' runs and temporary files.", excluded);
            }
            else if ((int?)counts["toolScriptRuns"] != count)
                throw new IOException("ToolScript selection changed during export.");
        }
    }

    private void ClassifyStores()
    {
        var selection = new Dictionary<string, string>(StringComparer.Ordinal)
        {
            ["agents.json"] = "Other Agents' metadata and the source transfer freeze.",
            ["sessions"] = "Nonmember Session documents and obsolete sidecars.",
            ["session-id-reservations.jsonl"] =
                "Identities outside the selected Sessions and aliases.",
            ["secrets.json"] = "Instance secrets and secrets owned by other Agents.",
            ["artifacts"] = "Unreferenced artifact revisions and resources.",
            ["image-blobs"] = "Unreferenced image blobs.",
            ["vscode-web"] =
                "Workspaces for Nodes outside the selection and installation editor state.",
            ["catalog.sqlite"] =
                "Selected catalog and aliases copied; index and count tables generated by the file store.",
            ["archive-store.sqlite"] =
                "Selected Archive and identity rows copied; Vector and search indexes rebuilt by the destination.",
            ["tasks.sqlite"] = "Tasks outside the selection and their notes.",
            ["proposals.sqlite"] = "Other Agents' review runs, proposals, watermarks and facts.",
            ["llm-request-journal.sqlite"] = journal
                ? "Other Sessions' journal records."
                : "Requests, attempts and objects omitted unless --journal is selected.",
            ["channels.json"] = "Only selected Session bindings copied.",
            ["timers.json"] = "Only selected Session timers copied.",
            ["toolscript-runs"] = "Only selected Session runs copied.",
            ["nodes.json"] = "Node registry and credentials belong to the source installation.",
            ["tool-authorization.yaml"] =
                "Global authorization rules belong to the source installation.",
            ["config.yaml"] =
                "Source HTTP, access, channel and runtime configuration replaced by minimal standalone configuration.",
            ["models.yaml"] =
                "Model configuration and credentials must be configured on the target.",
            ["mcp.json"] = "MCP configuration and credentials belong to the source installation.",
            ["text-redaction.sqlite"] = "Redaction state belongs to the source key.",
            ["archive-search.sqlite"] = "Derived Archive search index; rebuild on the destination.",
            ["db"] = "Derived Vector data; the destination can rebuild from Archive.",
            ["token"] = "Source HTTP credential; the destination establishes its own access.",
            ["node_token"] = "Node credential belonging to the source installation.",
            ["node_event_capability_secret"] =
                "Node event signing key belonging to the source installation.",
            ["secret-exposures.json"] = "Source-wide secret exposure audit state.",
            ["webui.json"] = "Installation-wide WebUI preferences.",
            ["desktop-port"] = "Ephemeral address of the source desktop host.",
            ["logs"] = "Installation-wide logs.",
            ["acp-runtime"] = "Live ACP runner state and credentials; reconnect on the target.",
            ["claude-runtime"] =
                "Live external runner state and credentials; reconnect on the target.",
            ["runtime-runs"] = "Handles for processes running on the source installation.",
            ["running-exec.json"] = "Handles for commands running on the source installation.",
            ["session-runtime.sqlite"] =
                "Legacy worker execution and ownership records; workers are not transferred.",
            ["provider-image-cache"] = "Derived provider-specific image cache.",
            ["image-thumbnail-cache"] = "Derived WebUI image thumbnails.",
            ["sessions.json"] = "Superseded pre-SQLite Session index.",
            ["sessions.json.pre-catalog-sqlite-v1.bak"] = "Backup of the source's legacy catalog.",
            ["migration-backup"] = "Source installation migration backups.",
            ["migrationVersion.json"] =
                "File-mode migration markers generated for the destination.",
            ["installation.json"] = "Destination uses the reader level its metadata requires.",
            [InstallationLock.FileName] = "Destination gets a new installation lock.",
        };
        foreach (var path in Directory.EnumerateFileSystemEntries(sourceState))
        {
            var name = Path.GetFileName(path);
            Omit(
                "state/" + name,
                selection.GetValueOrDefault(name)
                    ?? (
                        name.EndsWith("-wal") || name.EndsWith("-shm")
                            ? "SQLite sidecar; committed records read through SQLite."
                            : "Installation-local or unrecognized state; not part of the Agent selection."
                    )
            );
        }
        foreach (var path in Directory.EnumerateFileSystemEntries(root))
        {
            var name = Path.GetFileName(path);
            if (name != "state")
                Omit(
                    name,
                    name switch
                    {
                        "keys" => "Destination uses a fresh secret key and installation identity.",
                        "agents" => "Only the selected Agent folder is copied.",
                        _ => "Installation-local files outside the Agent selection.",
                    }
                );
        }
    }
}
