using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class WindowsArgvTests
{
    [Theory]
    [InlineData("", "\"\"")]
    [InlineData("a b", "\"a b\"")]
    [InlineData("a\"b", "\"a\\\"b\"")]
    [InlineData("a\\\"b", "\"a\\\\\\\"b\"")]
    [InlineData("C:\\a b\\", "\"C:\\a b\\\\\"")]
    public void Windows_argv_quoting_preserves_quotes_and_backslashes(string argument, string encoded) =>
        Assert.Equal(encoded, ExecNative.QuoteWindowsArgument(argument));
}
