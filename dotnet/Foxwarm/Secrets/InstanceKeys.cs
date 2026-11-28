using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Sessions;

namespace Foxwarm.Secrets;

/// <summary>
/// Where the installation master key is kept. A key is created at most once: once it
/// exists it is always read back, and a malformed or unreadable key is an error, never a
/// reason to create another. The file implementation is <see cref="FileKeyRing"/>.
/// </summary>
internal interface IKeyRing
{
    /// <summary>Where the key lives, for diagnostics only.</summary>
    string Locator { get; }

    bool Exists { get; }

    InstanceKeys OpenOrCreate();
}

/// <summary>The key file <c>keys/secrets.key</c> beside <c>state/</c>.</summary>
internal sealed class FileKeyRing(string path) : IKeyRing
{
    public string Locator { get; } = Path.GetFullPath(path);

    public bool Exists => File.Exists(Locator);

    public InstanceKeys OpenOrCreate() => InstanceKeys.OpenOrCreate(Locator);
}

// One installation master key outside state/. Features never use it directly: each
// derives an independent key from its purpose label, so a new consumer cannot weaken
// an existing one and copies of state/ alone do not carry decryptable secrets.
internal sealed class InstanceKeys
{
    internal const string SecretStorePurpose = "secret-store";

    // Reserved for model text-redaction placeholders (HMAC), owned by that feature.
    internal const string TextRedactionPlaceholderPurpose = "text-redaction-placeholder";

    // Encryption and record-key hashing of the text-redaction store (64 bytes, split).
    internal const string TextRedactionStorePurpose = "text-redaction-store";

    private readonly byte[] master;
    private byte[]? redactionIdentity;

    internal InstanceKeys WithRedactionIdentity(byte[] identity) =>
        new(FilePath, KeyId, master) { redactionIdentity = identity };

    internal byte[] ImportFingerprint => importFingerprint ?? Derive("hosted-import-identity");
    private byte[]? importFingerprint;

    internal byte[]? WrappedRedactionIdentity { get; private set; }

    internal string KeyId { get; }
    internal string FilePath { get; }

    private InstanceKeys(string path, string keyId, byte[] master)
    {
        FilePath = path;
        KeyId = keyId;
        this.master = master;
    }

    internal const int KeyBytes = 32;

    /// <summary>
    /// Keys from a master key held elsewhere (a hosted tenant's data key). Every purpose derives
    /// exactly as from the key file with the same key.
    /// </summary>
    internal static InstanceKeys FromKey(string keyId, ReadOnlySpan<byte> key, string locator)
    {
        ArgumentException.ThrowIfNullOrEmpty(keyId);
        if (key.Length != KeyBytes)
            throw new InvalidDataException("Instance key must be 32 bytes.");
        return new InstanceKeys(locator, keyId, key.ToArray());
    }

    /// <summary>A new key ID in the key file's format (16 hex digits).</summary>
    internal static string NewKeyId() => Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8));

    /// <summary>
    /// A copy of the master key, only for wrapping it under a key-encryption key. Features
    /// derive their keys with <see cref="Derive"/>.
    /// </summary>
    internal byte[] ExportForWrapping() => (byte[])master.Clone();

    internal static string DefaultPath(string dataRoot) =>
        Path.Combine(Path.GetFullPath(dataRoot), "keys", "secrets.key");

    // Creates the key once (owner-only), then always reads the published file. A
    // malformed or unreadable file is an error, never a reason to generate another key.
    internal static InstanceKeys OpenOrCreate(string path)
    {
        path = Path.GetFullPath(path);
        if (!File.Exists(path))
            Create(path);
        return Read(path);
    }

    internal byte[] Derive(string purpose, int length = 32)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(purpose);
        if (purpose == TextRedactionPlaceholderPurpose && length == 32 && redactionIdentity is not null)
            return redactionIdentity[..32];
        var derived = HKDF.DeriveKey(
            HashAlgorithmName.SHA256,
            master,
            length,
            salt: null,
            info: Encoding.UTF8.GetBytes("foxwarm/" + purpose + "/v1")
        );
        if (purpose == TextRedactionStorePurpose && length == 64 && redactionIdentity is not null)
            redactionIdentity.AsSpan(32).CopyTo(derived.AsSpan(32));
        return derived;
    }

    internal static InstanceKeys Read(string path)
    {
        JsonObject document;
        try
        {
            document =
                JsonNode.Parse(File.ReadAllText(path, Encoding.UTF8)) as JsonObject
                ?? throw new InvalidDataException("Instance key file is malformed.");
        }
        catch (System.Text.Json.JsonException error)
        {
            throw new InvalidDataException("Instance key file is malformed.", error);
        }
        var version = SessionWait.Number(document["version"]);
        if (version is not (1 or 2))
            throw new InvalidDataException("Instance key file has an unsupported version.");
        var keyId = SessionWait.Text(document["keyId"]);
        var encoded = SessionWait.Text(document["key"]);
        byte[] key;
        try
        {
            key = Convert.FromBase64String(encoded ?? "");
        }
        catch (FormatException error)
        {
            throw new InvalidDataException("Instance key file is malformed.", error);
        }
        if (string.IsNullOrEmpty(keyId) || key.Length != 32)
            throw new InvalidDataException("Instance key file is malformed.");
        var keys = new InstanceKeys(path, keyId, key);
        if (version == 2)
        {
            try
            {
                var wrapped = Convert.FromBase64String(SessionWait.Text(document[RedactionContinuity.MetaKey]) ?? throw new InvalidDataException("The key file is missing its redaction continuity record."));
                keys = RedactionContinuity.Apply(keys, wrapped);
                keys.WrappedRedactionIdentity = wrapped;
                if (document["importFingerprint"] is JsonNode field)
                {
                    var fingerprint = Convert.FromBase64String(field.GetValue<string>());
                    if (fingerprint.Length != 32) throw new InvalidDataException("Invalid installation import fingerprint.");
                    keys.importFingerprint = fingerprint;
                }
            }
            catch (Exception error) when (error is FormatException or CryptographicException or InvalidOperationException)
            {
                throw new InvalidDataException("The redaction continuity keys could not be opened.", error);
            }
        }
        return keys;
    }

    internal static InstanceKeys CreateStandalone(string path, InstanceKeys? redactionSource, byte[]? importFingerprint)
    {
        Create(path, redactionSource, importFingerprint, allowExisting: false);
        return Read(path);
    }

    private static void Create(string path, InstanceKeys? redactionSource = null, byte[]? importFingerprint = null, bool allowExisting = true)
    {
        var directory = Path.GetDirectoryName(path)!;
        if (OperatingSystem.IsWindows())
            Directory.CreateDirectory(directory);
        else
            Directory.CreateDirectory(
                directory,
                UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute
            );
        var keyId = NewKeyId();
        var master = RandomNumberGenerator.GetBytes(KeyBytes);
        var document = new JsonObject
        {
            ["version"] = redactionSource == null ? 1 : 2,
            ["keyId"] = keyId,
            ["key"] = Convert.ToBase64String(master),
        };
        if (redactionSource != null)
            document[RedactionContinuity.MetaKey] = Convert.ToBase64String(RedactionContinuity.Wrap(redactionSource, new InstanceKeys(path, keyId, master)));
        if (redactionSource != null) document["importFingerprint"] = Convert.ToBase64String(importFingerprint ?? redactionSource.ImportFingerprint);
        var temporary = Path.Combine(
            directory,
            "." + Path.GetFileName(path) + "." + Guid.NewGuid().ToString("N") + ".tmp"
        );
        try
        {
            var options = new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                Share = FileShare.None,
            };
            if (!OperatingSystem.IsWindows())
                options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using (var stream = new FileStream(temporary, options))
            {
                stream.Write(new UTF8Encoding(false).GetBytes(document.ToJsonText() + "\n"));
                stream.Flush(true);
            }
            try
            {
                // No overwrite: a concurrent first start keeps whichever key was published first.
                File.Move(temporary, path, overwrite: false);
            }
            catch (IOException) when (allowExisting && File.Exists(path)) { }
            DirectorySync.Sync(directory);
        }
        finally
        {
            if (File.Exists(temporary))
                File.Delete(temporary);
        }
    }
}
