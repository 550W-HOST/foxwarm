using System.Collections;
using System.Text.Json.Nodes;
using Foxwarm.Tools;
using YamlDotNet.Serialization;

namespace Foxwarm.Tests;

public sealed class SerializationTests
{
    internal const string ReadableText = "+ ' \" < > & 中文";

    internal static void AssertReadable(string json)
    {
        foreach (var text in new[] { "+", "'", "\\\"", "<", ">", "&", "中文" })
            Assert.Contains(text, json);
        Assert.DoesNotContain("\\u", json, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public void Persisted_isolation_digests_keep_the_original_escaped_bytes()
    {
        var rules = new JsonArray(new JsonObject { ["text"] = ReadableText });
        Assert.Equal(
            "1804a6b741d235c3c090eb4d1613721f6c14310e16713111057953ce9f0e604d",
            IsolationMigrationRules.Digest(rules)
        );
    }

    [Fact]
    public void Html_script_literals_cannot_terminate_the_script_element()
    {
        const string attack = "</script><img onerror> + ' \" & 中文";
        var literal = JsonValue.Create(attack)!.ToHtmlJson();
        Assert.DoesNotContain("<", literal);
        Assert.Equal(attack, JsonNode.Parse(literal)!.GetValue<string>());
        var html = McpOAuthRoutes.CallbackDocument(attack, attack);
        Assert.DoesNotContain("<img", html);
        Assert.Equal(1, System.Text.RegularExpressions.Regex.Matches(html, "</script>").Count);
        Assert.Contains(literal, html);
    }

    [Theory]
    [InlineData("description: 123\ninclude-session: [true, null, 42, 1.5, 2025-01-01]")]
    [InlineData("description: !!str 123\nnumber: !!int 42\nflag: !!bool true\nempty: ~")]
    [InlineData("description: first\ndescription: last")]
    [InlineData("base: &base {description: base}\n<<: *base")]
    [InlineData("- one\n- two")]
    public void Frontmatter_keeps_its_untyped_yaml_rules(string text)
    {
        var original = new DeserializerBuilder().Build().Deserialize<object>(text);
        AssertGraph(original, FrontMatterYaml.Parse(text));
    }

    private static void AssertGraph(object? expected, object? actual)
    {
        Assert.Equal(expected?.GetType(), actual?.GetType());
        if (expected is IDictionary map)
        {
            var result = Assert.IsAssignableFrom<IDictionary>(actual);
            Assert.Equal(map.Count, result.Count);
            foreach (DictionaryEntry item in map)
                AssertGraph(item.Value, result[item.Key]);
        }
        else if (expected is IList list)
        {
            var result = Assert.IsAssignableFrom<IList>(actual);
            Assert.Equal(list.Count, result.Count);
            for (var index = 0; index < list.Count; index++)
                AssertGraph(list[index], result[index]);
        }
        else
            Assert.Equal(expected, actual);
    }
}
