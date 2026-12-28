using System.Diagnostics;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class WebUiStartupTests
{
    private sealed class Host : IAsyncDisposable
    {
        internal readonly TempDirectory Temp = new();
        internal readonly int Port = FreePort();
        internal string Data => Path.Combine(Temp.Path, "data");
        internal string Work => Path.Combine(Data, "agents", "main");
        internal string TokenPath => Path.Combine(Data, "state", "token");
        internal string ConfigPath => Path.Combine(Data, "state", "config.yaml");
        internal string Installation => Path.Combine(Temp.Path, "installation");
        internal string Dist => Path.Combine(Installation, "webui-dist");
        internal readonly string Token = "opaque-fixture-%-credential";
        internal Process Process = null!;
        private Task<string>? stdout,
            stderr;
        private TaskCompletionSource<string> listening = null!;
        private bool ownedListener;
        internal HttpClient Client = null!;

        internal static int FreePort()
        {
            var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var port = ((IPEndPoint)listener.LocalEndpoint).Port;
            listener.Stop();
            return port;
        }

        internal Host()
        {
            Directory.CreateDirectory(Path.GetDirectoryName(TokenPath)!);
            Directory.CreateDirectory(Work);
            Directory.CreateDirectory(Installation);
            var output = Path.GetDirectoryName(typeof(HttpServer).Assembly.Location)!;
            foreach (var file in Directory.EnumerateFiles(output))
                File.Copy(file, Path.Combine(Installation, Path.GetFileName(file)));
            foreach (
                var name in new[] { "templates", "runtimes", "ToolScript", "packages", "skills" }
            )
            {
                var source = Path.Combine(output, name);
                if (!Directory.Exists(source))
                    continue;
                if (!OperatingSystem.IsWindows())
                    Directory.CreateSymbolicLink(Path.Combine(Installation, name), source);
                else if (name == "runtimes")
                    CopyDirectory(
                        Path.Combine(
                            source,
                            System.Runtime.InteropServices.RuntimeInformation.RuntimeIdentifier
                        ),
                        Path.Combine(
                            Installation,
                            name,
                            System.Runtime.InteropServices.RuntimeInformation.RuntimeIdentifier
                        )
                    );
                else
                    CopyDirectory(source, Path.Combine(Installation, name));
            }
            Directory.CreateDirectory(Path.Combine(Dist, "assets"));
            File.WriteAllText(
                Path.Combine(Dist, "index.html"),
                "<html><head></head><body>authenticated-app-fixture</body></html>"
            );
            File.WriteAllText(
                Path.Combine(Dist, "assets", "fixture.js"),
                "export const fixture = true;"
            );
            File.WriteAllText(ConfigPath, $"bot:\n  httpPort: {Port}\nllm:\n  maxOutput: 713\n");
            Client = new HttpClient(new HttpClientHandler { UseCookies = false })
            {
                BaseAddress = new Uri("http://127.0.0.1:" + Port),
                Timeout = TimeSpan.FromSeconds(20),
            };
        }

        private static void CopyDirectory(string source, string destination)
        {
            Directory.CreateDirectory(destination);
            foreach (var file in Directory.EnumerateFiles(source))
                File.Copy(file, Path.Combine(destination, Path.GetFileName(file)));
            foreach (var directory in Directory.EnumerateDirectories(source))
                CopyDirectory(directory, Path.Combine(destination, Path.GetFileName(directory)));
        }

        internal void Start()
        {
            var root = Environment.GetEnvironmentVariable("DOTNET_ROOT");
            var info = new ProcessStartInfo(root is null ? "dotnet" : Path.Combine(root, "dotnet"))
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            info.ArgumentList.Add(Path.Combine(Installation, "Foxwarm.dll"));
            info.Environment["FOXWARM_DATA_DIR"] = Data;
            Process?.Dispose();
            ownedListener = false;
            listening = new(TaskCreationOptions.RunContinuationsAsynchronously);
            Process = Process.Start(info)!;
            stdout = ReadOutput();
            stderr = Process.StandardError.ReadToEndAsync();
        }

        private async Task<string> ReadOutput()
        {
            var output = new StringBuilder();
            while (await Process.StandardOutput.ReadLineAsync() is { } line)
            {
                output.AppendLine(line);
                if (line.StartsWith("Main HTTP listening: ", StringComparison.Ordinal))
                    listening.TrySetResult(line[21..]);
            }
            return output.ToString();
        }

        internal async Task WaitForListening()
        {
            var exited = Process.WaitForExitAsync();
            await Task.WhenAny(listening.Task, exited).WaitAsync(TimeSpan.FromSeconds(20));
            if (Process.HasExited || !listening.Task.IsCompletedSuccessfully)
                throw new InvalidOperationException(await Output());
            Assert.Equal("http://0.0.0.0:" + Port, await listening.Task);
        }

        internal async Task Ready(string? token = null)
        {
            await WaitForListening();
            ownedListener = true;
            Client.DefaultRequestHeaders.Authorization = new("Bearer", token ?? Token);
            var response = await Client.GetAsync("/health");
            Assert.True(response.IsSuccessStatusCode);
            Assert.Equal(
                "ready",
                (await response.Content.ReadFromJsonAsync<JsonObject>())?[
                    "status"
                ]?.GetValue<string>()
            );
        }

        internal async Task<string> Output() => await stdout! + await stderr!;

        internal async Task Failed()
        {
            await Process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(20));
            Assert.NotEqual(0, Process.ExitCode);
        }

        internal async Task Stop()
        {
            Assert.True(ownedListener);
            Assert.False(Process.HasExited);
            Assert.Equal(
                HttpStatusCode.Accepted,
                (await Client.PostAsync("/admin/shutdown", null)).StatusCode
            );
            await Process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(20));
            Assert.Equal(0, Process.ExitCode);
        }

        public async ValueTask DisposeAsync()
        {
            Client.Dispose();
            if (Process is not null)
            {
                if (!Process.HasExited)
                {
                    Process.Kill(true);
                    await Process.WaitForExitAsync();
                }
                Process.Dispose();
            }
            Temp.Dispose();
        }
    }

    [Fact]
    public async Task Actual_normal_startup_creates_private_token_and_reuses_opaque_existing_token_across_restart()
    {
        await using var h = new Host();
        h.Start();
        await h.WaitForListening();
        var fresh = await File.ReadAllTextAsync(h.TokenPath);
        Assert.Matches("^[0-9a-f]{64}$", fresh);
        if (!OperatingSystem.IsWindows())
            Assert.Equal(
                UnixFileMode.UserRead | UnixFileMode.UserWrite,
                File.GetUnixFileMode(h.TokenPath)
            );
        await h.Ready(fresh);
        await h.Stop();
        await File.WriteAllTextAsync(h.TokenPath, "  " + h.Token + "\n");
        h.Start();
        await h.Ready();
        await h.Stop();
        Assert.Equal("  " + h.Token + "\n", await File.ReadAllTextAsync(h.TokenPath));
    }

    [Fact]
    public async Task Actual_restart_logs_startup_and_shutdown_phase_timings()
    {
        await using var h = new Host();
        h.Start();
        await h.WaitForListening();
        await h.Ready((await File.ReadAllTextAsync(h.TokenPath)).Trim());
        await h.Stop();
        var lines = (
            await File.ReadAllLinesAsync(Path.Combine(h.Data, "state", "logs", "foxwarm.log"))
        )
            .Select(line => line[(line.IndexOf("] ", StringComparison.Ordinal) + 2)..])
            .ToList();
        int Index(string prefix) =>
            lines.FindIndex(line => line.StartsWith(prefix, StringComparison.Ordinal));
        static void AssertPhases(string line)
        {
            var entries = System.Text.RegularExpressions.Regex.Matches(
                line,
                @"(?:: |, )([A-Za-z]+)=(\d+)"
            );
            Assert.Equal("total", entries[0].Groups[1].Value);
            // Several named phases, each a whole number of milliseconds.
            Assert.True(entries.Count > 4, line);
        }
        var listening = Index("INFO: Main HTTP listening: ");
        var startup = Index("INFO: Main startup phases (ms): ");
        Assert.True(listening >= 0 && startup > listening, string.Join("\n", lines));
        AssertPhases(lines[startup]);
        var began = Index("INFO: Main shutdown started");
        var shutdown = Index("INFO: Main shutdown phases (ms): ");
        var stopped = Index("INFO: Main stopped.");
        Assert.True(
            began > startup && shutdown > began && stopped > shutdown,
            string.Join("\n", lines)
        );
        AssertPhases(lines[shutdown]);
    }

    [Fact]
    public async Task Actual_invalid_secret_evidence_is_not_replaced()
    {
        await using var h = new Host();
        foreach (
            var bytes in new[]
            {
                Encoding.UTF8.GetBytes(" \n"),
                new byte[] { 0xff, 0xfe, 0xff },
                [],
            }
        )
        {
            await File.WriteAllBytesAsync(h.TokenPath, bytes);
            h.Start();
            await h.Failed();
            Assert.Equal(bytes, await File.ReadAllBytesAsync(h.TokenPath));
        }
        if (!OperatingSystem.IsWindows())
        {
            await File.WriteAllTextAsync(h.TokenPath, h.Token);
            File.SetUnixFileMode(h.TokenPath, UnixFileMode.None);
            h.Start();
            await h.Failed();
            File.SetUnixFileMode(h.TokenPath, UnixFileMode.UserRead | UnixFileMode.UserWrite);
            Assert.Equal(h.Token, await File.ReadAllTextAsync(h.TokenPath));
        }
        File.Delete(h.TokenPath);
        Directory.CreateDirectory(h.TokenPath);
        h.Start();
        await h.Failed();
        Assert.True(Directory.Exists(h.TokenPath));
    }

    [Fact]
    public async Task Actual_declared_origin_mount_cookie_compatibility_and_generic_server_login()
    {
        await using var h = new Host();
        await File.WriteAllTextAsync(h.TokenPath, h.Token);
        var origin = "http://127.0.0.1:" + h.Port;
        await File.AppendAllTextAsync(h.ConfigPath, "url: " + origin + "/public/main/\n");
        h.Start();
        await h.Ready();
        h.Client.DefaultRequestHeaders.Authorization = null;
        Assert.Contains("id=\"token\"", await h.Client.GetStringAsync("/public/main/"));
        Assert.Contains("id=\"token\"", await h.Client.GetStringAsync("/assets/fixture.js"));
        Assert.Equal(
            HttpStatusCode.Unauthorized,
            (await h.Client.GetAsync("/public/main/api/sessions")).StatusCode
        );
        foreach (var prefix in new[] { "", "/public/main" })
        {
            var login = await h.Client.PostAsJsonAsync(
                prefix + "/api/auth",
                new { token = h.Token }
            );
            Assert.True(login.IsSuccessStatusCode);
            Assert.False(login.Headers.Contains("Set-Cookie"));
        }
        var derived = Convert
            .ToHexString(
                HMACSHA256.HashData(
                    Encoding.UTF8.GetBytes(h.Token),
                    Encoding.UTF8.GetBytes("foxwarm-experiment-cookie-v1")
                )
            )
            .ToLowerInvariant();
        foreach (
            var value in new[]
            {
                Uri.EscapeDataString(h.Token),
                derived,
                "bad; foxwarm_token=" + derived,
                "bad; foxwarm_token=" + Uri.EscapeDataString(h.Token),
            }
        )
        {
            h.Client.DefaultRequestHeaders.Remove("Cookie");
            h.Client.DefaultRequestHeaders.Add("Cookie", "foxwarm_token=" + value);
            using var page = await h.Client.GetAsync("/public/main/");
            Assert.True(page.IsSuccessStatusCode);
            Assert.True(page.Headers.CacheControl?.NoStore);
            Assert.Contains("authenticated-app-fixture", await page.Content.ReadAsStringAsync());
            Assert.True((await h.Client.GetAsync("/public/main/api/sessions")).IsSuccessStatusCode);
        }
        h.Client.DefaultRequestHeaders.Remove("Cookie");
        h.Client.DefaultRequestHeaders.Add("Cookie", "foxwarm_token=bad");
        h.Client.DefaultRequestHeaders.Authorization = new("Bearer", h.Token);
        Assert.True((await h.Client.GetAsync("/api/sessions")).IsSuccessStatusCode);
        h.Client.DefaultRequestHeaders.Add("Origin", "https://foreign.invalid");
        using var request = await h.Client.GetAsync("/public/main/api/sessions");
        Assert.Equal(HttpStatusCode.OK, request.StatusCode);
        await h.Stop();
        h.Start();
        await h.Ready();
        h.Client.DefaultRequestHeaders.Authorization = null;
        h.Client.DefaultRequestHeaders.Remove("Cookie");
        h.Client.DefaultRequestHeaders.Add("Cookie", "foxwarm_token=" + derived);
        Assert.True((await h.Client.GetAsync("/public/main/api/sessions")).IsSuccessStatusCode);
        h.Client.DefaultRequestHeaders.Authorization = new("Bearer", h.Token);
        await h.Stop();
    }

    [Fact]
    public async Task Actual_authenticated_user_task_routes_support_create_assign_release_and_comment()
    {
        await using var h = new Host();
        await File.WriteAllTextAsync(h.TokenPath, h.Token);
        h.Start();
        await h.Ready();

        var description = new string('d', 20000);
        var create = await h.Client.PostAsJsonAsync(
            "/api/tasks",
            new { title = "HTTP user task", description }
        );
        Assert.Equal(HttpStatusCode.Created, create.StatusCode);
        var created = await create.Content.ReadFromJsonAsync<JsonObject>();
        var taskId = created!["task"]!["id"]!.GetValue<string>();
        Assert.Equal("user", created["task"]!["createdByKind"]!.GetValue<string>());
        Assert.Equal(20000, created["task"]!["description"]!.GetValue<string>().Length);

        var session = await h.Client.PostAsJsonAsync(
            "/api/sessions",
            new { agentId = "main", sessionId = "task-owner" }
        );
        Assert.True(session.IsSuccessStatusCode, await session.Content.ReadAsStringAsync());
        var sessionPayload = await session.Content.ReadFromJsonAsync<JsonObject>();
        var ownerId = sessionPayload!["sessionId"]!.GetValue<string>();
        var assign = await h.Client.PostAsJsonAsync(
            $"/api/tasks/{taskId}/assign",
            new { ownerSessionId = ownerId }
        );
        Assert.True(
            assign.IsSuccessStatusCode,
            $"{assign.StatusCode}: {await assign.Content.ReadAsStringAsync()}"
        );
        var assigned = await assign.Content.ReadFromJsonAsync<JsonObject>();
        Assert.Equal(ownerId, assigned!["task"]!["ownerSessionId"]!.GetValue<string>());

        // A Session's list holds the Tasks it created or owns; an unknown Session is not found.
        async Task<string[]> SessionTasks(string id) =>
            (
                await h.Client.GetFromJsonAsync<JsonObject>(
                    $"/api/tasks?sessionId={Uri.EscapeDataString(id)}"
                )
            )!["tasks"]!
                .AsArray()
                .Select(task => task!["id"]!.GetValue<string>())
                .ToArray();
        Assert.Equal([taskId], await SessionTasks(ownerId));
        // Paging: the rows after `offset`, with the same total.
        var paged = await h.Client.GetFromJsonAsync<JsonObject>(
            $"/api/tasks?sessionId={Uri.EscapeDataString(ownerId)}&offset=1"
        );
        Assert.Empty(paged!["tasks"]!.AsArray());
        Assert.Equal(1, paged["total"]!.GetValue<int>());
        Assert.Equal(
            HttpStatusCode.BadRequest,
            (
                await h.Client.GetAsync(
                    $"/api/tasks?sessionId={Uri.EscapeDataString(ownerId)}&offset=-1"
                )
            ).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.NotFound,
            (await h.Client.GetAsync("/api/tasks?sessionId=no-such-session")).StatusCode
        );
        Assert.Equal(
            HttpStatusCode.BadRequest,
            (await h.Client.GetAsync("/api/tasks?sessionId=")).StatusCode
        );
        // After a restart, before anything opens the Session again.
        await h.Stop();
        h.Start();
        await h.Ready();
        Assert.Equal([taskId], await SessionTasks(ownerId));

        // The Session panel's files: groups and coverage for one Session or its subtree.
        foreach (var query in new[] { "", "?tree=1", "?tree=1&group=changed&offset=5&limit=20&depth=1" })
        {
            var files = await h.Client.GetFromJsonAsync<JsonObject>(
                $"/api/sessions/{Uri.EscapeDataString(ownerId)}/files{query}"
            );
            Assert.Equal(ownerId, files!["sessionId"]!.GetValue<string>());
            foreach (var group in query.Contains("group=") ? ["changed"] : new[] { "changed", "memory", "sent" })
            {
                Assert.Empty(files[group]!["items"]!.AsArray());
                Assert.False(files[group]!["more"]!.GetValue<bool>());
                Assert.Null(files[group]!["total"]);
            }
            Assert.NotNull(files["coverage"]?["complete"]);
            Assert.Equal(h.Work, files["cwd"]!.GetValue<string>());
        }
        foreach (
            var (route, status) in new[]
            {
                ($"/api/sessions/{Uri.EscapeDataString(ownerId)}/files?tree=2", HttpStatusCode.BadRequest),
                ($"/api/sessions/{Uri.EscapeDataString(ownerId)}/files?limit=0", HttpStatusCode.BadRequest),
                ($"/api/sessions/{Uri.EscapeDataString(ownerId)}/files?group=all", HttpStatusCode.BadRequest),
                ($"/api/sessions/{Uri.EscapeDataString(ownerId)}/files?page=2", HttpStatusCode.BadRequest),
                ($"/api/sessions/{Uri.EscapeDataString(ownerId)}/files?offset=x", HttpStatusCode.BadRequest),
                ("/api/sessions/no-such-session/files", HttpStatusCode.NotFound),
            }
        )
            Assert.Equal(status, (await h.Client.GetAsync(route)).StatusCode);

        var observerSession = await h.Client.PostAsJsonAsync(
            "/api/sessions",
            new { agentId = "main", sessionId = "task-observer" }
        );
        Assert.True(observerSession.IsSuccessStatusCode);
        var observerId = (await observerSession.Content.ReadFromJsonAsync<JsonObject>())![
            "sessionId"
        ]!.GetValue<string>();
        Assert.Empty(await SessionTasks(observerId));
        var title = new string('t', 198) + "😀";
        var rename = await h.Client.PatchAsJsonAsync(
            $"/api/tasks/{taskId}",
            new
            {
                sessionId = observerId,
                title,
                notifySession = true,
            }
        );
        Assert.Equal(HttpStatusCode.OK, rename.StatusCode);
        var renamed = await rename.Content.ReadFromJsonAsync<JsonObject>();
        Assert.Equal(title, renamed!["task"]!["title"]!.GetValue<string>());
        Assert.Equal(observerId, renamed["sessionId"]!.GetValue<string>());
        Assert.Equal(0, renamed["sentNotifications"]!.GetValue<int>());
        var beforeRejected = await h.Client.GetFromJsonAsync<JsonObject>($"/api/tasks/{taskId}");
        var forbiddenStatus = await h.Client.PatchAsJsonAsync(
            $"/api/tasks/{taskId}",
            new
            {
                sessionId = observerId,
                title = "must not persist",
                status = "active",
            }
        );
        Assert.Equal(HttpStatusCode.Forbidden, forbiddenStatus.StatusCode);
        var invalidTitle = await h.Client.PatchAsJsonAsync(
            $"/api/tasks/{taskId}",
            new
            {
                sessionId = ownerId,
                title = title + "x",
                description = "must not persist",
            }
        );
        Assert.Equal(HttpStatusCode.BadRequest, invalidTitle.StatusCode);
        Assert.Equal(
            "TASK_INVALID_ARGS",
            (await invalidTitle.Content.ReadFromJsonAsync<JsonObject>())![
                "code"
            ]!.GetValue<string>()
        );
        Assert.True(
            JsonNode.DeepEquals(
                beforeRejected,
                await h.Client.GetFromJsonAsync<JsonObject>($"/api/tasks/{taskId}")
            )
        );

        var progress = new string('n', 1998) + "😀";
        var comment = await h.Client.PostAsJsonAsync(
            $"/api/tasks/{taskId}/comments",
            new { note = progress }
        );
        Assert.Equal(HttpStatusCode.OK, comment.StatusCode);
        var details = await (
            await h.Client.GetAsync($"/api/tasks/{taskId}")
        ).Content.ReadFromJsonAsync<JsonObject>();
        Assert.Contains(
            details!["notes"]!.AsArray(),
            note =>
                note?["authorKind"]?.GetValue<string>() == "user"
                && note["text"]?.GetValue<string>() == progress
        );

        var rejected = await h.Client.PostAsJsonAsync(
            $"/api/tasks/{taskId}/comments",
            new { note = progress + "x", notifySession = true }
        );
        Assert.Equal(HttpStatusCode.BadRequest, rejected.StatusCode);
        var error = await rejected.Content.ReadFromJsonAsync<JsonObject>();
        Assert.Equal("TASK_INVALID_ARGS", error!["code"]!.GetValue<string>());
        Assert.True(
            JsonNode.DeepEquals(
                details,
                await h.Client.GetFromJsonAsync<JsonObject>($"/api/tasks/{taskId}")
            )
        );

        var release = await h.Client.PostAsJsonAsync(
            $"/api/tasks/{taskId}/assign",
            new { ownerSessionId = (string?)null }
        );
        Assert.Equal(HttpStatusCode.OK, release.StatusCode);
        var released = await release.Content.ReadFromJsonAsync<JsonObject>();
        Assert.Null(released!["task"]!["ownerSessionId"]);

        await h.Stop();
    }
}
