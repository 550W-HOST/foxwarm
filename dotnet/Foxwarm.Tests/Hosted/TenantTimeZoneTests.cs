using System.Net;
using System.Net.Http.Json;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;
using Xunit;

namespace Foxwarm.Tests.Hosted;

[Trait("Backend", "postgres")]
[Collection("Process console")]
public sealed class TenantTimeZoneTests
{
    private const string Settings = "api/webui/settings";

    private static async Task<JsonObject> Save(HttpClient client, object body)
    {
        var response = await client.PostAsJsonAsync(Settings, body);
        Assert.True(response.IsSuccessStatusCode, await response.Content.ReadAsStringAsync());
        return (await response.Content.ReadFromJsonAsync<JsonObject>())!;
    }

    private static async Task<string> Zone(HttpClient client) =>
        (await client.GetFromJsonAsync<JsonObject>(Settings))!["settings"]!["timeZone"]!.GetValue<string>();

    [Fact]
    public async Task First_choice_and_later_changes_are_isolated_and_survive_takeover()
    {
        var local = TimeZoneInfo.Local;
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var west = await harness.StartAsync("west");
        await harness.InstallModelsAsync(west);
        await Save(west.Client, new { mode = "full", initialTimeZone = "America/New_York" });
        var western = west.Main.Sessions;
        var instant = DateTimeOffset.Parse("2026-01-01T02:00:00Z");
        western.SessionNameClock = () => instant;
        await using (var east = await harness.StartAsync("east"))
        {
            Assert.Equal("UTC", await Zone(east.Client));
            await harness.InstallModelsAsync(east);
            var receipt = await Save(east.Client, new { mode = "simple", initialTimeZone = "Asia/Shanghai" });
            Assert.Equal("main", receipt["firstSessionId"]!.GetValue<string>());
            Assert.Equal("Asia/Shanghai", await Zone(east.Client));
            var eastern = east.Main.Sessions;
            eastern.SessionNameClock = () => instant;
            Assert.StartsWith("0101_", eastern.GenerateSessionId());
            Assert.StartsWith("1231_", western.GenerateSessionId());
            var opening = (await eastern.GetExistingAsync("main"))!.History().First().ToJsonString();
            Assert.Contains("+0800", opening.Replace("\\u002B", "+"));
            await Save(east.Client, new { mode = "full", initialTimeZone = "Europe/London" });
            Assert.Equal("Asia/Shanghai", await Zone(east.Client));
            foreach (var id in new[] { "Pacific Standard Time", "localtime", "posix/UTC", "Asia/shanghai", "../UTC", "-03:00", "Mars/Test" })
                Assert.Equal(HttpStatusCode.BadRequest,
                    (await east.Client.PostAsJsonAsync(Settings, new { timeZone = id })).StatusCode);
            Assert.Equal("Asia/Shanghai", await Zone(east.Client));
            await Save(east.Client, new { timeZone = "Pacific/Honolulu" });
            Assert.StartsWith("1231_", eastern.GenerateSessionId());
            Assert.Equal("America/New_York", western.Clock.Zone.Id);
            Assert.Same(local, TimeZoneInfo.Local);
            await Save(east.Client, new { instanceName = "East" });
            await Save(east.Client, new { mode = "simple" });
            Assert.Equal(opening, (await eastern.GetExistingAsync("main"))!.History().First().ToJsonString());
        }
        await using var restarted = await harness.StartAsync("east");
        Assert.Equal("Pacific/Honolulu", await Zone(restarted.Client));
    }

    [Fact]
    public async Task Missing_or_unknown_initial_hints_leave_the_runtime_on_UTC()
    {
        await using var harness = await HostedRuntimeHarness.CreateAsync();
        await using var runtime = await harness.StartAsync("existing");
        await Save(runtime.Client, new { mode = "full", initialTimeZone = "Asia/Shanghai" });
        Assert.Equal("UTC", await Zone(runtime.Client));
        await using var fresh = await harness.StartAsync("fresh");
        await harness.InstallModelsAsync(fresh);
        await Save(fresh.Client, new { mode = "full", initialTimeZone = "Mars/Test" });
        Assert.Equal("UTC", await Zone(fresh.Client));
    }
}
