using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;

namespace Foxwarm.Sessions;

internal sealed partial class AgentMemory
{
    internal static IReadOnlyList<string>? Selection(JsonObject envelope) =>
        NormalizeSelection(envelope["systemPromptFiles"]);

    internal static IReadOnlyList<string>? NormalizeSelection(JsonNode? value)
    {
        if (value is JsonArray array)
            return array
                .OfType<JsonValue>()
                .Select(item =>
                    item.TryGetValue<string>(out var text) ? SessionGoal.Trim(text) : ""
                )
                .Where(text => text.Length > 0)
                .ToArray();
        if (value is JsonValue scalar && scalar.TryGetValue<string>(out var textValue))
            return textValue
                .Split([',', '\n'])
                .Select(SessionGoal.Trim)
                .Where(text => text.Length > 0 && !text.StartsWith('#'))
                .ToArray();
        return null;
    }

    internal static void NormalizePersistedSelection(JsonObject envelope)
    {
        if (!envelope.ContainsKey("systemPromptFiles"))
            return;
        var selection = Selection(envelope);
        if (selection is null)
            envelope.Remove("systemPromptFiles");
        else
            envelope["systemPromptFiles"] = new JsonArray(
                selection.Select(text => (JsonNode?)JsonValue.Create(text)).ToArray()
            );
    }

    private async Task AppendSelectedAsync(
        StringBuilder blocks,
        string agentName,
        string sessionId,
        string modelId,
        string runtime,
        bool webSearch,
        IReadOnlyList<string> selection,
        CancellationToken token
    )
    {
        foreach (var reference in selection)
        {
            token.ThrowIfCancellationRequested();
            if (!agents.PhysicalFolders)
            {
                await AppendStoredSelectionAsync(blocks, agentName, sessionId, modelId, runtime, webSearch, reference, token);
                continue;
            }
            var path = ResolveSelectedPath(agentName, reference);
            if (!RegularSelectedFile(path))
                throw new InvalidDataException(
                    $"systemPromptFiles entry '{reference}' must resolve to an existing ordinary file."
                );
            var (visible, body) = FilterFrontMatter(
                await File.ReadAllTextAsync(path, token),
                sessionId
            );
            if (visible)
                AppendBlock(
                    blocks,
                    agentName,
                    "self",
                    SelectedModelPath(agentName, path),
                    FilterSource(body, modelId, runtime, webSearch)
                );
        }
    }

    // A selected file in the Agent's folder, shown relative to its memory directory or folder.
    // A file outside the folder gets no path.
    private string? SelectedModelPath(string agentName, string path)
    {
        var directory = Path.GetFullPath(agents.AgentDirectory(agentName));
        var relative = Path
            .GetRelativePath(directory, Path.GetFullPath(path))
            .Replace('\\', '/');
        if (
            relative is "." or ".."
            || relative.StartsWith("../", StringComparison.Ordinal)
            || Path.IsPathRooted(relative)
        )
            return null;
        return PromptPath(relative);
    }

    private async Task AppendStoredSelectionAsync(
        StringBuilder blocks,
        string agentName,
        string sessionId,
        string modelId,
        string runtime,
        bool webSearch,
        string reference,
        CancellationToken token
    )
    {
        var path = SelectedStorePath(reference);
        if (files.Stat(agentName, path) is not { IsDirectory: false })
            throw new InvalidDataException(
                $"systemPromptFiles entry '{reference}' must resolve to an existing ordinary file."
            );
        var (visible, body) = FilterFrontMatter(await files.ReadTextAsync(agentName, path, token), sessionId);
        if (visible)
            AppendBlock(
                blocks,
                agentName,
                "self",
                PromptPath(path),
                FilterSource(body, modelId, runtime, webSearch)
            );
    }

    /// <summary>
    /// The store path of a selected file without Agent folders: folder-relative or
    /// <c>$fw_agentdir/</c> references; anything outside the folder is refused.
    /// </summary>
    internal static string SelectedStorePath(string reference)
    {
        string relative;
        try
        {
            relative = Foxwarm.Tools.AgentFolderPaths.Relative(reference);
        }
        catch (InvalidDataException)
        {
            throw new InvalidDataException(
                $"`{reference}` is outside this Agent's folder, so it can't be a prompt file here."
            );
        }
        if (relative.Length == 0 || AgentFilePaths.Problem(relative) is not null)
            throw new InvalidDataException(
                $"systemPromptFiles entry '{reference}' must resolve to an existing ordinary file."
            );
        return relative;
    }

    internal string ResolveSelectedPath(string agentName, string reference)
    {
        var expanded =
            reference == "~" ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
            : reference.StartsWith("~/", StringComparison.Ordinal)
            || reference.StartsWith("~\\", StringComparison.Ordinal)
                ? Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                    reference[2..]
                )
            : reference;
        return Path.GetFullPath(expanded, agents.AgentDirectory(agentName));
    }

    private static bool RegularSelectedFile(string path)
    {
        if (!File.Exists(path))
            return false;
        if (!OperatingSystem.IsLinux())
        {
            var target = new FileInfo(path).ResolveLinkTarget(true)?.FullName ?? path;
            return (File.GetAttributes(target) & (FileAttributes.Directory | FileAttributes.Device))
                == 0;
        }
        return SelectedStatx(-100, path, 0, 1, out var info) == 0 && (info.Mode & 0xf000) == 0x8000;
    }

    [StructLayout(LayoutKind.Explicit, Size = 256)]
    private struct SelectedFileType
    {
        [FieldOffset(28)]
        internal ushort Mode;
    }

    [DllImport("libc", EntryPoint = "statx", SetLastError = true)]
    private static extern int SelectedStatx(
        int directory,
        string path,
        int flags,
        uint mask,
        out SelectedFileType info
    );
}
