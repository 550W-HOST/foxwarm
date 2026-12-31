using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Foxwarm.Secrets;
using Foxwarm.Storage;

namespace Foxwarm.Channels.WebUi;

/// <summary>One encrypted installation document, outside Agent secrets and transfer data.</summary>
internal sealed class WebPushStore(IStateDocument document, InstanceSecrets secrets)
{
    private const string Purpose = "web-push-v1";
    private readonly Lock gate = new();
    private JsonObject? current;
    private bool reported;
    internal sealed class UnreadableException : Exception;
    private bool loaded;

    private static string Seal((byte[] Key, string KeyId) keys, byte[] bytes) =>
        Convert.ToBase64String(EncryptedRecord.Seal(keys.Key, bytes, Encoding.UTF8.GetBytes(keys.KeyId)));

    private static byte[] Open((byte[] Key, string KeyId) keys, string text) =>
        EncryptedRecord.Open(keys.Key, Convert.FromBase64String(text), Encoding.UTF8.GetBytes(keys.KeyId));

    internal static string Rotate(string text, InstanceKeys old, InstanceKeys next) =>
        Seal((next.Derive(Purpose), next.KeyId), Open((old.Derive(Purpose), old.KeyId), text));

    // Readers may keep the snapshot across awaits. Writers mutate only a new copy.
    internal JsonObject? Read()
    {
        lock (gate)
        {
            if (!loaded && document.ReadText() is { } text)
            {
                // A locked key ring or database error is not permission to discard data.
                var keys = secrets.DeriveKey(Purpose);
                try { current = JsonNode.Parse(Open(keys, text))!.AsObject(); }
                catch (Exception error) when (error is CryptographicException or FormatException or InvalidDataException)
                {
                    if (!reported) MainLog.Diagnostic("Cannot decrypt Web Push settings. Restore the original instance key or reset push in Notifications.", failure: true);
                    reported = true;
                    throw new UnreadableException();
                }
            }
            loaded = true;
            return current;
        }
    }

    internal bool ResetUnreadable()
    {
        lock (gate)
        {
            try { Read(); return false; }
            catch (UnreadableException)
            {
                Save(WebPushSender.GenerateKeys());
                reported = false;
                return true;
            }
        }
    }

    internal JsonObject Prepare()
    {
        lock (gate)
        {
            if (Read() is { } value) return value;
            return Save(WebPushSender.GenerateKeys());
        }
    }

    internal bool Change(Func<JsonObject, bool> change)
    {
        lock (gate)
        {
            if (Read()?.DeepClone() is not JsonObject next || !change(next)) return false;
            Save(next);
            return true;
        }
    }

    private JsonObject Save(JsonObject next)
    {
        var text = Seal(secrets.DeriveKey(Purpose), Encoding.UTF8.GetBytes(next.ToJsonString()));
        try { document.ReplaceText(text); }
        catch { loaded = false; current = null; throw; }
        return current = next;
    }
}
