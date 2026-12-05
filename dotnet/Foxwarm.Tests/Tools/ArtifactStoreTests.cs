using System.Diagnostics;
using System.Text.Json.Nodes;
using Foxwarm.Artifacts;
using Foxwarm.Sessions;
using SkiaSharp;

namespace Foxwarm.Tests;

public sealed class ArtifactStoreTests
{
    internal static JsonObject Chart(string title = "Snapshot") =>
        new()
        {
            ["type"] = "chart",
            ["schemaVersion"] = 1,
            ["title"] = title,
            ["data"] = new JsonArray(new JsonObject { ["step"] = 1, ["value"] = 2 }),
            ["spec"] = new JsonObject
            {
                ["mark"] = "line",
                ["encoding"] = new JsonObject
                {
                    ["x"] = new JsonObject { ["field"] = "step", ["type"] = "quantitative" },
                    ["y"] = new JsonObject { ["field"] = "value", ["type"] = "quantitative" },
                },
            },
        };

    internal static JsonObject React(
        string source = "export default function App(){return <output>Shared compiler</output>}"
    ) =>
        new()
        {
            ["type"] = "react",
            ["schemaVersion"] = 1,
            ["title"] = "React snapshot",
            ["entry"] = "App.tsx",
            ["files"] = new JsonObject { ["App.tsx"] = source },
        };
}
