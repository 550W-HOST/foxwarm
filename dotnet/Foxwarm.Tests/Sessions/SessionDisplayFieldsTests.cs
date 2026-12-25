using System.Text.Json.Nodes;
using Foxwarm.Channels.WebUi;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

[Trait("Backend", "neutral")]
public sealed class SessionDisplayFieldsTests
{
    [Fact]
    public async Task One_session_keeps_its_declared_fields_across_publication_refresh_and_scoping()
    {
        await using var fixture = await MainToolScriptTests.Fixture.Create();
        var manager = fixture.Manager;
        var owner = await manager.CreateNamedAsync("main", "child", null, null, parentSessionId: fixture.Owner.Id);
        var runtime = new SessionRuntime(manager);
        using var access = new WebUiAccess(runtime, new AccessConfiguration(new JsonObject()));
        var member = new WebUiRequest(access, new("account", "alice", "member", [owner.Id]), "", false, () => true);
        var initial = owner.BuildDto();
        Assert.True(initial.ContainsKey("compactPrewarm"));
        Assert.Null(initial["compactPrewarm"]);
        Assert.False(initial.ContainsKey("lastResultAt"));
        Assert.False(manager.Catalog.Get(owner.Id)!.ContainsKey("compactPrewarm"));

        await manager.RenameAsync(owner.Id, "Catalog title");
        await manager.Catalog.PinAsync(owner.Id, true);
        owner.Entry.WithState(state =>
        {
            var envelope = state.AuthorityEnvelope;
            envelope["displayName"] = "Snapshot title";
            envelope["effort"] = "high";
            envelope["childModelDefault"] = manager.Models.DefaultKey;
            envelope["childEffortDefault"] = "medium";
            envelope["compactThresholdTokens"] = 32000;
            envelope["compactPrewarm"] = "busy";
            state.Meta["lastMessageTime"] = 123;
            state.Meta["lastResultAt"] = 117;
        });
        var snapshot = owner.Entry.Snapshot();
        owner.PublishStateChanged();
        var hot = runtime.Projection(owner.Id)!;
        await owner.Entry.SaveLane.SaveStrictAsync();
        owner.PublishStateChanged();
        var cold = owner.BuildDto(manager.CatalogMetadata(owner.Id)!);
        var dto = owner.BuildDto();
        dto["unregistered"] = "private";
        var scoped = member.Session(dto);
        var acp = (JsonObject)dto.DeepClone();
        acp["runtime"] = "acp";
        var external = member.Session(acp);
        Assert.False(scoped.ContainsKey("unregistered"));
        Assert.False(scoped.ContainsKey("childPolicyChain"));
        Assert.False(scoped.ContainsKey("runningExecs"));
        Assert.False(scoped.ContainsKey("parentSessionId"));
        Assert.False(scoped.ContainsKey("pinned"));
        Assert.False(external.ContainsKey("compactPrewarm"));
        Assert.False(external.ContainsKey("effectiveCompactPrewarm"));
        Assert.False(external.ContainsKey("asyncCompact"));
        Assert.Equal("Catalog title", (string?)dto["displayName"]);
        Assert.True((bool)dto["pinned"]!);
        Assert.Equal(117, SessionWait.Number(dto["lastResultAt"]));

        // Each list-visible value alone must retain a local projection until it matches storage.
        Assert.Null(manager.LocalProjection(owner.Id));
        foreach (var field in SessionDisplayFields.All.Where(f => f.InSignature))
        {
            var original = owner.Entry.WithState(state =>
            {
                var source = field.From == SessionDisplayFields.Source.Meta ? state.Meta : state.AuthorityEnvelope;
                var value = source[field.Key];
                source.Remove(field.Key);
                return value;
            });
            owner.PublishStateChanged();
            Assert.True(manager.LocalProjection(owner.Id) is not null, field.Key);
            owner.Entry.WithState(state =>
            {
                var source = field.From == SessionDisplayFields.Source.Meta ? state.Meta : state.AuthorityEnvelope;
                source[field.Key] = original;
            });
            owner.PublishStateChanged();
            Assert.Null(manager.LocalProjection(owner.Id));
        }

        owner.Entry.WithState(state =>
        {
            state.AuthorityEnvelope["effort"] = "low";
            state.AuthorityEnvelope["compactPrewarm"] = "always";
        });
        await manager.Catalog.ArchiveAsync(owner.Id, true);
        var history = WebUiContract.Session(snapshot, manager.Models, false, false);
        var current = owner.BuildDto();
        SessionDisplayFields.OverlayHistory(history, current);
        foreach (var key in new[] { "runningExecs", "childPolicyChain", "effectiveCompactPrewarm", "asyncCompact" })
            Assert.True(current.ContainsKey(key) && JsonNode.DeepEquals(current[key], history[key]), key);
        Assert.True((bool)history["archived"]!);
        Assert.Equal("Snapshot title", (string?)history["displayName"]);
        Assert.Equal("high", (string?)history["effort"]);
        Assert.Equal("always", (string?)history["compactPrewarm"]);
        foreach (var field in SessionDisplayFields.All)
        {
            var key = field.Key;
            Assert.True(dto[key] is not null, key);
            Assert.True(hot.ContainsKey(key) && JsonNode.DeepEquals(dto[key], hot[key]), "hot: " + key);
            Assert.True(cold.ContainsKey(key) && JsonNode.DeepEquals(dto[key], cold[key]), "cold: " + key);
            if (field.Access == SessionDisplayFields.Visibility.Private)
                Assert.False(scoped.ContainsKey(key));
            else
                Assert.True(JsonNode.DeepEquals(dto[key], scoped[key]), "member: " + key);
            if (field.Refresh == SessionDisplayFields.History.Omit)
                Assert.False(history.ContainsKey(key));
            else if (key != "displayName")
            {
                var expected = field.Refresh == SessionDisplayFields.History.Owner ? current : dto;
                Assert.True(JsonNode.DeepEquals(expected[key], history[key]), "history: " + key);
            }
        }
    }
}
