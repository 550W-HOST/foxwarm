using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tools;

/// <summary>Native Main file semantics; caller authorization owns physical path restrictions.</summary>
public sealed partial class WorkspaceTools : ITurnToolExecutor
{
    internal string ToolDirectory => root;
    internal bool Programmatic { get; set; }
    internal Foxwarm.ToolScript.ToolScriptDataBudget? ScriptBudget { get; set; }
    private const int MaxBytes = 1024 * 1024;
    private readonly string root;
    private readonly ITargetFileOperations? targetFiles;
    private readonly PendingWriteRefs pending = new();
    private readonly string sessionId = "standalone";
    private readonly string agent = "main";
    private readonly object? lifetime;
    private static readonly UTF8Encoding StrictUtf8 = new(false, true);

    // The caller-approved model-facing definitions are intentionally kept verbatim.
    public static JsonArray Definitions()
    {
        var definitions = new JsonArray(
            new JsonObject
            {
                ["type"] = "function",
                ["name"] = "read",
                ["description"] =
                    "Read a file, view an image, or list a directory. Large text files are shown as bounded excerpts with their file size; use a line range to inspect a specific section. Directory listings are non-recursive and show up to 50 entries by default.",
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["additionalProperties"] = false,
                    ["properties"] = new JsonObject
                    {
                        ["filePath"] = new JsonObject
                        {
                            ["type"] = "string",
                            ["description"] =
                                "File or directory path on the current Node. A relative path uses the Session working directory, or the Node's default directory when none is set (the Agent directory on master and CLI Nodes). On master and CLI Nodes, ~/ and a leading $fw_agentdir or $fw_tmp are accepted; other leading $ names are rejected.",
                        },
                        ["startLine"] = new JsonObject
                        {
                            ["type"] = "number",
                            ["description"] =
                                "First line to read, counting from 1. For directories, the first entry to list. Omit or use 0 to start at the beginning.",
                        },
                        ["endLine"] = new JsonObject
                        {
                            ["type"] = "number",
                            ["description"] =
                                "Last line or directory entry to include, counting from 1. Omit or use 0 for the default range.",
                        },
                    },
                    ["required"] = new JsonArray("filePath"),
                },
                ["strict"] = false,
            },
            new JsonObject
            {
                ["type"] = "function",
                ["name"] = "write",
                ["description"] =
                    "Write text to a file. Existing files are protected unless overwrite is true; missing parent directories are created only when createDirs is true. Supply content for a new write, or contentRef to retry previously cached content.",
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["additionalProperties"] = false,
                    ["properties"] = new JsonObject
                    {
                        ["filePath"] = new JsonObject
                        {
                            ["type"] = "string",
                            ["description"] =
                                "Destination path on the current Node. A relative path uses the Session working directory, or the Node's default directory when none is set (the Agent directory on master and CLI Nodes). On master and CLI Nodes, ~/ and a leading $fw_agentdir or $fw_tmp are accepted; other leading $ names are rejected.",
                        },
                        ["content"] = new JsonObject
                        {
                            ["type"] = "string",
                            ["description"] =
                                "Complete file contents. Use either content or contentRef, not both.",
                        },
                        ["overwrite"] = new JsonObject
                        {
                            ["type"] = "boolean",
                            ["description"] =
                                "Allow replacement of an existing file. Defaults to false.",
                        },
                        ["contentRef"] = new JsonObject
                        {
                            ["type"] = "string",
                            ["description"] =
                                "Reference returned by a write that failed because the file existed or its parent directory was missing. Reuse it with overwrite=true to write the same cached text to this or another permitted path in the same Session and Agent. Set createDirs=true if needed. To change the text, supply content instead. References are short-lived.",
                        },
                        ["createDirs"] = new JsonObject
                        {
                            ["type"] = "boolean",
                            ["description"] =
                                "Create missing parent directories. Defaults to false.",
                        },
                    },
                    ["required"] = new JsonArray("filePath"),
                },
                ["strict"] = false,
            }
        );
        definitions.Add(EditDefinition());
        return definitions;
    }

    internal MainNativePaths Paths { get; private set; } = null!;

    // Set for the Agent-folder file tools: paths are inside this Agent's folder only.
    internal AgentFolderScope? AgentFolder { get; init; }
    internal Action<JsonArray>? ResolvedPaths { get; set; }

    // On a Provider Node the paths are that Node's; the caller's capture names the Node.
    private void ReportPaths(params (string Raw, string Path)[] paths) =>
        ResolvedPaths?.Invoke(
            new JsonArray(
                paths
                    .Select(pair =>
                        (JsonNode?)
                            new JsonObject
                            {
                                ["raw"] = pair.Raw,
                                ["resolved"] = AgentFolder is { } folder
                                    ? folder.Store
                                        ? AgentFolderPaths.Variable + (pair.Path.Length == 0 ? "" : "/" + pair.Path)
                                        : folder.Physical(pair.Path)
                                    : pair.Path,
                                ["nodeId"] = AgentFolder is { Store: true } ? AgentStorePaths.Endpoint : "master",
                            }
                    )
                    .ToArray()
            )
        );

    public WorkspaceTools(string root)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(root);
        this.root = Path.GetFullPath(root);
        Paths = MainNativePaths.Default(this.root);
        if (
            Directory.Exists(this.root)
            && (File.GetAttributes(this.root) & FileAttributes.ReparsePoint) != 0
        )
            throw new InvalidOperationException("Workspace root cannot be a symbolic link.");
    }

    internal WorkspaceTools(
        string root,
        PendingWriteRefs pending,
        string sessionId,
        string agent,
        object? lifetime = null,
        string? cwd = null
    )
        : this(root)
    {
        this.pending = pending;
        this.sessionId = sessionId;
        this.agent = agent;
        this.lifetime = lifetime;
        Paths = MainNativePaths.Default(this.root, cwd);
    }

    internal WorkspaceTools(
        ITargetFileOperations operations,
        PendingWriteRefs pending,
        string sessionId,
        string agent,
        object? lifetime = null
    )
    {
        root = "";
        targetFiles = operations;
        this.pending = pending;
        this.sessionId = sessionId;
        this.agent = agent;
        this.lifetime = lifetime;
    }

    async Task<JsonNode?> ITurnToolExecutor.ExecuteAsync(
        JsonObject call,
        CancellationToken token
    ) => await ExecuteAsync(call, token);

    public async Task<JsonObject> ExecuteAsync(
        JsonObject functionCall,
        CancellationToken cancellationToken
    )
    {
        cancellationToken.ThrowIfCancellationRequested();
        var name = functionCall["name"]?.GetValue<string>();
        var args = functionCall["args"] as JsonObject;
        if (name == "edit")
            return await ExecuteEditPatchAsync(args, cancellationToken);
        if (name is not ("read" or "write"))
            return Error("Unsupported workspace tool.");
        if (
            args is null
            || args["filePath"] is not JsonValue pathValue
            || !pathValue.TryGetValue<string>(out var pathText)
        )
            return Error("Invalid workspace tool arguments.");
        try
        {
            var allowed =
                name == "read"
                    ? new[] { "filePath", "startLine", "endLine" }
                    : ["filePath", "content", "contentRef", "overwrite", "createDirs"];
            if (args.Any(item => !allowed.Contains(item.Key)))
                return Error("Unsupported file tool argument.");
            if (name == "read")
            {
                double? Bound(string key)
                {
                    if (args[key] is null)
                        return null;
                    return SessionWait.Number(args[key])
                        ?? throw new InvalidDataException(key + " must be a number.");
                }
                var first = Bound("startLine");
                var last = Bound("endLine");
                var path = ResolveReadWrite(pathText, read: true);
                if (targetFiles is not null)
                    return await ReadTargetAsync(path, pathText, first, last, cancellationToken);
                if (!Directory.Exists(path) && !RegularFile(path))
                {
                    if (Programmatic)
                        throw new FileNotFoundException(
                            "Regular file or directory not found.",
                            path
                        );
                    return Error("Regular file or directory not found.");
                }
                var directory = Directory.Exists(path);
                var mime = directory
                    ? null
                    : Foxwarm.Images.RasterImageMime.Detect(
                        await ReadNativeHeaderAsync(path, cancellationToken)
                    );
                JsonObject? data = null;
                var audio =
                    directory || mime is not null
                        ? null
                        : await Foxwarm.Audio.AudioRead.TryFileAsync(
                            path,
                            pathText,
                            cancellationToken
                        );
                if (ScriptBudget is not null)
                    ScriptBudget.Charge(
                        mime is not null || audio?["inlineData"] is not null
                            ? checked(12L * new FileInfo(path).Length)
                            : 32L * MaxBytes
                    );
                var result =
                    audio is not null ? audio
                    : mime is not null
                        ? new JsonObject
                        {
                            ["output"] = "[Image loaded: " + pathText + "]",
                            ["mimeType"] = mime,
                            ["inlineData"] = new JsonObject
                            {
                                ["mimeType"] = mime,
                                ["data"] = Convert.ToBase64String(
                                    await File.ReadAllBytesAsync(path, cancellationToken)
                                ),
                            },
                        }
                    : new JsonObject
                    {
                        ["output"] = await FileToolCore.Read(
                            path,
                            pathText,
                            first,
                            last,
                            cancellationToken,
                            Programmatic ? value => data = value : null
                        ),
                    };
                if (data is not null)
                    foreach (var (key, value) in data)
                        result[key] = value?.DeepClone();
                ReportPaths((pathText, path));
                return result;
            }
            foreach (var key in new[] { "overwrite", "createDirs" })
                if (
                    args.ContainsKey(key)
                    && (args[key] is not JsonValue flag || !flag.TryGetValue<bool>(out _))
                )
                    throw new InvalidDataException(key + " must be boolean.");
            var destination = ResolveReadWrite(pathText, read: false);
            var reference = SessionGoal.Trim(SessionWait.Text(args["contentRef"]) ?? "");
            var overwrite = args["overwrite"]?.GetValue<bool>() == true;
            var createDirs = args["createDirs"]?.GetValue<bool>() == true;
            string content;
            if (reference.Length > 0)
            {
                if (args.ContainsKey("content"))
                    throw new InvalidDataException(
                        "write accepts either content or contentRef, not both."
                    );
                if (!overwrite)
                    throw new InvalidDataException(
                        "write with contentRef requires overwrite=true."
                    );
                content = pending.Peek(reference, sessionId, agent, lifetime);
            }
            else
                content =
                    SessionWait.Text(args["content"])
                    ?? throw new InvalidDataException(
                        "write requires content, or contentRef with overwrite=true from a previous write attempt."
                    );
            string Hint(bool parents)
            {
                var id =
                    reference.Length > 0
                        ? reference
                        : pending.Register(sessionId, agent, content, lifetime);
                if (id is null)
                    return " The attempted content was too large to cache for contentRef retry; call write again with content and "
                        + (parents ? "createDirs=true." : "overwrite=true.");
                return $" The attempted content is cached. Retry write({{ filePath: {JsonData.Serialize(pathText)}, contentRef: {JsonData.Serialize(id)}, overwrite: true{(parents ? ", createDirs: true" : "")} }}). Use contentRef without content, or supply new content to replace it. The same cached text may be written to another permitted path in this session and agent. The contentRef expires in 15 minutes.";
            }
            if (targetFiles is not null)
            {
                var failed = await WriteTargetAsync(
                    destination,
                    pathText,
                    content,
                    overwrite,
                    createDirs,
                    Hint,
                    cancellationToken
                );
                if (failed is not null)
                    return failed;
            }
            else
            {
                var parent = Path.GetDirectoryName(destination)!;
                if (!Directory.Exists(parent))
                {
                    var current = parent;
                    while (!Directory.Exists(current))
                    {
                        if (File.Exists(current))
                            return Error($"Parent path is not a directory: {current}.");
                        current =
                            Path.GetDirectoryName(current)
                            ?? throw new IOException("Missing filesystem root.");
                    }
                    if (!createDirs)
                        return Error(
                            $"Parent directory does not exist: {parent}. write does not create parent directories by default. Retry with createDirs=true."
                                + Hint(true)
                        );
                    Directory.CreateDirectory(parent);
                }
                if (Directory.Exists(destination) || File.Exists(destination) && !overwrite)
                    return Error(
                        $"File already exists: {pathText}. Use overwrite=true to overwrite, or use edit to modify it."
                            + Hint(false)
                    );
                if (File.Exists(destination) && !RegularFile(destination))
                    return Error("Write target must be a regular file.");
                var written = await FileToolCore.WriteBytes(
                    destination,
                    Encoding.UTF8.GetBytes(content),
                    overwrite,
                    cancellationToken
                );
                if (!written)
                    return Error($"File already exists: {pathText}." + Hint(false));
            }
            if (reference.Length > 0)
                pending.Consume(reference);
            ReportPaths((pathText, destination));
            return new JsonObject { ["output"] = "written" };
        }
        catch (OperationCanceledException)
        {
            throw;
        }
        catch (InvalidDataException error)
        {
            if (Programmatic)
                throw;
            return Error(error.Message);
        }
        catch (ArgumentException)
        {
            if (Programmatic)
                throw;
            return Error("Invalid path.");
        }
        catch (IOException error)
        {
            if (Programmatic)
                throw;
            return Error(error.Message);
        }
        catch (UnauthorizedAccessException)
        {
            if (Programmatic)
                throw;
            return Error("Workspace access denied.");
        }
    }

    private string ResolveReadWrite(string path, bool read)
    {
        if (AgentFolder is { } folder)
            return folder.Resolve(path);
        if (targetFiles is null)
            return Paths.FilePath(path);
        TargetFileContent.RequirePath(path);
        return path;
    }

    private static async Task<byte[]> ReadNativeHeaderAsync(string path, CancellationToken token)
    {
        var count = (int)
            Math.Min(Foxwarm.Images.RasterImageMime.HeaderBytes, new FileInfo(path).Length);
        await using var stream = new FileStream(
            path,
            FileMode.Open,
            FileAccess.Read,
            FileShare.ReadWrite,
            4096,
            FileOptions.Asynchronous
        );
        var header = new byte[count];
        var read = await stream.ReadAtLeastAsync(
            header,
            count,
            throwOnEndOfStream: false,
            cancellationToken: token
        );
        return header[..read];
    }

    internal static bool RegularFile(string path)
    {
        if (!File.Exists(path))
            return false;
        if (!OperatingSystem.IsLinux())
            return (
                    File.GetAttributes(path)
                    & (
                        FileAttributes.Directory
                        | FileAttributes.Device
                        | FileAttributes.ReparsePoint
                    )
                ) == 0;
        return NativeFileKind.TryReadLinux(-100, path, 0, out var kind, out _) && kind == "file";
    }

    private static JsonObject Error(string message) => ToolFailure.Result(message);
}
