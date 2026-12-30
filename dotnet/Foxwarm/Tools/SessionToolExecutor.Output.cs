using System.Text;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

internal sealed partial class SessionToolExecutor
{
    internal async Task<ToolOutputGuard.SavedOutput> SaveToolOutputAsync(
        string text,
        string node,
        string workspace,
        CancellationToken token
    )
    {
        var saved = await SaveAsync(text, node, workspace, token);
        if (invocation.Value is { } call)
            call.SavedOutput = saved;
        return saved;
    }

    private async Task<ToolOutputGuard.SavedOutput> SaveAsync(string text, string node, string workspace, CancellationToken token)
    {
        try
        {
            var name = "result-" + Guid.NewGuid().ToString("N") + ".txt";
            var path = ".temp/tool-output/" + name;
            var files = sessions.AgentFileWorkspace(hosted);
            var mainResult = node == "master";
            if (node != "master" && sessions.NodeProviders.Online(node))
            {
                var capabilities = sessions.NodeProviders.Definitions(node);
                if (
                    !new[] { "read", "write" }.All(name =>
                        capabilities.Any(tool => SessionWait.Text(tool?["name"]) == name)
                    )
                )
                    // Capability limits do not remove an otherwise authorized Main spool.
                    node = "master";
            }
            // Without a master Node the spool is the Agent's folder in the Agent store; without
            // a store either, the result is shortened in place.
            if (node is "master" or AgentStorePaths.Endpoint && !sessions.Capabilities.MasterNode)
            {
                if (sessions.AgentStore is null)
                    throw new InvalidOperationException(
                        "The complete output was not saved because this Session has no Node with file tools."
                    );
                var folderPath = AgentFolderPaths.Variable + "/" + path;
                await sessions.AuthorizeAgentFolderFileAsync(hosted, folderPath, "read", token);
                await sessions.AuthorizeAgentFolderFileAsync(hosted, folderPath, "write", token);
                hosted.Entry.RequireIdentityAuthority();
                await sessions.AgentStore.WriteAsync(hosted.Agent, path, Encoding.UTF8.GetBytes(text), 0, token);
                return new(folderPath, AgentStorePaths.Endpoint, NodeSelected: sessions.CurrentNode(hosted) != "master");
            }
            if (node == "master")
            {
                try
                {
                    await sessions.AuthorizeNodeFileAsync(
                        hosted,
                        node,
                        Path.Combine(workspace, ".temp", "tool-output", name),
                        "read",
                        files,
                        token
                    );
                }
                catch (ToolAuthorizationDeniedException) when (mainResult)
                {
                    // Main-produced results must remain retrievable by a Node-bound caller.
                    // Unavailable policy is not a deny and must never select a different destination.
                    node = sessions.CurrentNode(hosted);
                    if (node == "master")
                        throw;
                }
                if (node == "master")
                    return await ToolOutputGuard.SaveLocalAsync(text, workspace, name);
            }
            // A resident Node writes the relative path in the Agent directory, not the Session's.
            using var spill = ToolApprovalScope.EnterFiles(hosted, node, null);
            await sessions.AuthorizeNodeFileAsync(hosted, node, path, "read", files, token);
            await sessions.AuthorizeNodeFileAsync(hosted, node, path, "write", files, token);
            if (sessions.NodeProviders.IsProviderNode(node))
            {
                // Match ordinary provider file tools: paths remain target-owned and use the captured cwd.
                var placement = Placement;
                var cwd = placement.Node == node ? placement.Cwd : null;
                var operations = await sessions.NodeProviders.FileOperationsAsync(
                    node,
                    true,
                    cwd,
                    token
                );
                hosted.Entry.RequireIdentityAuthority();
                await TargetFileContent.WriteAsync(
                    operations,
                    path,
                    Encoding.UTF8.GetBytes(text),
                    false,
                    token
                );
                return new(path, node, true, cwd);
            }
            var saved = await sessions.WriteNodeFileAsync(
                hosted,
                node,
                path,
                Encoding.UTF8.GetBytes(text),
                false,
                files,
                token
            );
            return new(saved, node);
        }
        catch (ToolAuthorizationUnavailableException)
        {
            Interlocked.Exchange(ref policyUnavailable, 1);
            throw;
        }
    }
}
