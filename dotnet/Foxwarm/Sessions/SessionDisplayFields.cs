using System.Text.Json.Nodes;
using static Foxwarm.Sessions.SessionDisplayFields.Source;
using static Foxwarm.Sessions.SessionDisplayFields.Kind;
using static Foxwarm.Sessions.SessionDisplayFields.Visibility;
using static Foxwarm.Sessions.SessionDisplayFields.History;

namespace Foxwarm.Sessions;

// Only bounded scalar values cross the owner lock. Never retain the authority or a parented node.
internal static class SessionDisplayFields
{
    internal enum Source { Main, Envelope, Meta }
    internal enum Kind { Text, Flag, Number, ZeroDefault }
    internal enum Visibility { Private, Scoped, NativeOnly }
    internal enum History { Snapshot, Owner, Omit, ModelPolicy }

    internal sealed record Field(
        string Key,
        Source From,
        Kind Type,
        bool InSignature,
        Visibility Access = Private,
        History Refresh = Snapshot,
        bool OmitLocalNull = false,
        bool OmitDtoNull = false
    )
    {
        internal JsonNode? Read(JsonNode? value, bool catalog) => Type switch
        {
            Text => SessionCatalog.Text(value),
            Flag => SessionCatalog.Flag(value),
            Number => catalog ? SessionCatalog.Number(value) : SessionWait.Number(value),
            ZeroDefault => (catalog ? SessionCatalog.Number(value) : SessionWait.Number(value)) ?? 0,
            _ => throw new InvalidOperationException(),
        };
    }

    // Main changes are already published by the catalog. ModelPolicy keys are emitted by
    // SessionModelSettings after canonicalization, not copied verbatim into the DTO.
    internal static readonly Field[] All =
    [
        new("parentSessionId", Main, Text, false),
        new("displayName", Main, Text, false, Scoped),
        new("effort", Envelope, Text, true, Scoped, OmitLocalNull: true),
        new("childModelDefault", Envelope, Text, true, Scoped, ModelPolicy),
        new("childEffortDefault", Envelope, Text, true, Scoped, ModelPolicy, OmitLocalNull: true),
        new("compactPrewarm", Envelope, Text, true, NativeOnly, Owner, OmitLocalNull: true),
        new("archived", Main, Flag, false, Scoped, Owner),
        new("pinned", Main, Flag, false, Private, Omit),
        new("compactThresholdTokens", Envelope, Number, true, Private, ModelPolicy),
        new("lastMessageTime", Meta, ZeroDefault, true, Private, Omit),
        new(SessionTurnResult.Field, Meta, Number, true, Scoped, Omit, OmitDtoNull: true),
    ];

    internal static readonly Field[] Root = All.Where(f => f.From != Meta).ToArray();
    internal static readonly Field[] Nested = All.Where(f => f.From == Meta).ToArray();

    // History replaces Chat's Session record. Include the current catalog stamp and live
    // policy/activity along with the snapshot. Member requests further remove the ancestry chain.
    private static readonly (string Key, Visibility Access)[] OwnerDerived =
    [
        ("brief", Scoped),
        ("textRedaction", Scoped),
        ("childPolicyChain", Scoped),
        ("runningExecs", Private),
        ("effectiveCompactPrewarm", NativeOnly),
        ("asyncCompact", NativeOnly),
    ];

    internal static JsonObject Capture(JsonObject envelope, JsonNode? meta, bool catalog)
    {
        var values = new JsonObject();
        foreach (var field in All)
            values[field.Key] = field.Read((field.From == Meta ? meta : envelope)?[field.Key], catalog);
        return values;
    }

    // The caller owns this fresh AuthorityMetadata capture until publication.
    internal static void OverlayMain(JsonObject values, JsonObject main)
    {
        foreach (var field in Root)
            if (field.From == Main)
                values[field.Key] = field.Read(main[field.Key], catalog: true);
    }

    internal static void WriteLocal(JsonObject values, JsonObject row)
    {
        foreach (var field in All)
        {
            // The local row starts with its parent; remaining Main fields arrive with OverlayMain.
            if (field.From == Main && field.Key != "parentSessionId")
                continue;
            var value = values[field.Key];
            if (value is not null || !field.OmitLocalNull)
                (field.From == Meta ? row["meta"]! : row)[field.Key] = value?.DeepClone();
        }
    }

    internal static void WriteDto(JsonObject values, JsonObject dto)
    {
        foreach (var field in All)
            if (field.Refresh != ModelPolicy && (!field.OmitDtoNull || values[field.Key] is not null))
                SessionCatalog.Copy(values, dto, field.Key);
    }

    internal static void WriteSnapshot(SessionSnapshot snapshot, JsonObject dto)
    {
        foreach (var field in All)
            if (field.Refresh == Snapshot)
            {
                var source = field.From == Meta ? snapshot.Meta : snapshot.AuthorityEnvelope;
                // Snapshot Main labels retain the raw captured value, even before catalog validation.
                dto[field.Key] = field.From == Main
                    ? source[field.Key]?.DeepClone()
                    : field.Read(source[field.Key], catalog: false);
            }
    }

    internal static void OverlayHistory(JsonObject dto, JsonObject owner)
    {
        foreach (var field in All)
            if (field.Refresh == Owner)
                SessionCatalog.Copy(owner, dto, field.Key);
        foreach (var field in OwnerDerived)
            SessionCatalog.Copy(owner, dto, field.Key);
    }

    internal static void CopyScoped(JsonObject source, JsonObject dto, bool external)
    {
        bool Allowed(Visibility access) => access == Scoped || access == NativeOnly && !external;
        foreach (var field in All)
            if (Allowed(field.Access))
                SessionCatalog.Copy(source, dto, field.Key);
        foreach (var field in OwnerDerived)
            if (Allowed(field.Access))
                SessionCatalog.Copy(source, dto, field.Key);
    }
}
