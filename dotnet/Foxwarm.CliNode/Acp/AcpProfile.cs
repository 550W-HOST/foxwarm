using System.Net.WebSockets;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Tools;
using static Foxwarm.AcpWire;

namespace Foxwarm.CliNode;

internal sealed class AcpProfile(string name)
{
    private string FileName
    {
        get
        {
            var root = Environment.GetEnvironmentVariable(OperatingSystem.IsWindows() ? "LOCALAPPDATA" : "XDG_DATA_HOME");
            if (string.IsNullOrEmpty(root))
                root = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData, Environment.SpecialFolderOption.Create);
            if (!Path.IsPathFullyQualified(root) || name.Length is 0 or > 80
                || name.Any(c => !char.IsAsciiLetterOrDigit(c) && c is not ('-' or '_')))
                throw new InvalidDataException("Invalid ACP profile name or user data directory.");
            return Path.Combine(root, "Foxwarm", "acp", "profile-" + name + ".json");
        }
    }

    private static Uri Endpoint(string address, string route = Route)
    {
        if (!Uri.TryCreate(address, UriKind.Absolute, out var url)
            || url.Scheme != "https" && !(url.Scheme == "http" && url.IsLoopback)
            || url.UserInfo.Length != 0 || url.Query.Length != 0 || url.Fragment.Length != 0)
            throw new InvalidDataException("Use the installation's HTTPS base URL, including its deployment prefix. HTTP is allowed on loopback.");
        return new UriBuilder(url) { Scheme = url.Scheme == "https" ? "wss" : "ws", Path = url.AbsolutePath.TrimEnd('/') + route }.Uri;
    }

    private sealed class CredentialRejectedException() : UnauthorizedAccessException("Editor credential rejected.");

    private static async Task<ClientWebSocket> OpenAsync(Uri endpoint, string? credential, CancellationToken token)
    {
        var socket = new ClientWebSocket();
        try
        {
            socket.Options.AddSubProtocol(Protocol);
            socket.Options.CollectHttpResponseDetails = true;
            if (credential is not null)
                socket.Options.SetRequestHeader("Authorization", "Bearer " + credential);
            socket.Options.KeepAliveInterval = TimeSpan.FromSeconds(20);
            socket.Options.KeepAliveTimeout = TimeSpan.FromSeconds(10);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(20));
            using var http = new HttpMessageInvoker(new SocketsHttpHandler { AllowAutoRedirect = false, UseCookies = false });
            await socket.ConnectAsync(endpoint, http, timeout.Token);
            if (socket.SubProtocol != Protocol)
                throw new InvalidDataException("Unexpected ACP bridge protocol.");
            return socket;
        }
        catch (WebSocketException) when (socket.HttpStatusCode == System.Net.HttpStatusCode.Unauthorized)
        {
            socket.Dispose();
            throw new CredentialRejectedException();
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }

    private static async Task<JsonObject> ReadFileAsync(string path, CancellationToken token)
    {
        if (!OperatingSystem.IsWindows() && ((int)File.GetUnixFileMode(path) & 63) != 0)
            throw new InvalidDataException("ACP credentials must be private to this user.");
        return JsonNode.Parse(await File.ReadAllBytesAsync(path, token))!.AsObject();
    }

    // If the connection ended between sending the save receipt and receiving the
    // install result, resolve it with the issuing server before using either file.
    private static async Task ResolveCandidateAsync(string path, CancellationToken token)
    {
        var candidate = path + ".pending";
        if (!File.Exists(candidate))
            return;
        var pending = await ReadFileAsync(candidate, token);
        try
        {
            using var check = await OpenAsync(Endpoint(Required(pending, "url")), Required(pending, "credential"), token);
        }
        catch (CredentialRejectedException)
        {
            File.Delete(candidate);
            return;
        }
        catch (Exception error) when (error is WebSocketException or HttpRequestException or OperationCanceledException && !token.IsCancellationRequested)
        {
            throw new InvalidDataException("Could not verify the pending editor credential. Reconnect to the previous server and retry, or use a different --profile.", error);
        }
        AtomicFileReplace.Replace(candidate, path);
    }

    private async Task<JsonObject> ReadProfileAsync(CancellationToken token)
    {
        var path = FileName;
        if (File.Exists(path + ".pending"))
        {
            using var writer = LockProfile(path);
            await ResolveCandidateAsync(path, token);
        }
        return await ReadFileAsync(path, token);
    }

    internal async Task<ClientWebSocket> ConnectAsync(CancellationToken token)
    {
        var profile = await ReadProfileAsync(token);
        return await OpenAsync(Endpoint(Required(profile, "url")), Required(profile, "credential"), token);
    }

    internal void Disconnect() => File.WriteAllText(FileName + ".disconnect", Guid.NewGuid().ToString("N"));

    internal async Task WatchAsync(CancellationToken token)
    {
        var path = FileName + ".disconnect";
        var stamp = File.GetLastWriteTimeUtc(path);
        while (File.GetLastWriteTimeUtc(path) == stamp)
            await Task.Delay(1000, token);
    }

    internal async Task LoginAsync(string address, CancellationToken token)
    {
        _ = FileName;
        _ = Endpoint(address);
        Console.Error.WriteLine("The selected Agent and descendant Sessions can use this account's files and shell while connected. Stopping a shared turn also stops work added in WebUI.");
        Console.Error.Write("ACP access token: ");
        var secret = new StringBuilder();
        if (Console.IsInputRedirected)
            secret.Append(await Console.In.ReadLineAsync(token));
        else
            while (true)
            {
                var key = Console.ReadKey(true);
                if (key.Key == ConsoleKey.Enter)
                    break;
                if (key.Key == ConsoleKey.Backspace && secret.Length > 0)
                    secret.Length--;
                else if (!char.IsControl(key.KeyChar))
                    secret.Append(key.KeyChar);
            }
        Console.Error.WriteLine();
        if (secret.Length is 0 or > 4096)
            throw new InvalidDataException("Invalid ACP access token.");
        var credential = secret.ToString();
        using var connection = await OpenAsync(Endpoint(address), credential, token);
        using var writer = LockProfile(FileName);
        await ResolveCandidateAsync(FileName, token);
        await SaveAsync(FileName, address, credential, token);
        Saved();
    }

    internal async Task PairAsync(string? address, CancellationToken token)
    {
        var path = FileName;
        using var writer = LockProfile(path);
        await ResolveCandidateAsync(path, token);
        string? existing = null;
        if (address is null)
        {
            var saved = await ReadFileAsync(path, token);
            address = Required(saved, "url");
            existing = Required(saved, "credential");
        }
        using var socket = await OpenAsync(Endpoint(address, PairRoute), existing, token);
        await WriteAsync(socket, new JsonObject { ["device"] = Environment.MachineName }, token);
        if (await ReadAsync(socket, token, 1024) is not { } pending)
            throw new InvalidDataException("Unable to request editor pairing.");
        Console.Error.WriteLine($"Open {address.TrimEnd('/')}/#tab/manage:nodes as an administrator. Under Editor pairing, verify {Environment.MachineName} and code {Required(pending, "code")} within five minutes.");
        Console.Error.WriteLine("While connected, the selected Agent and descendant Sessions can use this account's files and shell. Stopping a shared turn also stops work added in WebUI.");
        if (await ReadAsync(socket, token, 1024) is not { } result || Text(result["credential"]) is not { } credential)
            throw new InvalidDataException("Editor pairing declined or expired.");
        var candidate = path + ".pending";
        await SaveAsync(candidate, address, credential, token);
        await WriteAsync(socket, new JsonObject { ["saved"] = Required(result, "receipt") }, token);
        if ((await ReadAsync(socket, token, 1024))?["installed"]?.GetValue<bool>() != true)
            throw new InvalidDataException("The server did not confirm editor pairing.");
        AtomicFileReplace.Replace(candidate, path);
        Saved();
    }

    private static FileStream LockProfile(string path)
    {
        var folder = Path.GetDirectoryName(path)!;
        if (OperatingSystem.IsWindows())
            Directory.CreateDirectory(folder);
        else
            Directory.CreateDirectory(folder, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        return new FileStream(path + ".lock", FileMode.OpenOrCreate, FileAccess.Write, FileShare.None);
    }

    private static async Task SaveAsync(string path, string address, string credential, CancellationToken token)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N");
        try
        {
            var bytes = Encoding.UTF8.GetBytes(new JsonObject { ["url"] = address, ["credential"] = credential }.ToJsonText());
            await using (var stream = CreatePrivate(temp))
            {
                await stream.WriteAsync(bytes, token);
                stream.Flush(flushToDisk: true);
            }
            AtomicFileReplace.Replace(temp, path);
        }
        finally
        {
            File.Delete(temp);
        }
    }

    private void Saved()
    {
        Disconnect();
        Console.Error.WriteLine("Saved ACP profile: " + name);
    }

    private static FileStream CreatePrivate(string path)
    {
        if (!OperatingSystem.IsWindows())
            return new FileStream(path, new FileStreamOptions
            {
                Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None,
                UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite,
            });
        using var user = WindowsIdentity.GetCurrent();
        var acl = new FileSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new FileSystemAccessRule(user.User!, FileSystemRights.FullControl, AccessControlType.Allow));
        return new FileInfo(path).Create(FileMode.CreateNew, FileSystemRights.FullControl, FileShare.None, 4096, FileOptions.None, acl);
    }
}
