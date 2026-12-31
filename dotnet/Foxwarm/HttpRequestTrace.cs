using System.Diagnostics;
using Foxwarm.Channels.WebUi;
using Microsoft.AspNetCore.Http.Features;

namespace Foxwarm;

// Only fixed operation names and elapsed times cross the response boundary. In particular,
// never put request targets (which can carry credentials) or identity data in these fields.
internal sealed class HttpRequestTrace
{
    internal sealed record Identity(string Id);
    internal const string MeshHeader = "Foxwarm-Mesh-Trace";
    private const string TraceHeader = "X-Foxwarm-Trace-Id";
    private const int SlowMilliseconds = 1000;
    private readonly long start = Stopwatch.GetTimestamp();
    private readonly Dictionary<string, double> durations = new();
    private static readonly AsyncLocal<HttpRequestTrace?> current = new();
    private long resultStart;
    private bool proxy;

    internal static void MarkProxy()
    {
        if (current.Value is { } trace) trace.proxy = true;
    }

    internal static void Routed()
    {
        if (current.Value is { } trace)
            trace.durations["routing"] = Stopwatch.GetElapsedTime(trace.start).TotalMilliseconds;
    }

    internal static IResult Json(IResult result)
    {
        if (current.Value is { } trace)
            trace.resultStart = Stopwatch.GetTimestamp();
        return result;
    }

    internal static Measurement Measure(string name) => new(current.Value, name);

    internal readonly struct Measurement(HttpRequestTrace? trace, string name) : IDisposable
    {
        private readonly long started = trace is null ? 0 : Stopwatch.GetTimestamp();

        public void Dispose()
        {
            if (trace is not null)
                trace.Record(name, started);
        }
    }

    private void Record(string name, long started)
    {
        var ms = Stopwatch.GetElapsedTime(started).TotalMilliseconds;
        lock (durations)
            durations[name] = durations.GetValueOrDefault(name) + ms;
    }

    private string Timing(double elapsed, bool detail, bool front = false)
    {
        var total = (front ? "front" : "server") + FormattableString.Invariant($";dur={elapsed:F1}");
        if (!detail) return total;
        if (resultStart != 0)
            total += FormattableString.Invariant($", write;dur={Stopwatch.GetElapsedTime(resultStart).TotalMilliseconds:F1}");
        lock (durations)
            return total + string.Concat(durations.Select(pair =>
                FormattableString.Invariant($", {pair.Key};dur={pair.Value:F1}")));
    }

    internal static Task InvokeAsync(HttpContext context, RequestDelegate next) => RunAsync(context, next, false);

    internal static Task FrontAsync(HttpContext context, RequestDelegate next) => RunAsync(context, next, true);

    private static async Task RunAsync(HttpContext context, RequestDelegate next, bool front)
    {
        var trace = new HttpRequestTrace();
        var features = context.Features;
        var id = Activity.Current?.TraceId ?? default;
        var traceId = features.Get<Identity>()?.Id ?? (id == default ? ActivityTraceId.CreateRandom() : id).ToHexString();
        features.Set(new Identity(traceId));
        var response = context.Response;
        // A bodyless tenant response starts on the front after the tenant HttpContext
        // has been disposed. Only the transport and the request features survive.
        var transport = features.GetRequiredFeature<IHttpResponseFeature>();
        response.OnStarting(() =>
        {
            var headers = transport.Headers;
            headers[TraceHeader] = traceId;
            var admin = features.Get<BrowserPrincipal>()?.Administrator == true;
            headers.Append("Server-Timing", trace.Timing(Stopwatch.GetElapsedTime(trace.start).TotalMilliseconds, front || admin, front));
            return Task.CompletedTask;
        });
        var bytes = new CountedResponse(context.Features.GetRequiredFeature<IHttpResponseBodyFeature>());
        context.Features.Set<IHttpResponseBodyFeature>(bytes);
        var previous = current.Value;
        current.Value = trace;
        try
        {
            await next(context);
        }
        catch (Exception error) when (!response.HasStarted && !context.RequestAborted.IsCancellationRequested)
        {
            // Kestrel's fallback error response skips OnStarting. Commit the same empty
            // error here so even failures outside the WebUI exception mapper have an ID.
            response.Clear();
            response.StatusCode = error is BadHttpRequestException bad ? bad.StatusCode : 500;
            response.ContentLength = 0;
            Console.Error.WriteLine($"HTTP trace={traceId} failed: {error.GetType().Name}");
            await response.StartAsync();
        }
        finally
        {
            current.Value = previous;
            var elapsed = Stopwatch.GetElapsedTime(trace.start).TotalMilliseconds;
            var route = (context.GetEndpoint() as RouteEndpoint)?.RoutePattern.RawText ?? "unmatched";
            if (elapsed >= SlowMilliseconds && !trace.proxy
                && !context.Request.Path.StartsWithSegments("/node/transfer")
                && response.StatusCode != 101 && !HttpMethods.IsConnect(context.Request.Method)
                && response.ContentType?.StartsWith("text/event-stream", StringComparison.OrdinalIgnoreCase) != true
                && response.ContentType?.StartsWith("application/octet-stream", StringComparison.OrdinalIgnoreCase) != true
                && !response.Headers.ContainsKey("Content-Disposition"))
            {
                Console.Error.WriteLine($"Slow HTTP trace={traceId} {context.Request.Method} {route} status={response.StatusCode} bytes={bytes.Written} disconnected={context.RequestAborted.IsCancellationRequested} {trace.Timing(elapsed, true, front)}");
            }
        }
    }
}
