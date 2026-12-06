using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Models;
using Foxwarm.Sessions;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed class WebUiUploadedFilesTests
{
    private sealed class Fixture : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal string Data => Path.Combine(Temp.Path, "data");
        internal string Work => Path.Combine(Temp.Path, "work");
        internal SessionManager Manager = null!;
        internal SessionOwner Owner = null!;
        internal WebUiUploadedFiles Files = null!;
        internal string Staging = "";

        internal static async Task<Fixture> Create(JsonObject? isolation = null)
        {
            var f = new Fixture();
            Console.WriteLine("Owned generic fixture=" + f.Temp.Path);
            try
            {
                if (isolation is not null)
                {
                    Directory.CreateDirectory(Path.Combine(f.Data, "state"));
                    await File.WriteAllTextAsync(
                        Path.Combine(f.Data, "state", "agents.json"),
                        new JsonObject
                        {
                            ["version"] = 2,
                            ["agents"] = new JsonArray(),
                            ["metadata"] = new JsonObject { ["main"] = isolation },
                        }.ToJsonString()
                    );
                }
                var options = new ResponsesClientOptions(
                    new Uri("http://127.0.0.1:1"),
                    "wire",
                    "a",
                    "",
                    "",
                    713
                );
                f.Manager = new(f.Data, f.Work, options, HostModels.ForTest(options));
                await f.Manager.LoadAsync();
                f.Owner = await f.Manager.CreateNamedAsync("main", "source", null, null);
                f.Files = new(f.Manager);
                f.Staging = Path.Combine(f.Files.Root, Guid.NewGuid().ToString("N"));
                return f;
            }
            catch
            {
                if (f.Manager is not null)
                    await f.Manager.DisposeAsync();
                f.Temp.Dispose();
                throw;
            }
        }

        internal async Task<JsonObject> Stage(string name, byte[] bytes, string mime = "")
        {
            Directory.CreateDirectory(Staging);
            var path = Path.Combine(Staging, Guid.NewGuid().ToString("N"));
            await File.WriteAllBytesAsync(path, bytes);
            return new()
            {
                ["path"] = path,
                ["filename"] = name,
                ["mimeType"] = mime,
            };
        }

        internal Task<PreparedUploadedParts> Prepare(params JsonObject[] files) =>
            Files.PrepareAsync(
                new JsonObject
                {
                    ["text"] = "caption",
                    ["uploadedFiles"] = new JsonArray(
                        files.Select(file => (JsonNode)file.DeepClone()).ToArray()
                    ),
                },
                Owner,
                CancellationToken.None
            );

        public async ValueTask DisposeAsync()
        {
            await Manager.DisposeAsync();
            if (Directory.Exists(Staging))
                Directory.Delete(Staging, recursive: true);
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Bad_staging_outside_symlink_directory_and_oversize_are_explicit_and_do_not_save_or_remove_unrelated_files()
    {
        await using var f = await Fixture.Create();
        Directory.CreateDirectory(f.Staging);
        var outside = Path.Combine(f.Temp.Path, "outside.txt");
        await File.WriteAllTextAsync(outside, "untouched");
        var link = Path.Combine(f.Staging, "escape");
        File.CreateSymbolicLink(link, outside);
        var large = Path.Combine(f.Staging, "large");
        await using (var stream = File.Create(large))
            stream.SetLength(WebUiUploadedFiles.Limit + 1);
        foreach (var path in new[] { outside, link, f.Files.Root, large })
        {
            var error = await Assert.ThrowsAsync<UploadPreparationException>(() =>
                f.Prepare(new JsonObject { ["path"] = path, ["filename"] = "unsafe.bin" })
            );
            Assert.True(error.InvalidInput);
            Assert.Empty(error.SavedFiles);
        }
        Assert.Equal("untouched", await File.ReadAllTextAsync(outside));
        Assert.True(File.Exists(link));
        Assert.False(Directory.Exists(Path.Combine(f.Work, ".temp", "channel-files")));
    }

    [Theory]
    [InlineData("before-copy", 0)]
    [InlineData("after-copy", 1)]
    public async Task Credential_revocation_during_preparation_keeps_only_already_copied_files_and_never_admits_input(
        string stage,
        int savedCount
    )
    {
        await using var f = await Fixture.Create();
        var configuration = new AccessConfiguration(
            JsonNode
                .Parse(
                    """
                    {"access":{"identities":{"alice":{"token":"synthetic-upload-alice","surfaces":{"webui":{"sessions":["source"]}}}}}}
                    """
                )!
                .AsObject()
        );
        using var access = new WebUiAccess(new SessionRuntime(f.Manager), configuration);
        access.Start();
        var context = new Microsoft.AspNetCore.Http.DefaultHttpContext();
        context.Request.Headers.Authorization = "Bearer synthetic-upload-alice";
        var scoped = access.Authenticate(context)!;
        var staged = await f.Stage("revoked.txt", Encoding.UTF8.GetBytes("Actual copied bytes."));
        scoped.RegisterUpload(f.Owner.Id, staged["path"]!.ToString());
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        f.Files.BeforeStage = (_, current) =>
        {
            if (current != stage)
                return Task.CompletedTask;
            reached.TrySetResult();
            return release.Task;
        };
        using var admission = f.Manager.BeginFileIngress(f.Owner);
        var preparing = f.Files.PrepareAsync(
            new JsonObject
            {
                ["text"] = "Must never be admitted.",
                ["uploadedFiles"] = new JsonArray(staged),
            },
            f.Owner,
            CancellationToken.None,
            scoped
        );
        try
        {
            await reached.Task.WaitAsync(TimeSpan.FromSeconds(5));
            await configuration.ApplyAsync(AccessConfiguration.Normalize(null, false));
        }
        finally
        {
            release.TrySetResult();
        }
        var error = await Assert.ThrowsAsync<UploadPreparationException>(() => preparing);
        Assert.IsType<WebUiAccessException>(error.InnerException);
        Assert.Equal(savedCount, error.SavedFiles.Count);
        foreach (var file in error.SavedFiles)
            Assert.Equal(
                "Actual copied bytes.",
                await File.ReadAllTextAsync(file["path"]!.ToString())
            );
        Assert.False(File.Exists(staged["path"]!.ToString()));
        Assert.Empty(f.Owner.Entry.Snapshot().Queue);
        Assert.Empty(f.Owner.History());
    }
}
