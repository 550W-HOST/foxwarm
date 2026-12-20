using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.ToolScript;
using Google.Protobuf;
using Monty.V1;

namespace Foxwarm.Tests.ToolScript;

[Trait("Backend", "neutral")]
public sealed class ToolScriptBudgetTests
{
    [Fact]
    public void Repeated_none_budget_rejects_before_generated_parse_and_allows_ordinary_values()
    {
        var values = new Arena();
        var items = new Indexes();
        for (var index = 0u; index < 10000; index++)
        {
            values.Nodes.Add(new MontyNode { None = new Unit() });
            items.Items.Add(index);
        }
        values.Nodes.Add(new MontyNode { List = items });
        values.NodeCount = (uint)values.Nodes.Count;
        var frame = new WorkerEvent
        {
            Complete = new Complete { Value = 10000, Values = values },
        }.ToByteArray();
        Assert.Throws<ToolScriptDataLimitException>(() =>
            MontyFrameBudget.Preflight(frame, new(16 * 1024))
        );
        var budget = new ToolScriptDataBudget();
        var parsed = MontyFrameBudget.Parse(frame, budget);
        Assert.Equal(10001, parsed.Complete.Values.Nodes.Count);
        Assert.Equal(10000, parsed.Complete.Values.Nodes[10000].List.Items.Count);
        Assert.True(budget.Used > 902872); // Measured generated parse allocation, before semantic JSON conversion.
    }

    [Fact]
    public void Arena_nodes_must_precede_their_holder_and_stay_inside_the_arena()
    {
        var values = new Arena();
        values.Nodes.Add(new MontyNode { List = new Indexes { Items = { 0 } } });
        Assert.Throws<InvalidDataException>(() => MontyValues.ToJson(values, 0, new()));
        Assert.Throws<InvalidDataException>(() => MontyValues.ToJson(values, 5, new()));
    }

    [Fact]
    public async Task Record_budget_refuses_before_materialization_and_never_changes_large_old_file()
    {
        using var directory = new TempDirectory();
        var path = Path.Combine(directory.Path, "record.json");
        await File.WriteAllTextAsync(
            path,
            new JsonObject
            {
                ["ownerSessionId"] = "old/main",
                ["stdout"] = new string('a', 1024 * 1024),
            }.ToJsonString()
        );
        var original = new FileInfo(path).Length;
        await Assert.ThrowsAsync<ToolScriptDataLimitException>(() =>
            new ToolScriptDataBudget(2 * 1024 * 1024).ReadRecordAsync(path, default)
        );
        Assert.Equal(original, new FileInfo(path).Length);
        var record = await new ToolScriptDataBudget().ReadRecordAsync(path, default);
        Assert.Equal("old/main", record["ownerSessionId"]!.GetValue<string>());
        await using (var sparse = new FileStream(path, FileMode.Create))
            sparse.SetLength(ToolScriptDataBudget.DefaultLimit + 1);
        await Assert.ThrowsAsync<ToolScriptDataLimitException>(() =>
            new ToolScriptDataBudget().ReadRecordAsync(path, default)
        );
        Assert.Equal(ToolScriptDataBudget.DefaultLimit + 1, new FileInfo(path).Length);
    }
}
