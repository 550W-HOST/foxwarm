using System.Globalization;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;

namespace Foxwarm.Tools;

// Target (Provider) file requests are each one adapter round trip, so a tool call asks each
// question once: one stat answers existence, kind and size, and a file's first read also
// supplies its image header and, up to the full-read limit, its whole content.
public sealed partial class WorkspaceTools
{
    private async Task<TargetFileStat?> TargetStatAsync(string path, CancellationToken token)
    {
        try
        {
            return await targetFiles!.StatAsync(path, token);
        }
        catch (NodeProviderException error) when (error.Code == "ENOENT")
        {
            return null;
        }
    }

    // A target path answers whether anything exists there from one stat.
    private async Task<bool> PathExistsAsync(string path, CancellationToken token) =>
        targetFiles is null
            ? File.Exists(path) || Directory.Exists(path)
            : await TargetStatAsync(path, token) is not null;

    private async Task MakeDirectoryAsync(string path, CancellationToken token)
    {
        if (targetFiles is null)
            Directory.CreateDirectory(path);
        else
            await targetFiles.MakeDirectoryAsync(path, token);
    }

    private Task<string> ParentAsync(string path, CancellationToken token) =>
        targetFiles is null
            ? Task.FromResult(Path.GetDirectoryName(path)!)
            : targetFiles.ParentAsync(path, token);

    private async Task RemoveFileAsync(string path, CancellationToken token)
    {
        if (targetFiles is null)
            File.Delete(path);
        else
            await targetFiles.RemoveAsync(path, token);
    }

    private async Task<JsonObject> ReadTargetAsync(
        string path,
        string display,
        double? first,
        double? last,
        CancellationToken token
    )
    {
        var files = targetFiles!;
        var stat = await TargetStatAsync(path, token);
        if (stat is null || AgentFolder is not null && stat.Kind is not ("file" or "directory"))
        {
            if (Programmatic)
                throw new FileNotFoundException("Regular file or directory not found.", path);
            return Error("Regular file or directory not found.");
        }
        JsonObject result;
        if (stat.Kind == "directory")
        {
            ScriptBudget?.Charge(32L * MaxBytes);
            var entries = (await files.ReadDirectoryAsync(path, token))
                .OrderBy(
                    entry => entry.Name,
                    StringComparer.Create(CultureInfo.GetCultureInfo("en-US"), false)
                )
                .ToArray();
            result = new JsonObject
            {
                ["output"] = FileToolCore.FormatDirectory(display, first, last, entries),
            };
            ReportPaths((display, path));
            return result;
        }
        var reader = new TargetReadPrefix(files, path, stat.Size);
        var mime = Foxwarm.Images.RasterImageMime.Detect(
            await reader.ReadAsync(
                0,
                (int)Math.Min(Foxwarm.Images.RasterImageMime.HeaderBytes, stat.Size),
                token
            )
        );
        var audio = mime is not null
            ? null
            : await Foxwarm.Audio.AudioRead.TryAsync(
                display,
                stat.Size,
                (offset, count) => reader.ReadAsync(offset, count, token),
                () =>
                    TargetFileContent.ReadKnownAsync(
                        stat,
                        (offset, count) => reader.ReadAsync(offset, count, token),
                        int.MaxValue
                    )
            );
        ScriptBudget?.Charge(
            mime is not null || audio?["inlineData"] is not null
                ? checked(12L * stat.Size)
                : 32L * MaxBytes
        );
        JsonObject? data = null;
        result =
            audio is not null ? audio
            : mime is not null
                ? new JsonObject
                {
                    ["output"] = "[Image loaded: " + display + "]",
                    ["mimeType"] = mime,
                    ["inlineData"] = new JsonObject
                    {
                        ["mimeType"] = mime,
                        ["data"] = Convert.ToBase64String(
                            await TargetFileContent.ReadKnownAsync(
                                stat,
                                (offset, count) => reader.ReadAsync(offset, count, token),
                                int.MaxValue
                            )
                        ),
                    },
                }
            : new JsonObject
            {
                ["output"] = await FileToolCore.ReadContent(
                    path,
                    display,
                    stat.Size,
                    first,
                    last,
                    (offset, count) => reader.ReadAsync(offset, count, token),
                    Programmatic ? value => data = value : null,
                    // Each Provider part is an adapter process; take as much as a copy does.
                    files is Foxwarm.Nodes.ProviderFileOperations
                        ? TargetFileContent.ChunkBytes
                        : 65536
                ),
            };
        if (data is not null)
            foreach (var (key, value) in data)
                result[key] = value?.DeepClone();
        ReportPaths((display, path));
        return result;
    }

    /// <summary>
    /// Serves one read call's byte ranges from the file's first read where it can. That read
    /// covers the whole file up to the full-read limit (otherwise its first 64 KiB) plus one byte
    /// that shows whether it reached the end of the file. Other ranges go to the target.
    /// </summary>
    private sealed class TargetReadPrefix(ITargetFileOperations files, string path, long size)
    {
        private const int FullReadBytes = 1024 * 1024;
        private const int PrefixBytes = 64 * 1024;
        private readonly int requested = (int)
            Math.Min(
                (size <= FullReadBytes ? size : PrefixBytes) + 1,
                TargetFileContent.ChunkBytes
            );
        private byte[]? prefix;

        internal async Task<byte[]> ReadAsync(long offset, int count, CancellationToken token)
        {
            prefix ??= await files.ReadAsync(path, 0, requested, token);
            var end = offset + count;
            // A short first read reached the end of the file: every range is answered by it.
            if (end <= prefix.Length || prefix.Length < requested)
                return offset >= prefix.Length
                    ? []
                    : prefix[(int)offset..(int)Math.Min(end, prefix.Length)];
            return await files.ReadAsync(path, offset, count, token);
        }
    }

    private async Task<JsonObject?> WriteTargetAsync(
        string path,
        string display,
        string content,
        bool overwrite,
        bool createDirs,
        Func<bool, string> hint,
        CancellationToken token
    )
    {
        var files = targetFiles!;
        // The parent is needed only to create it or to explain a missing one.
        if (createDirs)
            await files.MakeDirectoryAsync(await files.ParentAsync(path, token), token);
        try
        {
            await files.WriteAsync(
                path,
                System.Text.Encoding.UTF8.GetBytes(content),
                overwrite ? "w" : "wx",
                token
            );
        }
        // An existing directory refuses the write either way, as a physical writer does.
        catch (NodeProviderException error)
            when (error.Code == "EEXIST" && (!overwrite || AgentFolder is not null && error.Message.StartsWith("File already exists", StringComparison.Ordinal)))
        {
            return Error(
                $"File already exists: {display}. Use overwrite=true to overwrite, or use edit to modify it."
                    + hint(false)
            );
        }
        catch (NodeProviderException error)
            when (!createDirs && error.Code is "ENOENT" or "ENOTDIR")
        {
            var parent = await files.ParentAsync(path, token);
            var stat = await TargetStatAsync(parent, token);
            // An Agent store's paths are shown as the Agent folder's.
            var shown = AgentFolder is not null
                ? AgentFolderPaths.Variable + (parent.Length == 0 ? "" : "/" + parent)
                : parent;
            if (stat is null)
                return Error(
                    $"Parent directory does not exist: {shown}. write does not create parent directories by default. Retry with createDirs=true."
                        + hint(true)
                );
            if (stat.Kind != "directory")
                return Error($"Parent path is not a directory: {shown}.");
            throw;
        }
        return null;
    }
}
