using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Nodes;

internal sealed partial class NodeBootstrap
{
    private static readonly string[] LaunchMethods =
    [
        "bareMetal",
        "bareMetalBackground",
        "bareMetalInstall",
        "interactive",
        "windows",
        "docker",
        "shell",
        "windowsShell",
        // The Foxwarm Node desktop app: it starts itself, so it has no restart command.
        "app",
    ];

    internal static bool IsApp(JsonObject launch) => SessionWait.Text(launch["method"]) == "app";

    // These facts are command suggestions, never Main execution paths or authority.
    internal static JsonObject? LaunchInfo(JsonNode? value)
    {
        if (
            value is not JsonObject input
            || !LaunchMethods.Contains(SessionWait.Text(input["method"]))
        )
            return null;
        var result = new JsonObject();
        foreach (
            var key in new[]
            {
                "method", "platform", "installDir", "stateDir", "sourceDir",
                "composeFile", "envFile", "mode", "serviceScope",
            }
        )
            if (
                SessionWait.Text(input[key]) is { Length: > 0 and <= 4096 } text
                && !text.Any(c => c is '\0' or '\r' or '\n')
            )
                result[key] = text;
        // The app's release version, for display only.
        if (
            SessionWait.Text(input["version"]) is { Length: > 0 and <= 64 } version
            && version.All(c => c is > ' ' and < '\x7f')
        )
            result["version"] = version;
        // The Main server address the client connects with: Reconnect's default address.
        if (SessionWait.Text(input["mainUrl"]) is { Length: > 0 and <= 4096 } main)
        {
            var http = main.StartsWith("ws", StringComparison.OrdinalIgnoreCase) ? "http" + main[2..] : main;
            try
            {
                result["mainUrl"] = NormalizeBaseUrl(http);
            }
            catch (InvalidDataException) { }
        }
        return result;
    }

    // The address an approved Node last registered with, if its client reports one.
    internal static string? ReportedMainUrl(JsonObject record) =>
        SessionWait.Text(LaunchInfo(record["launchInfo"])?["mainUrl"]);

    // Interactive and Docker launchers run from a directory; without one, the command runs in the
    // caller's current directory, as a new Node's command does.
    private static bool OptionalDirectory(string? method) => method is "interactive" or "docker";

    internal JsonObject ExistingLaunch(JsonObject record, JsonObject body)
    {
        var reported = LaunchInfo(record["launchInfo"]);
        // The address is the command's base URL, not a launcher field.
        reported?.Remove("mainUrl");
        var stored = reported ?? new JsonObject
        {
            ["method"] = SessionWait.Text(record["nodeType"]) == "shell-node" ? "shell" : "bareMetal",
        };
        // Another method is another launcher, possibly on another machine: the stored paths and
        // platform describe the previous one, so it starts from that method's defaults.
        var switching = body.ContainsKey("method")
            && SessionWait.Text(body["method"]) != SessionWait.Text(stored["method"]);
        var launch = switching ? new JsonObject() : stored;
        var requestedMethod = body.ContainsKey("method")
            ? SessionWait.Text(body["method"])
            : SessionWait.Text(stored["method"]);
        foreach (
            var key in new[]
            {
                "method", "installDir", "stateDir", "sourceDir",
                "composeFile", "envFile", "mode", "serviceScope",
            }
        )
        {
            if (!body.ContainsKey(key))
                continue;
            var text = SessionWait.Text(body[key]);
            if (
                text is null
                || text.Length > 4096
                || text.Any(c => c is '\0' or '\r' or '\n')
            )
                throw new InvalidDataException("Enter a valid " + key + ".");
            if (
                key == "installDir"
                && string.IsNullOrWhiteSpace(text)
                && !(OptionalDirectory(requestedMethod) && text.Length == 0)
            )
                throw new InvalidDataException("Enter an installation directory.");
            if (text.Length == 0)
                launch.Remove(key);
            else
                launch[key] = text;
        }
        if (!LaunchMethods.Contains(SessionWait.Text(launch["method"])))
            throw new InvalidDataException("Choose a launch method.");
        var method = SessionWait.Text(launch["method"]);
        if (IsApp(launch) || method is "shell" or "windowsShell" || OptionalDirectory(method))
            return launch;
        // A Node that connected without reporting launch facts was installed with the earlier
        // Linux default; one that has never connected uses the current one.
        launch["installDir"] ??= method == "windows" ? @"C:\foxwarm-node"
            : reported is null && !switching && record["lastSeenAt"] is not null
                ? EarlierLinuxInstallDirectory
            : LinuxInstallDirectory;
        return launch;
    }

    internal JsonObject ExistingCommand(
        string url,
        string id,
        JsonObject launch,
        string? auth = null
    )
    {
        var method = launch["method"]!.GetValue<string>();
        var shell = method is "shell" or "windowsShell";
        var result = new JsonObject
        {
            ["baseUrl"] = NormalizeBaseUrl(url),
            ["launchInfo"] = launch.DeepClone(),
            ["requiresToken"] = shell,
        };
        // The app is started on its own computer and pairs through a link, never a command.
        if (IsApp(launch) || shell && auth is null)
            return result;
        var directory = SessionWait.Text(launch["installDir"]);
        var commands = Commands(
            url, id, directory, auth, storedCredentials: auth is null, launch: launch
        );
        var command = commands["commands"]![method]!.GetValue<string>();
        if (auth is null && method == "docker")
            command = Compose(launch, "up -d");
        if (auth is null && method == "bareMetalInstall")
            command = Systemctl(id, launch, "restart");
        result["command"] = command;
        // How to stop this launcher once the Node connects another way; a foreground launcher stops
        // in its own terminal and the background one with the command it printed.
        if (auth is null && method is "docker" or "bareMetalInstall")
            result["stopCommand"] = method == "docker"
                ? Compose(launch, "down")
                : Systemctl(id, launch, "disable --now");
        return result;
    }

    private static string Compose(JsonObject launch, string action) =>
        (SessionWait.Text(launch["installDir"]) is { } directory ? "cd " + Quote(directory) + " && " : "")
        + "docker compose"
        + " --env-file " + Quote(SessionWait.Text(launch["envFile"]) ?? ".env")
        + " -f " + Quote(SessionWait.Text(launch["composeFile"]) ?? "docker-compose.yaml")
        + " " + action;

    private static string Systemctl(string id, JsonObject launch, string action)
    {
        var serviceId = id.Trim('-');
        if (serviceId.Length == 0)
            serviceId = "node";
        return "systemctl "
            + (SessionWait.Text(launch["serviceScope"]) == "system" ? "" : "--user ")
            + action + " " + Quote("foxwarm-node-" + serviceId + ".service");
    }
}
