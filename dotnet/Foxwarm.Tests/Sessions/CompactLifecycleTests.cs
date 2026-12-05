using System.Text.Json.Nodes;
using Foxwarm.Models;
using Foxwarm.Sessions;

namespace Foxwarm.Tests;

public sealed partial class CompactLifecycleTests
{
    private sealed class CompactFixture : IAsyncDisposable
    {
        private readonly TempDirectory temp = new();
        private readonly HttpClient http;
        private readonly SessionManager authorization;
        internal readonly PersistentSessionAuthorityStore Store;
        internal readonly SessionOwner Owner;
        internal readonly PlannerProbe Planner = new();
        internal AtomicJsonWriteStage? FailingStage;

        private CompactFixture()
        {
            var data = Path.Combine(temp.Path, "data");
            var work = Path.Combine(temp.Path, "work");
            Directory.CreateDirectory(work);
            Store = new PersistentSessionAuthorityStore(
                data,
                "s",
                authorityStageHook: stage =>
                {
                    if (stage == FailingStage)
                        throw new IOException("Injected authority write failure.");
                }
            );
            http = new HttpClient(Planner);
            var options = new ResponsesClientOptions(
                new Uri("http://localhost"),
                "wire",
                "a/wire",
                "",
                "",
                713
            );
            var configuration = JsonNode
                .Parse(
                    """{"default":"a","providers":{"a":{"providerType":"openai-responses","baseUrl":"http://localhost","models":["wire"],"contextLimit":20000,"asyncCompact":true}}}"""
                )!
                .AsObject();
            var models = HostModels.Parse(configuration, new JsonObject());
            var skillsPath = Path.Combine(temp.Path, "skills");
            var agents = new AgentCatalog(data, work);
            var memory = new AgentMemory(agents, new Skills(agents, skillsPath));
            Owner = new SessionOwner("s", "main", models) { Archive = Store.Archive };
            var requests = new ModelRequestOwner(
                http,
                options,
                new ModelRouting(),
                images: Store.Images
            );
            authorization = new SessionManager(
                Path.Combine(temp.Path, "authorization"),
                work,
                options,
                models,
                skillsPath
            );
            Owner.Registry = new SessionRegistry(Store, new FakeChatService())
            {
                TriggerOverride = _ => Task.CompletedTask,
            };
            Owner.Registry.Add("s");
            Owner.Compactor = new SessionCompactor(
                Owner,
                authorization,
                Store,
                models,
                options,
                requests,
                memory
            );
        }

        internal static async Task<CompactFixture> CreateAsync()
        {
            var fixture = new CompactFixture();
            await fixture.Owner.Entry.SaveLane.SaveStrictAsync();
            return fixture;
        }

        public async ValueTask DisposeAsync()
        {
            if (Owner.Compactor.Active)
                await Owner.Compactor.StopAsync();
            await Owner.DrainAsync();
            await authorization.DisposeAsync();
            http.Dispose();
            temp.Dispose();
        }
    }

    private sealed class PlannerProbe : HttpMessageHandler
    {
        internal int Requests;

        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request,
            CancellationToken cancellationToken
        )
        {
            Interlocked.Increment(ref Requests);
            throw new InvalidOperationException("Pruning should not need a planner request.");
        }
    }
}
