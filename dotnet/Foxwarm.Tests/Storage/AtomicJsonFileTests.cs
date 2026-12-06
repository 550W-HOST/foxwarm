using System.Text.Json;
using System.Text.Json.Nodes;

namespace Foxwarm.Tests;

public sealed class AtomicJsonFileTests
{
    private static AtomicJsonFile Backed(
        string root,
        int rotate,
        bool legacy,
        Action<AtomicJsonWriteStage>? stage = null,
        Action<Exception>? onError = null,
        bool privateFile = false
    ) =>
        new(
            root,
            "state/store.json",
            stage,
            privateFile,
            new AtomicJsonBackups(rotate, legacy, onError)
        );

    private static void Write(AtomicJsonFile file, int version) =>
        file.WritePayload(new JsonObject { ["v"] = version });

    [Fact]
    public void Private_files_keep_owner_only_backups()
    {
        if (OperatingSystem.IsWindows())
            return;
        using var temp = new TempDirectory();
        var file = Backed(temp.Path, 1, legacy: true, privateFile: true);
        Write(file, 1);
        Write(file, 2);
        foreach (
            var path in new[] { file.FilePath, file.FilePath + ".1.bak", file.FilePath + ".bak" }
        )
            Assert.Equal(
                UnixFileMode.UserRead | UnixFileMode.UserWrite,
                File.GetUnixFileMode(path)
            );
    }

    [Fact]
    public void Loading_tries_the_file_then_numbered_then_legacy_backups()
    {
        using var temp = new TempDirectory();
        var file = Backed(temp.Path, 3, legacy: true);
        Assert.Equal(
            [
                file.FilePath,
                file.FilePath + ".1.bak",
                file.FilePath + ".2.bak",
                file.FilePath + ".3.bak",
                file.FilePath + ".bak",
            ],
            file.CandidatePaths
        );
        Assert.Null(file.LoadFirstAvailable(Read, out var none));
        Assert.Null(none);

        Directory.CreateDirectory(Path.GetDirectoryName(file.FilePath)!);
        File.WriteAllText(file.FilePath, "not JSON");
        File.WriteAllText(file.FilePath + ".1.bak", "{");
        File.WriteAllText(file.FilePath + ".3.bak", """{"v":3}""");
        File.WriteAllText(file.FilePath + ".bak", """{"v":9}""");
        var loaded = file.LoadFirstAvailable(Read, out var source);
        Assert.Equal(3, loaded!["v"]!.GetValue<int>());
        Assert.Equal(file.FilePath + ".3.bak", source);
    }

    private static JsonObject Read(string path) =>
        JsonNode.Parse(File.ReadAllText(path)) as JsonObject
        ?? throw new InvalidDataException("not an object");
}
