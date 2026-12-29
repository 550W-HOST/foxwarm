using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;

namespace Foxwarm.Tests;

public sealed class SecretStoreTests
{
    [Fact]
    public void Encrypted_store_reopens_and_refuses_to_replace_an_unavailable_key()
    {
        using var temp = new TempDirectory();
        const string value = "sk-synthetic-store-value-0123";
        using var first = new InstanceSecrets(temp.Path);
        first.Store.Set("test-key", value);
        var stored = File.ReadAllText(first.Store.FilePath);
        Assert.DoesNotContain(value, stored);
        Assert.DoesNotContain(Convert.ToBase64String(Encoding.UTF8.GetBytes(value)), stored);
        if (!OperatingSystem.IsWindows())
        {
            const UnixFileMode ownerOnly = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            Assert.Equal(ownerOnly, File.GetUnixFileMode(first.KeyPath));
            Assert.Equal(ownerOnly, File.GetUnixFileMode(first.Store.FilePath));
        }
        var originalKey = File.ReadAllBytes(first.KeyPath);
        File.Delete(first.KeyPath);
        using var reopened = new InstanceSecrets(temp.Path);
        Assert.Throws<SecretStoreLockedException>(() => reopened.Lookup("test-key"));
        Assert.Throws<SecretStoreLockedException>(() => reopened.Store.Set("test-key", "replacement"));
        Assert.False(File.Exists(first.KeyPath));
        Assert.Equal(stored, File.ReadAllText(first.Store.FilePath));
        File.WriteAllBytes(first.KeyPath, originalKey);
        Assert.Equal(value, reopened.Lookup("test-key"));
    }

    [Theory]
    [InlineData("first line\r\nsecond line\r\n", "first line\nsecond line")]
    [InlineData("\nfirst line\n\nsecond line\n\n", "first line\n\nsecond line")]
    [InlineData("sk-synthetic-token\n", "sk-synthetic-token")]
    public void Values_keep_inner_line_breaks_as_LF(string entered, string expected)
    {
        using var temp = new TempDirectory();
        using var secrets = new InstanceSecrets(temp.Path);
        secrets.Store.Set("set-key", entered);
        secrets.Store.Create("created-key", entered, null, "main");
        using var reopened = new InstanceSecrets(temp.Path);
        Assert.Equal(expected, reopened.Lookup("set-key"));
        Assert.Equal(expected, reopened.Lookup("created-key"));
        Assert.Throws<InvalidDataException>(() => secrets.Store.Set("empty-key", "\r\n"));
    }

    [Theory]
    [InlineData("'sk-synthetic-literal-0123'")]
    [InlineData("sk-synthetic-literal-0123")]
    public void Credential_move_changes_only_the_named_YAML_scalar(string scalar)
    {
        const string reference = "${secret:moved-key}";
        var yaml = $"# é 🦊\r\nproviders:\r\n  p: {{apiKey: {scalar}, models: [a]}} # keep\r\n";
        var locations = SecretLiteralMove.Parse(JsonNode.Parse(
            """[{"target":"models","path":["providers","p","apiKey"]}]"""
        ));
        var literal = SecretLiteralMove.ReadYaml(yaml, locations, SecretSinks.Models, "models config");
        Assert.Equal("sk-synthetic-literal-0123", literal);
        Assert.Equal(
            yaml.Replace(scalar, "\"" + reference + "\"", StringComparison.Ordinal),
            SecretLiteralMove.RewriteYaml(yaml, locations, literal, reference, "models config")
        );
        Assert.Throws<InvalidDataException>(() => SecretLiteralMove.ReadYaml(
            yaml.Replace(scalar, "&credential " + scalar, StringComparison.Ordinal),
            locations, SecretSinks.Models, "models config"
        ));
    }
}
