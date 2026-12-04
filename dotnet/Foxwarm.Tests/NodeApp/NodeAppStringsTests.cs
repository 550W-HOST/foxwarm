using System.Reflection;
using System.Text.RegularExpressions;
using Foxwarm.NodeApp;

namespace Foxwarm.Tests;

// The app's en and zh-CN string table: every key in both languages with the same
// placeholders, and the OS-language rule of design 6.
public sealed class NodeAppStringsTests
{
    private static IEnumerable<string> Keys() =>
        typeof(NodeAppText)
            .GetFields(BindingFlags.Static | BindingFlags.NonPublic)
            .Where(field => field.IsLiteral && field.FieldType == typeof(string))
            .Select(field => (string)field.GetRawConstantValue()!);

    private static string[] Placeholders(string text) =>
        Regex.Matches(text, "\\{([A-Za-z]+)\\}").Select(match => match.Groups[1].Value).Order(StringComparer.Ordinal).ToArray();

    [Fact]
    public void Every_key_exists_in_both_languages_with_the_same_placeholders()
    {
        var keys = Keys().ToArray();
        Assert.NotEmpty(keys);
        Assert.Equal(keys.Length, keys.Distinct().Count());
        Assert.Equal(keys.Order(StringComparer.Ordinal), NodeAppText.English.Keys.Order(StringComparer.Ordinal));
        Assert.Equal(keys.Order(StringComparer.Ordinal), NodeAppText.SimplifiedChinese.Keys.Order(StringComparer.Ordinal));
        foreach (var key in keys)
        {
            var english = NodeAppText.English[key];
            var chinese = NodeAppText.SimplifiedChinese[key];
            Assert.False(string.IsNullOrWhiteSpace(english), key);
            Assert.False(string.IsNullOrWhiteSpace(chinese), key);
            Assert.Equal(Placeholders(english), Placeholders(chinese));
        }
    }

    [Fact]
    public void Chinese_copy_follows_the_glossary_spacing_and_terms()
    {
        foreach (var (key, text) in NodeAppText.SimplifiedChinese)
        {
            // Spaces between Chinese and Latin letters or digits.
            Assert.DoesNotMatch("[\\u4e00-\\u9fff][A-Za-z0-9{]", text);
            Assert.DoesNotMatch("[A-Za-z0-9}][\\u4e00-\\u9fff]", text);
            // Product and glossary terms that stay in English.
            Assert.DoesNotContain("代理", text);
            Assert.DoesNotContain("令牌", text);
            _ = key;
        }
        Assert.Contains("节点", NodeAppText.SimplifiedChinese[NodeAppText.ForgetBody]);
        Assert.Contains("Agent", NodeAppText.SimplifiedChinese[NodeAppText.PairAccess]);
    }

    [Theory]
    [InlineData("zh-CN", true)]
    [InlineData("zh-Hans", true)]
    [InlineData("zh-Hans-CN", true)]
    [InlineData("zh-Hans-US", true)]
    [InlineData("zh_CN", true)]
    [InlineData("zh-SG", true)]
    [InlineData("zh-TW", false)]
    [InlineData("zh-HK", false)]
    [InlineData("zh-Hant-TW", false)]
    [InlineData("en-US", false)]
    [InlineData("ja-JP", false)]
    public void Language_follows_the_first_preferred_ui_language(string tag, bool chinese)
    {
        Assert.Equal(
            chinese ? NodeAppLanguage.SimplifiedChinese : NodeAppLanguage.English,
            NodeAppStrings.SelectLanguage(null, [tag, "zh-CN"])
        );
    }

    [Fact]
    public void The_override_wins_over_the_os_language()
    {
        Assert.Equal(NodeAppLanguage.SimplifiedChinese, NodeAppStrings.SelectLanguage("zh-CN", ["en-US"]));
        Assert.Equal(NodeAppLanguage.English, NodeAppStrings.SelectLanguage("en", ["zh-CN"]));
        Assert.Equal(NodeAppLanguage.SimplifiedChinese, NodeAppStrings.SelectLanguage(" ", ["zh-CN"]));
        Assert.Equal(NodeAppLanguage.English, NodeAppStrings.SelectLanguage(null, []));
    }

    [Fact]
    public void Formats_values_literally_and_elapsed_times()
    {
        var english = NodeAppStrings.English;
        Assert.Equal(
            "Connected to {node}.example as my-laptop",
            english.Format(NodeAppText.StateConnected, ("host", "{node}.example"), ("node", "my-laptop"))
        );
        Assert.Equal("under 1 min", english.Elapsed(TimeSpan.FromSeconds(59)));
        Assert.Equal("4 min", english.Elapsed(TimeSpan.FromMinutes(4.9)));
        Assert.Equal("1 h 12 min", english.Elapsed(TimeSpan.FromMinutes(72)));
        Assert.Equal("1 小时 12 分钟", NodeAppStrings.SimplifiedChinese.Elapsed(TimeSpan.FromMinutes(72)));
        Assert.Equal("不到 1 分钟", NodeAppStrings.SimplifiedChinese.Elapsed(TimeSpan.Zero));
    }
}
