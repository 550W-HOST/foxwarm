using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;
using static Foxwarm.Tests.WebhookHttpTests;

namespace Foxwarm.Tests;

// Bounds on unauthenticated work, passive backlogs, status notices and model-reachable
// configuration for inbound webhooks.
public sealed class WebhookBoundsTests
{

    [Fact]
    public async Task Set_config_cannot_add_or_change_webhook_identities()
    {
        await using var f = await ExternalChannelFixture.CreateAsync();
        var baseRaw = f.Configuration.ReadCurrentAppRaw().TrimEnd();
        string Config(string identities) =>
            baseRaw
            + "\naccess:\n  identities:\n"
            + string.Join('\n', identities.Split('\n').Select(line => "    " + line))
            + "\n";
        const string hook = """
            hook:
              token: synthetic-hook
              surfaces:
                webhook: {session: main, verify: bearer}
            """;
        const string mcp = """
            client:
              token: synthetic-client
              surfaces:
                mcp: {}
            """;
        // Setup is the user's way to add a webhook.
        Assert.True(
            SessionCatalog.Flag((await f.Configuration.SaveAppAsync(Config(hook)))["saved"])
        );
        var candidate = Path.Combine(f.Work, "candidate.yaml");
        async Task<JsonNode?> SetConfig(string raw)
        {
            await File.WriteAllTextAsync(candidate, raw);
            return await f.ToolAsync(
                "set_config",
                new JsonObject { ["target"] = "config", ["filePath"] = candidate }
            );
        }
        async Task Refused(string raw)
        {
            var before = f.Configuration.ReadCurrentAppRaw();
            var result = await SetConfig(raw);
            Assert.Equal(
                "set_config cannot add or change webhook identities. Ask the user to configure webhooks in Management Center › Config file.",
                result?.FailureMessage()
            );
            Assert.Equal(before, f.Configuration.ReadCurrentAppRaw());
        }

        // Keeping the webhook unchanged while changing something else is allowed.
        Assert.Null((await SetConfig(Config(hook + "\n" + mcp)))!["error"]);
        // Adding, converting, rotating or reconfiguring one is not.
        await Refused(
            Config(
                hook
                    + "\n"
                    + mcp
                    + """

                    other:
                      token: synthetic-other
                      surfaces:
                        webhook: {session: main, verify: bearer}
                    """
            )
        );
        await Refused(
            Config(
                hook
                    + """

                    client:
                      token: synthetic-client
                      surfaces:
                        webhook: {session: main, verify: bearer}
                    """
            )
        );
        await Refused(Config(hook.Replace("synthetic-hook", "synthetic-rotated") + "\n" + mcp));
        await Refused(
            Config(hook.Replace("verify: bearer", "verify: bearer, wake: false") + "\n" + mcp)
        );
        await Refused(
            Config(
                hook.Replace(
                    "verify: bearer}",
                    "verify: bearer, action: toolscript, script: {code: 'print(1)'}}"
                )
                    + "\n"
                    + mcp
            )
        );
        await Refused(Config(hook.Replace("session: main", "session: other") + "\n" + mcp));
        // Removing a webhook narrows exposure and remains possible.
        Assert.Null((await SetConfig(Config(mcp)))!["error"]);
        Assert.DoesNotContain("synthetic-hook", f.Configuration.ReadCurrentAppRaw());
        await Refused(Config(hook + "\n" + mcp));
    }
}
