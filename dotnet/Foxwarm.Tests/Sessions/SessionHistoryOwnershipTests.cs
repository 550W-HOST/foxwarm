using System.Text.Json;
using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed class SessionHistoryOwnershipTests
{
    [Theory]
    [InlineData("1.0")]
    [InlineData("1e0")]
    public void Historical_integral_sequence_spellings_remain_readable(string number)
    {
        using var document = JsonDocument.Parse(
            "{\"role\":\"user\",\"parts\":[],\"__meta\":{\"seq\":" + number + "}}"
        );
        var message = HistoryMessage.FromElement(document.RootElement);
        Assert.Equal(1, message.Sequence);
    }
}
