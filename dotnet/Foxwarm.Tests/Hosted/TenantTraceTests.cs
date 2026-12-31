using Foxwarm.Hosted.Runtimes;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Foxwarm.Tests.Hosted;

public sealed class TenantTraceTests
{
    [Fact]
    public async Task Bodyless_responses_keep_status_and_trace_after_tenant_disposal()
    {
        await using var front = await TenantFront.StartAsync();
        var server = front.Server("alpha.test");
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.Services.AddSingleton<IServer>(server);
        builder.Services.AddSingleton<IHostLifetime, HostControlledLifetime>();
        await using var app = builder.Build();
        app.Use(HttpRequestTrace.InvokeAsync);
        app.UseRouting();
        app.MapGet("/body", (HttpContext context) =>
        {
            context.Response.Headers.Append("Server-Timing", "app;dur=7");
            return "body";
        });
        app.MapGet("/empty204", () => Results.NoContent());
        app.MapGet("/empty401", () => Results.StatusCode(401));
        app.MapGet("/empty303", () => Results.StatusCode(303));
        await app.StartAsync();
        using var client = front.Client("alpha.test");
        foreach (var (path, status) in new[] { ("body", 200), ("empty204", 204), ("empty401", 401), ("empty303", 303), ("unknown", 404) })
        {
            using var response = await client.GetAsync(path);
            Assert.Equal(status, (int)response.StatusCode);
            Assert.Single(response.Headers.GetValues("X-Foxwarm-Trace-Id"));
            var timing = string.Join(",", response.Headers.GetValues("Server-Timing"));
            Assert.Contains("server;dur=", timing);
            if (path == "body") Assert.Contains("app;dur=7", timing);
        }
    }
}
