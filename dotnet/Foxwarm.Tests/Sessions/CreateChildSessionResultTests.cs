using System.Text.Json.Nodes;
using Foxwarm.Tests.Hosted;
using Foxwarm.Tools;

namespace Foxwarm.Tests;

// `create_child_session` returns the created ID as a native field, so a ToolScript reads it
// without parsing the receipt text.
public sealed class CreateChildSessionResultTests
{
    private static async Task ChildIdIsNative(HostedCapabilityProfileTests.Fixture f)
    {
        var result = await f.Call(
            "run_script",
            new JsonObject
            {
                ["code"] =
                    "created = call_tool('create_child_session', {'suffix': 'helper'})\n"
                    + "return 'created ' + created['sessionId']\n",
            }
        );
        Assert.Null(result.FailureMessage());
        var child = (await f.Manager.SubtreeViewAsync(f.Owner.Id, 10))["sessions"]!.AsArray().Single()!;
        Assert.Contains("created " + child["id"]!.GetValue<string>(), result.ToJsonString());
    }

    [Fact]
    public async Task Created_child_session_ID_is_a_native_field_of_the_script_result()
    {
        await using var f = await HostedCapabilityProfileTests.Fixture.Create(RuntimeCapabilities.File);
        await ChildIdIsNative(f);
    }

    [Fact]
    [Trait("Backend", "postgres")]
    public async Task Created_child_session_ID_is_a_native_field_of_a_hosted_script_result()
    {
        await using var store = await HostedAgentStoreTests.StoreFixture.Create(store: true);
        await ChildIdIsNative(store.Inner);
    }
}
