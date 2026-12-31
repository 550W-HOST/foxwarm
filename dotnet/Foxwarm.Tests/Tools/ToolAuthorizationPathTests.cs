using System.Text.Json.Nodes;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class ToolAuthorizationPathTests
{
    [Theory]
    [InlineData("within")]
    [InlineData("allWithin")]
    public void Filesystem_root_denies_descendants_on_its_own_volume(string selector)
    {
        var root = OperatingSystem.IsWindows() ? @"C:\" : "/";
        var rule = new JsonObject { ["action"] = "deny", ["path"] = new JsonObject { [selector] = root } };
        if (selector == "within")
            rule["op"] = "env.read";
        var policy = ToolAuthorizationPolicy.Normalize(new JsonObject
        {
            ["version"] = 1,
            ["defaultAction"] = "allow",
            ["rules"] = new JsonArray(rule),
        });
        AuthorizationDecision Read(string path) => ToolAuthorizationEvaluation.Evaluate(
            policy,
            new ToolAuthorizationRequest(
                "node", "read", null, new() { ["filePath"] = path },
                [new("filePath", path, path, "master")], "alpha", "alpha/main", "master", root, root, root
            )
        );
        var denied = Read(Path.Combine(root, "folder", "file.txt"));
        Assert.Equal(ToolAuthorizationEffect.Deny, denied.Effect);
        Assert.Null(denied.Unresolved);
        Assert.Equal(ToolAuthorizationEffect.Deny, Read(root).Effect);
        if (OperatingSystem.IsWindows())
            Assert.True(Read(@"D:\folder\file.txt").Allowed);
    }

    [Theory]
    [InlineData("within")]
    [InlineData("allWithin")]
    public void State_directory_variable_names_the_state_directory_and_is_never_skipped(string selector)
    {
        using var temp = new TempDirectory();
        var state = Path.Combine(temp.Path, "data", "state");
        var rule = new JsonObject { ["action"] = "deny", ["path"] = new JsonObject { [selector] = "${stateDir}" } };
        if (selector == "within")
            rule["op"] = "env.read";
        var policy = ToolAuthorizationPolicy.Normalize(new JsonObject
        {
            ["version"] = 1,
            ["defaultAction"] = "allow",
            ["rules"] = new JsonArray(rule),
        });
        ToolAuthorizationRequest Request(string path) => new(
            "node", "read", null, new() { ["filePath"] = path },
            [new("filePath", path, path, "master")], "alpha", "alpha/main", "master",
            Path.Combine(temp.Path, "agents"), Path.Combine(temp.Path, "agents", "alpha"), Path.Combine(temp.Path, "agents", "alpha", "memory")
        );
        bool Allowed(string path) => ToolAuthorizationEvaluation.Evaluate(policy, Request(path) with { StateDirectory = state }).Allowed;
        Assert.False(Allowed(Path.Combine(state, "models.yaml")));
        Assert.True(Allowed(Path.Combine(temp.Path, "data", "other.txt")));
        Assert.Throws<InvalidDataException>(() => ToolAuthorizationEvaluation.Evaluate(policy, Request(Path.Combine(state, "models.yaml"))));
    }

    private static ToolAuthorizationPolicy Policy(string path, string condition = "allWithin") =>
        ToolAuthorizationPolicy.Normalize(
            new JsonObject
            {
                ["version"] = 1,
                ["defaultAction"] = "deny",
                ["rules"] = new JsonArray(
                    new JsonObject
                    {
                        ["id"] = "physical",
                        ["action"] = "allow",
                        ["match"] = new JsonObject
                        {
                            ["path"] = new JsonObject { [condition] = path },
                        },
                    }
                ),
            }
        );

    [Fact]
    public void Actual_finite_literal_paths_policy_base_symlinks_and_nearest_existing_ancestors_match_the_same_physical_destination()
    {
        using var temp = new TempDirectory();
        var global = Path.Combine(temp.Path, "workspace");
        var own = Path.Combine(global, "agents", "alpha");
        var data = Path.Combine(temp.Path, "data");
        Directory.CreateDirectory(Path.Combine(own, "allowed"));
        Directory.CreateDirectory(data);
        var files = new WorkspaceTools(own);
        Directory.CreateSymbolicLink(
            Path.Combine(global, "policy-base"),
            Path.Combine(own, "allowed")
        );
        var paths = files.AuthorizationFacts(
            "write",
            new JsonObject { ["filePath"] = "allowed/new/leaf", ["createDirs"] = true }
        );
        var request = new ToolAuthorizationRequest(
            "node",
            "write",
            null,
            new(),
            paths,
            "alpha",
            "opaque",
            "master",
            global,
            own,
            Path.Combine(own, "memory")
        );
        Assert.True(
            ToolAuthorizationEvaluation
                .Evaluate(Policy("${workspace}/policy-base"), request)
                .Allowed
        );
        Assert.False(ToolAuthorizationEvaluation.Evaluate(Policy(data), request).Allowed);
        var literal = files.AuthorizationFacts(
            "write",
            new JsonObject { ["filePath"] = "~/literal", ["createDirs"] = true }
        );
        var home = new DirectoryInfo(
            Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
        );
        var physicalHome =
            home.ResolveLinkTarget(returnFinalTarget: true)?.FullName ?? home.FullName;
        Assert.Equal(Path.Combine(physicalHome, "literal"), Assert.Single(literal).Resolved);
        Assert.False(
            ToolAuthorizationEvaluation
                .Evaluate(Policy("${agent.dir}/~"), request with { Paths = literal })
                .Allowed
        );
        Assert.False(
            ToolAuthorizationEvaluation
                .Evaluate(Policy("${agent.memoryDir}"), request with { Paths = literal })
                .Allowed
        );
        Directory.CreateSymbolicLink(
            Path.Combine(own, "effect-link"),
            Path.Combine(own, "allowed")
        );
        Assert.Equal(
            Path.Combine(own, "allowed", "new"),
            Assert
                .Single(
                    files.AuthorizationFacts(
                        "write",
                        new JsonObject { ["filePath"] = "effect-link/new" }
                    )
                )
                .Resolved
        );
        Assert.False(
            ToolAuthorizationEvaluation
                .Evaluate(
                    Policy("${agent.dir}"),
                    request with
                    {
                        Source = "mcp",
                        Server = "peer",
                        Name = "read",
                        Paths = [],
                    }
                )
                .Allowed
        );
    }

    [Fact]
    public void Repeated_finite_real_symlink_traversal_is_not_a_cycle_and_true_link_cycles_fail_before_facts_are_used()
    {
        using var temp = new TempDirectory();
        var real = Path.Combine(temp.Path, "real");
        Directory.CreateDirectory(real);
        Directory.CreateSymbolicLink(Path.Combine(real, "again"), real);
        Assert.Equal(
            Path.Combine(real, "new", "leaf"),
            AuthorizationPaths.CanonicalPotential(
                Path.Combine(real, "again", "again", "new", "leaf")
            )
        );
        File.CreateSymbolicLink(Path.Combine(temp.Path, "one"), "two");
        File.CreateSymbolicLink(Path.Combine(temp.Path, "two"), "one");
        Assert.Throws<IOException>(() =>
            AuthorizationPaths.CanonicalPotential(Path.Combine(temp.Path, "one"))
        );
    }
}
