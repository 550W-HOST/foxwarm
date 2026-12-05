using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Nodes;

namespace Foxwarm.Tests;

public sealed class ExecutableNodeProviderTests
{
    internal static string Script =>
        Path.Combine(AppContext.BaseDirectory, "Tools", "Fixtures", "node-provider.py");

    internal static JsonObject Configuration(
        string root,
        string mode = "normal",
        int timeout = 3
    ) =>
        new()
        {
            ["type"] = "executable",
            ["command"] = "python3",
            ["args"] = new JsonArray(Script, root, mode),
            ["timeoutSeconds"] = (double)timeout,
        };
}
