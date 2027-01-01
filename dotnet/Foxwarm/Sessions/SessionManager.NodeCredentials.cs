using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;
using Foxwarm.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class SessionManager
{
    internal static ResolvedTool CredentialWrite(string destination, string path) =>
        new("write", "node", "write", new JsonObject { ["filePath"] = path, ["overwrite"] = false }, ExecutionNode: destination);

    internal async Task<JsonObject> CreateNodeAuthTokenAsync(
        SessionOwner owner,
        JsonObject args,
        CancellationToken token
    )
    {
        ToolRegistry.Keys(args, ["nodeId", "filePath", "parentNode", "destinationNode"]);
        var id = (ToolRegistry.Text(args, "nodeId") ?? "").Trim();
        if (id.Length == 0)
            throw new InvalidDataException("node_create_auth_token nodeId is required.");
        var destination = args.ContainsKey("destinationNode")
            ? RequiredNodeArgument(args, "destinationNode", 193, exact: true) : null;
        var path = ToolRegistry.Text(args, "filePath") ?? "";
        if (destination is null)
            path = WorkspaceTools.PrivateNodeTokenPath(path, "node_create_auth_token");
        else if (destination == "master" || destination.Contains('/') || !NodePathText.IsAbsolute(path) || path.Contains('\0'))
            throw new InvalidDataException("destinationNode requires a connected resident Node and absolute path.");
        var parent = ToolRegistry.Text(args, "parentNode");
        if (parent is not null && (parent.Length == 0 || parent != parent.Trim()))
            throw new InvalidDataException("parentNode must be an exact Node ID.");
        async Task<NodeAuthorizationForest?> AuthorizeCreation()
        {
            RequireNodeCreationParent(owner, parent);
            NodeAuthorizationForest? creation = null;
            await AuthorizeToolAsync(
                owner,
                new("node_create_auth_token", "builtin", "node_create_auth_token", args),
                AgentWorkspace(owner.Agent),
                token,
                observe: a => creation = a.Request.NodeForest
            );
            return creation;
        }

        async Task CheckAdmission(string target, string? deliveredToken = null)
        {
            var creation = await AuthorizeCreation();
            NodeAuthorizationForest? write = null;
            await AuthorizeToolAsync(owner, CredentialWrite(target, path), null, token,
                observe: a => write = a.Request.NodeForest);
            // Path rules can require another round trip. Compare the actual authorized chains
            // only after acquiring the lane, without waiting for that round trip inside it.
            using var scope = await Nodes.Registry.BeginMutationAsync(token);
            if (deliveredToken is not null)
            {
                var current = Nodes.Registry.Forest();
                if (parent is not null && creation?.Chain(parent).SequenceEqual(current.Chain(parent)) != true
                    || write?.Chain(target).SequenceEqual(current.Chain(target)) != true)
                    throw new InvalidDataException("Node ancestry changed during credential admission.");
            }
            Nodes.Registry.RequireNewNode(ApprovedNodeRegistry.ValidateId(id, true), parent, scope);
            token.ThrowIfCancellationRequested();
            if (deliveredToken is not null)
                Nodes.Registry.Create(id, parent, scope, deliveredToken);
        }

        if (destination is not null)
        {
            await CheckAdmission(destination);
            Nodes.RequirePrivateCreate(destination);
            // This value cannot authenticate until the acknowledged write passes a fresh admission.
            // Never hold the registry lane across the remote transfer or echo a peer's error text.
            var credential = ApprovedNodeRegistry.Token();
            try
            {
                await Nodes.WriteCredentialAsync(destination, path, Encoding.UTF8.GetBytes(credential + "\n"), owner, token);
            }
            catch (Exception error)
            {
                // Recognize the resident clients' file errors without echoing peer-controlled text.
                const string prefix = "Node file transfer failed: ";
                bool Is(string reason) => error.Message.StartsWith(prefix + reason, StringComparison.Ordinal);
                var reason = Is("ENOENT:") || Is("ENOTDIR:")
                    ? "The parent directory is missing or invalid. Create a private directory first."
                    : Is("File already exists:") || Is("EEXIST:")
                        ? "The file already exists. Choose a new file name."
                        : "The write failed or was not acknowledged. Check for an inactive file before retrying.";
                throw new IOException($"Private write on {destination} at {path}: {reason} No credential was activated.");
            }
            try
            {
                await CheckAdmission(destination, credential);
            }
            catch (AuthorityCommittedException)
            {
                throw new IOException($"Node `{id}` activation unconfirmed. Inspect the registry and {destination}:{path}; revoke the reservation if present before retrying.");
            }
            catch (Exception error)
            {
                throw new IOException($"Credential at {destination}:{path} was not activated. Remove that file before retrying. {error.Message}", error);
            }
            return new() { ["nodeId"] = id, ["filePath"] = path, ["destinationNode"] = destination };
        }
        using var mutation = await Nodes.Registry.BeginMutationAsync(token);
        await AuthorizeCreation();
        Nodes.Registry.RequireNewNode(ApprovedNodeRegistry.ValidateId(id, true), parent, mutation);
        token.ThrowIfCancellationRequested();
        var options = new FileStreamOptions
        {
            Mode = FileMode.CreateNew,
            Access = FileAccess.Write,
            Share = FileShare.None,
            Options = FileOptions.Asynchronous,
        };
        if (!OperatingSystem.IsWindows())
            options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        // Exclusivity precedes reservation, including dangling symlinks. Never create parents.
        var file = new FileStream(path, options);
        JsonObject created;
        try
        {
            created = Nodes.Registry.Create(id, parent, mutation);
        }
        catch (Exception error)
        {
            await CloseTokenFileAsync(file);
            if (!CleanTokenFile(path))
                throw new IOException(
                    $"Node `{id}` registry reservation failed, and its newly created credential file may remain at {path}. Inspect both before retrying."
                );
            if (error is AuthorityCommittedException)
                throw new IOException(
                    $"Node `{id}` credential creation failed after a committed registry update. Its reservation is unconfirmed, and its credential file was cleaned. Inspect the registry before retrying.",
                    error
                );
            throw new IOException(
                $"Node `{id}` registry reservation failed after its newly created credential file was cleaned: {error.Message}",
                error
            );
        }
        try
        {
            var bytes = Encoding.UTF8.GetBytes(created["authToken"]!.GetValue<string>() + "\n");
            await file.WriteAsync(bytes, token);
            await file.DisposeAsync();
            return new() { ["nodeId"] = created["nodeId"]!.DeepClone(), ["filePath"] = path };
        }
        catch (Exception error)
        {
            await CloseTokenFileAsync(file);
            if (!CleanTokenFile(path))
                throw new IOException(
                    $"Node `{id}` remains reserved, and its credential file may remain at {path} after the write failed. Inspect the registry and file before retrying."
                );
            throw new IOException(
                $"Node `{id}` remains reserved, but its credential file could not be written and was cleaned: {error.Message}",
                error
            );
        }
    }

    private static async Task CloseTokenFileAsync(FileStream file)
    {
        try
        {
            await file.DisposeAsync();
        }
        catch (IOException) { }
    }

    private static bool CleanTokenFile(string path)
    {
        try
        {
            File.Delete(path);
            return true;
        }
        catch (IOException)
        {
            return false;
        }
        catch (UnauthorizedAccessException)
        {
            return false;
        }
    }
}
