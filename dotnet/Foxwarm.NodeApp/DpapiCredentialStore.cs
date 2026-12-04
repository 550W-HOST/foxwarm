using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.CliNode;
using Foxwarm.Tools;

namespace Foxwarm.NodeApp;

// The Windows credential store (design 2.2): the JSON {baseUrl, nodeId, authToken, pairedAt}
// protected with DPAPI for the current user and a fixed app entropy, in credential.bin,
// written by atomic replace. No prompts; useless when copied off the machine or out of a
// backup. It doesn't isolate other processes of the same user (nothing user-mode does).
internal sealed unsafe class DpapiCredentialStore(string path) : INodeCredentialStore
{
    private const uint UiForbidden = 0x1;
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("Foxwarm Node credential v1");

    internal string Path { get; } = path;

    public Task<NodeCredential?> Load()
    {
        if (!File.Exists(Path))
            return Task.FromResult<NodeCredential?>(null);
        var json = Encoding.UTF8.GetString(Unprotect(File.ReadAllBytes(Path)));
        if (
            JsonNode.Parse(json) is not JsonObject stored
            || Text(stored, "nodeId") is not { Length: > 0 } nodeId
            || Text(stored, "authToken") is not { Length: > 0 } token
        )
            return Task.FromResult<NodeCredential?>(null);
        return Task.FromResult<NodeCredential?>(
            new NodeCredential(nodeId, token)
            {
                BaseUrl = Text(stored, "baseUrl"),
                PairedAt = stored["pairedAt"] is JsonValue paired && paired.TryGetValue<long>(out var at) ? at : null,
            }
        );
    }

    public Task Save(NodeCredential credential)
    {
        var content = new JsonObject
        {
            ["baseUrl"] = credential.BaseUrl,
            ["nodeId"] = credential.NodeId,
            ["authToken"] = credential.AuthToken,
            ["pairedAt"] = credential.PairedAt ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
        };
        var protectedBytes = Protect(Encoding.UTF8.GetBytes(content.ToJsonString()));
        var full = System.IO.Path.GetFullPath(Path);
        Directory.CreateDirectory(System.IO.Path.GetDirectoryName(full)!);
        var temporary = full + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllBytes(temporary, protectedBytes);
            AtomicFileReplace.Replace(temporary, full);
        }
        finally
        {
            File.Delete(temporary);
        }
        return Task.CompletedTask;
    }

    public Task Delete()
    {
        File.Delete(Path);
        return Task.CompletedTask;
    }

    private static byte[] Protect(byte[] data) => Transform(data, protect: true);

    private static byte[] Unprotect(byte[] data) => Transform(data, protect: false);

    private static byte[] Transform(byte[] data, bool protect)
    {
        fixed (byte* input = data)
        fixed (byte* entropy = Entropy)
        {
            var source = new Blob { Size = (uint)data.Length, Data = input };
            var salt = new Blob { Size = (uint)Entropy.Length, Data = entropy };
            Blob output;
            var done = protect
                ? CryptProtectData(&source, null, &salt, 0, 0, UiForbidden, &output)
                : CryptUnprotectData(&source, null, &salt, 0, 0, UiForbidden, &output);
            if (!done)
                throw new Win32Exception(Marshal.GetLastPInvokeError());
            try
            {
                return new ReadOnlySpan<byte>(output.Data, (int)output.Size).ToArray();
            }
            finally
            {
                LocalFree((nint)output.Data);
            }
        }
    }

    private static string? Text(JsonObject source, string key) =>
        source[key] is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    [StructLayout(LayoutKind.Sequential)]
    private struct Blob
    {
        public uint Size;
        public byte* Data;
    }

    [DllImport("crypt32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptProtectData(Blob* input, string? description, Blob* entropy, nint reserved, nint prompt, uint flags, Blob* output);

    [DllImport("crypt32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CryptUnprotectData(Blob* input, nint* description, Blob* entropy, nint reserved, nint prompt, uint flags, Blob* output);

    [DllImport("kernel32.dll")]
    private static extern nint LocalFree(nint memory);
}
