using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json.Nodes;
using Microsoft.AspNetCore.WebUtilities;
using Xunit;

namespace Foxwarm.Tests.Hosted;

// A process-local HTTPS proxy and disposable trust root let the real accounts
// executable use the production provider URLs without any external traffic.
internal sealed class AccountOAuthProvider : IAsyncDisposable
{
    private readonly TcpListener listener = new(IPAddress.Loopback, 0);
    private readonly X509Certificate2 certificate;
    private readonly CancellationTokenSource stop = new();
    private readonly Task server;
    private readonly Dictionary<string, (string Challenge, string Nonce)> codes = [];

    internal AccountOAuthProvider(string directory)
    {
        using var key = RSA.Create(2048);
        var request = new CertificateRequest("CN=provider.test", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var hosts = new SubjectAlternativeNameBuilder();
        foreach (var name in new[] { "github.com", "api.github.com", "oauth2.googleapis.com" }) hosts.AddDnsName(name);
        request.CertificateExtensions.Add(hosts.Build());
        certificate = request.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-1), DateTimeOffset.UtcNow.AddHours(1));
        Trust = Path.Combine(directory, "provider.pem");
        File.WriteAllText(Trust, certificate.ExportCertificatePem());
        listener.Start();
        Proxy = "http://" + listener.LocalEndpoint;
        server = ServeAsync(stop.Token);
    }

    internal string Trust { get; }
    internal string Proxy { get; }

    internal string Authorize(Uri uri, string code)
    {
        var query = QueryHelpers.ParseQuery(uri.Query);
        var github = uri.Host == "github.com";
        Assert.Equal(github ? "https://github.com/login/oauth/authorize" : "https://accounts.google.com/o/oauth2/v2/auth", uri.GetLeftPart(UriPartial.Path));
        Assert.Equal("S256", query["code_challenge_method"].ToString());
        var nonce = query.TryGetValue("nonce", out var n) ? n.ToString() : "";
        if (!github) Assert.NotEmpty(nonce);
        lock (codes) codes[code] = (query["code_challenge"].ToString(), nonce);
        return new Uri(query["redirect_uri"].ToString()).AbsolutePath + "?code=" + code + "&state=" + query["state"];
    }

    private async Task ServeAsync(CancellationToken token)
    {
        try
        {
            while (true)
            {
                using var tcp = await listener.AcceptTcpClientAsync(token);
                var stream = tcp.GetStream();
                using var proxy = new StreamReader(stream, Encoding.ASCII, leaveOpen: true);
                var connect = await proxy.ReadLineAsync(token);
                Assert.StartsWith("CONNECT ", connect);
                while (await proxy.ReadLineAsync(token) is { Length: > 0 }) { }
                await stream.WriteAsync("HTTP/1.1 200 OK\r\n\r\n"u8.ToArray(), token);
                using var tls = new SslStream(stream);
                await tls.AuthenticateAsServerAsync(new SslServerAuthenticationOptions { ServerCertificate = certificate }, token);
                using var reader = new StreamReader(tls, Encoding.ASCII, leaveOpen: true);
                var request = await reader.ReadLineAsync(token);
                var headers = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
                while (await reader.ReadLineAsync(token) is { Length: > 0 } line)
                {
                    var parts = line.Split(':', 2);
                    headers[parts[0]] = parts[1].Trim();
                }
                JsonObject result;
                if (request == "GET /user HTTP/1.1")
                {
                    Assert.Equal("api.github.com", headers["Host"]);
                    var alice = headers["Authorization"] == "Bearer alice";
                    result = new() { ["login"] = alice ? "Alice" : "Dev", ["id"] = alice ? 123 : 456 };
                }
                else
                {
                    var body = new char[int.Parse(headers["Content-Length"])];
                    Assert.Equal(body.Length, await reader.ReadBlockAsync(body, token));
                    var form = QueryHelpers.ParseQuery(new string(body));
                    var code = form["code"].ToString();
                    (string Challenge, string Nonce) flow;
                    lock (codes) Assert.True(codes.Remove(code, out flow));
                    Assert.Equal(flow.Challenge, WebEncoders.Base64UrlEncode(SHA256.HashData(Encoding.ASCII.GetBytes(form["code_verifier"].ToString()))));
                    Assert.Equal("client-secret", form["client_secret"].ToString());
                    if (flow.Nonce.Length == 0)
                    {
                        Assert.Equal("POST /login/oauth/access_token HTTP/1.1", request);
                        result = new() { ["access_token"] = code };
                    }
                    else
                    {
                        Assert.Equal("POST /token HTTP/1.1", request);
                        var claims = new JsonObject
                        {
                            ["iss"] = "https://accounts.google.com", ["aud"] = "google-client", ["sub"] = "google-person",
                            ["email"] = "Guest@example.test", ["email_verified"] = code != "unverified",
                            ["nonce"] = code == "wrongnonce" ? "wrong" : flow.Nonce,
                            ["exp"] = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeSeconds(),
                        };
                        result = new() { ["id_token"] = "header." + WebEncoders.Base64UrlEncode(Encoding.UTF8.GetBytes(claims.ToJsonString())) + ".signature" };
                    }
                }
                var json = result.ToJsonString();
                await tls.WriteAsync(Encoding.ASCII.GetBytes($"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {json.Length}\r\nConnection: close\r\n\r\n{json}"), token);
            }
        }
        catch (OperationCanceledException) when (token.IsCancellationRequested) { }
    }

    public async ValueTask DisposeAsync()
    {
        stop.Cancel();
        try { await server; }
        finally { listener.Stop(); certificate.Dispose(); stop.Dispose(); }
    }
}
