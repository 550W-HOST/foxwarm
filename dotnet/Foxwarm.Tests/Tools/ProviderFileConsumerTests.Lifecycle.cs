using System.Text.Json.Nodes;
using Foxwarm.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class ProviderFileConsumerTests
{
    private static JsonObject Lifecycle(
        string action,
        string? node = null,
        string? provider = null,
        JsonObject? parameters = null
    )
    {
        var result = new JsonObject { ["action"] = action };
        if (node is not null)
            result["nodeId"] = node;
        if (provider is not null)
            result["providerId"] = provider;
        if (parameters is not null)
            result["parameters"] = parameters;
        return result;
    }

    [Fact]
    public async Task Provider_discovery_and_lifecycle_use_actual_direct_unified_and_native_callers_without_selecting_or_creating_Agents()
    {
        if (!OperatingSystem.IsLinux())
            return;
        await using var f = await Fixture.Create("lifecycle");
        var list = await f.Call("node", Lifecycle("list"));
        Success(list);
        Assert.Null(list["output"]);
        Assert.Contains(
            "fixture",
            list["providers"]!.AsArray().Select(provider => provider!["id"]!.GetValue<string>())
        );
        var structured = await f.Call(
            "run_script",
            new JsonObject { ["code"] = "return call_tool('node', {'action':'list'})" }
        );
        Success(structured);
        var data = structured["result"]!.AsObject();
        Assert.Equal("master", data["currentNode"]!.GetValue<string>());
        Assert.Contains(
            data["nodes"]!.AsArray(),
            node => node?["id"]?.GetValue<string>() == f.Node
        );
        var provider = data["providers"]!
            .AsArray()
            .OfType<JsonObject>()
            .Single(p => p["id"]!.GetValue<string>() == "fixture");
        Assert.Equal(3, provider.Count);
        Assert.Equal(4, provider["lifecycle"]!.AsArray().Count);
        var full = await f.Call(
            "ctl",
            CtlTestArgs.Unified(new JsonObject
            {
                ["toolId"] = "builtin:node",
                ["args"] = Lifecycle("inspect", provider: "fixture"),
            })
        );
        Success(full);
        Assert.Equal("object", full["provider"]!["createParameters"]!["type"]!.GetValue<string>());
        Assert.Contains("files remain", full["provider"]!["dataRetention"]!.GetValue<string>());
        foreach (var fixedProvider in new[] { "master", "authenticated-remote" })
        {
            var description = await f.Call("node", Lifecycle("inspect", provider: fixedProvider));
            Success(description);
            Assert.Equal(
                new[] { "inspect" },
                description["provider"]!["lifecycle"]!.AsArray().Select(SessionWait.Text)
            );
            Assert.Equal(
                new[] { "inspect" },
                data["providers"]!
                    .AsArray()
                    .Single(p => SessionWait.Text(p?["id"]) == fixedProvider)!["lifecycle"]!
                    .AsArray()
                    .Select(SessionWait.Text)
            );
        }
        var created = await f.Call(
            "node",
            Lifecycle(
                "create",
                "fixture/created",
                "fixture",
                new JsonObject { ["label"] = "New environment" }
            )
        );
        Success(created);
        Assert.Equal("fixture/created", created["node"]!["id"]!.GetValue<string>());
        Assert.Equal("fixture", created["node"]!["provider"]!.GetValue<string>());
        Assert.Equal(
            "read-write",
            created["node"]!["primitiveBackends"]!["filesystem"]!.GetValue<string>()
        );
        Assert.Equal(
            "business-data-not-qualified",
            created["details"]!["nodeId"]!.GetValue<string>()
        );
        Assert.Equal("master", f.Manager.CurrentNode(f.Owner));
        Assert.Equal(new[] { "main" }, f.Manager.Agents());
        foreach (var query in new[] { "ENVIRON", "sandBOX", "created" })
        {
            var filtered = await f.Call("ctl", new JsonObject { ["command"] = "node list --query " + query });
            var match = Assert.Single(filtered["nodes"]!.AsArray());
            Assert.Equal("fixture/created", SessionWait.Text(match!["id"]));
        }
        var empty = await f.Call("ctl", new JsonObject { ["command"] = "node list --availability error" });
        Assert.Empty(empty["nodes"]!.AsArray());
        Assert.True(JsonNode.DeepEquals(list["providers"], empty["providers"]));
        var ensured = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "return call_tool('node', {'action':'ensure','providerId':'fixture','nodeId':'fixture/created','parametersJson':'{\"label\":\"Ensured\"}'})",
            }
        );
        Success(ensured);
        Assert.Equal("Ensured", ensured["result"]!["node"]!["label"]!.GetValue<string>());
        var inspected = await f.Call(
            "node",
            Lifecycle("inspect", "fixture/created", parameters: new JsonObject { ["detail"] = 3 })
        );
        Success(inspected);
        Assert.Equal(3, inspected["details"]!["parameters"]!["detail"]!.GetValue<int>());
        await f.Manager.SelectNodeAsync(f.Owner, "fixture/created");
        Success(
            await f.Call(
                "write",
                new JsonObject
                {
                    ["filePath"] = "lifecycle-file",
                    ["content"] = "actual target",
                    ["createDirs"] = true,
                }
            )
        );
        Assert.Equal("actual target", await File.ReadAllTextAsync(f.FilePath("lifecycle-file")));
        Success(await f.Call("exec", Exec("printf actual >> lifecycle-file")));
        Assert.Equal(
            "actual targetactual",
            await File.ReadAllTextAsync(f.FilePath("lifecycle-file"))
        );
        var destroy = Lifecycle("destroy", "fixture/created");
        destroy["confirmation"] = "destroy node fixture/created";
        var destroyed = await f.Call("node", destroy);
        Success(destroyed);
        Assert.Equal("fixture/created", destroyed["nodeId"]!.GetValue<string>());
        Assert.Contains("retained", destroyed["dataRetention"]!.GetValue<string>());
        Assert.True(File.Exists(f.FilePath("lifecycle-file")));
        Assert.Null(await f.Manager.NodeProviders.ResolveAsync("fixture/created", default));
        Assert.Equal("fixture/created", f.Manager.CurrentNode(f.Owner));
        var calls = (await f.Requests())
            .Where(row =>
                row["operation"]!.GetValue<string>()
                    is "create"
                        or "ensure"
                        or "inspect"
                        or "destroy"
            )
            .ToArray();
        Assert.Equal(4, calls.Length);
        Assert.All(
            calls,
            row =>
            {
                var request = row["request"]!.AsObject();
                Assert.Equal("created", request["nodeId"]!.GetValue<string>());
                Assert.Equal(f.Owner.Id, request["sourceSessionId"]!.GetValue<string>());
                Assert.Equal("main", request["context"]!["agent"]!.GetValue<string>());
                Assert.Equal(new[] { "agent" }, request["context"]!.AsObject().Select(p => p.Key));
                Assert.DoesNotContain("confirmation", request.Select(p => p.Key));
            }
        );
    }
}
