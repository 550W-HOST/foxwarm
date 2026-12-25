using Foxwarm.Tools;

namespace Foxwarm.Tests;

public sealed class LocalExecPollingTests
{
    [Theory]
    [InlineData(0, 60_000, 250)]
    [InlineData(2_500, 60_000, 250)]
    [InlineData(10_000, 50_000, 1_000)]
    [InlineData(40_000, 20_000, 2_000)]
    // A long pause leaves a poll shortly before the deadline.
    [InlineData(28_000, 2_000, 1_750)]
    [InlineData(29_800, 200, 200)]
    public void Provider_foreground_polls_slow_down(
        double elapsed,
        double remaining,
        double expected
    ) => Assert.Equal(expected, LocalExecManager.ProviderForegroundDelay(elapsed, remaining));

    [Theory]
    [InlineData(0, 5)]
    [InlineData(50_000, 5)]
    [InlineData(100_000, 10)]
    [InlineData(3_600_000, 15)]
    public void Provider_background_polls_slow_down(long age, int seconds) =>
        Assert.Equal(
            TimeSpan.FromSeconds(seconds),
            LocalExecManager.ProviderBackgroundInterval(age)
        );
}
