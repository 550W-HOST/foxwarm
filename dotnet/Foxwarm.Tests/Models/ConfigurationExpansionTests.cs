using Foxwarm.Models;

namespace Foxwarm.Tests;

public sealed class ConfigurationExpansionTests
{
    [Fact]
    public void RepeatedDisjointMergeDirectivesSurviveDictionaryConstruction()
    {
        const string yaml = "a: &a {first: 1}\nb: &b {second: 2}\nresult: {<<: *a, <<: *b}";
        var result = ConfigurationYaml.Parse(yaml, "config")["result"]!;
        Assert.Equal(1, (double)result["first"]!);
        Assert.Equal(2, (double)result["second"]!);
        Assert.Throws<InvalidDataException>(() => ConfigurationYaml.Parse(yaml, "config", mergeWork: 2));
    }

    [Fact]
    public void EveryAliasOccurrenceCountsTowardExpandedNodesAndUtf8Bytes()
    {
        const string yaml = "x: &x [猫, hi]\ny: *x\n";
        Assert.Equal("猫", (string?)ConfigurationYaml.Parse(yaml, "config")["y"]![0]);
        Assert.Throws<InvalidDataException>(() => ConfigurationYaml.Parse(yaml, "config", nodes: 8));
        Assert.Throws<InvalidDataException>(() => ConfigurationYaml.Parse(yaml, "config", scalarBytes: 11));
    }

    [Fact]
    public void MergeWorkAndExpandedDepthAreBounded()
    {
        const string yaml = "base: &base {k: v}\nsection: {<<: *base}";
        Assert.Equal("v", (string?)ConfigurationYaml.Parse(yaml, "config")["section"]!["k"]);
        Assert.Throws<InvalidDataException>(() => ConfigurationYaml.Parse(yaml, "config", mergeWork: 0));
        Assert.Throws<InvalidDataException>(() => ConfigurationYaml.Parse("x: &x [[1]]\ny: [[*x]]", "config", depth: 4));
    }

    [Fact]
    public void SyntaxErrorsReportTheParsersOneBasedPosition()
    {
        var error = Assert.Throws<InvalidDataException>(() => ConfigurationYaml.Parse("bot:\n  name: First\nx: ]\n", "app config"));
        Assert.Equal("Invalid app config YAML at line 3, column 4.", error.Message);
        Assert.Equal((3, 4), YamlSyntaxError.Position(error));
    }

    [Fact]
    public async Task SaveKeepsPreviousDocumentWhenDepthIsExceeded()
    {
        using var temp = new TempDirectory();
        var config = new ModelConfiguration(temp.Path);
        await config.SaveAppAsync("bot: {name: First}\n");
        var previous = config.ReadCurrentAppRaw();
        await Assert.ThrowsAsync<InvalidDataException>(() => config.SaveAppAsync("other: " + new string('[', 80) + "0" + new string(']', 80)));
        Assert.Equal(previous, config.ReadCurrentAppRaw());
    }
}
