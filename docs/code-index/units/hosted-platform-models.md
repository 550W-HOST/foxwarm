# Hosted platform models and weekly budgets

Files: `dotnet/Foxwarm/Hosted/Config/PlatformModelCatalog.cs`, `dotnet/Foxwarm/Models/PlatformModels.cs`, `dotnet/Foxwarm/Models/PlatformBudget.cs`, `dotnet/Foxwarm/Hosted/Postgres/PlatformSpend.cs`, `dotnet/Foxwarm/Hosted/Schema/Migrations/1301_platform_spend.sql`, `dotnet/Foxwarm.Tests/Hosted/HostedStartupTests.Platform.cs`, `dotnet/Foxwarm.Tests/Hosted/PlatformModelTests.cs`

A deployment can supply a ready-to-use model catalog to every hosted tenant. File-mode catalogs have no platform entries or budget. The platform catalog, connection settings, rates and credentials are deployment data; tenant model documents (including Setup's raw editor, export and import) contain only the tenant's own declarations and references.

## D-hosted-platform-budget

**User decision (2026-12-09).** New tenants can chat immediately with operator-provided models. The operator sets a weekly USD allowance and charges use at official prices. The tenant runtime enforces this budget. A week is exactly 604,800 elapsed seconds; periods are half-open and anchored at the tenant's UTC creation timestamp. A tenant's own models use its credentials and consume none of this budget.

## Deployment and selection

`PlatformModelCatalog.Read` reads `platformModels.providers` with `HostModels.Parse`, independently of tenant `llm`, root defaults and secret resolution. Each concrete provider needs an absolute `apiKeyFile`, readable and nonempty; no tenant path opens this file. Version 1 accepts OpenAI Responses over HTTP (`openai` or `openai-responses`). Every leaf needs `pricing: {cached,input,output,cacheWrite,cacheWrite12h}` in USD per million tokens. Each configured long-context band must supply these same five rates and `aboveInputTokens`. An absent band means a single tariff; the operator configures the model's actual bands independently of `contextLimit`. [Usage cost](../threads/model-request-and-streaming.md#d-model-usage-cost) owns the calculation. `default` names a catalog key or an unambiguous model ID. `defaultWeeklyBudgetUsd` is required and nonnegative. The catalog has no rate for hosted search calls or cached image-model input; platform models cannot enable native `webSearch` or `imageGeneration`. Tenant models retain their supported services.

The tenant parser starts with independently resolved platform leaves, then resolves the tenant leaves, aliases and virtual routes in the combined namespace. Tenant `default` takes precedence. Platform provider IDs and lookup keys are reserved on save. In pre-existing documents, a colliding definition cannot replace a platform key; noncolliding concrete leaves retain their own connection and prices. Setup returns the colliding names in `models.platformNameCollisions`, keeping the original tenant YAML available for repair. Without a models document the tenant sees only its platform catalog; activation seeds the missing tenant app config. Login and setup-token redemption follow the ordinary hosted path.

## Admission, settlement and persistence

[Platform-provided semantic search](./hosted-vector.md#d-hosted-platform-vector) is a separate deployment service outside model admission and settlement.

`ModelRequestOwner` checks the resolved physical leaf before every request. Session turns, compaction and its planner use the Session request owner; the advisor runs a forked Session turn. Titles, BTW requests and ToolScript one-shots construct request owners using the same captured runtime catalog. A policy refusal skips all platform leaves for the rest of the request and can move immediately to an eligible tenant-owned failover target. A transient Setup list/test probe uses only the submitted tenant connection. Embeddings don't use this catalog.

`PlatformBudget` starts from the fenced tenant's persisted period and spend. A limit edit retires that owner; activation loads the new limit and current spend. A terminal Responses event with usage (`completed`, `failed`, `incomplete`) settles once, even if local output processing subsequently fails. Token normalization and rates use the same `ResponsesCanonicalConverter.BuildUsage` and `ModelUsageCost.Complete` as `usage.cost`. No usage means no debit. The completion time assigns the cost to its week. Concurrent requests already admitted can exceed the allowance.

Settlement updates the runtime's counter under a lock and queues a single writer, without waiting for disk or PostgreSQL on the turn. The writer coalesces costs, serializes batches and reuses the same batch ID for uncertain commits. On failure it retries after one second and then every two seconds until persistence succeeds. A new admission below the budget waits for outstanding writes; ordinary shutdown drains the writer and surfaces a persistence failure. A hard crash can lose costs from requests admitted before the first still-unpersisted completion. No later platform requests are admitted while a write is outstanding. The mechanism never reads the LLM journal or usage ledger.

Migration `1301_platform_spend.sql` is expand-only (reader floor 1). A cluster row per tenant is created alongside the tenant to keep runtime settlement from taking a foreign-key lock on its parent. The runtime cannot read or write the table directly. A tenant-bound function exposes its own counter; the add function checks the lease, adds a batch once, replaces older periods, and ignores stale periods. The operator role can read the table; tenant deletion cascades its single counter.

## API and evidence

Administrator `GET /api/platform-usage` returns `{budgetUsd,spentUsd,periodStart,periodEnd,models}` or 404 without a platform catalog; times are ISO timestamps and each model is `{key,label,contextLimit,pricing}`. The tenant sees the local counter immediately. The [operator](./hosted-operator.md) sees committed spend, with zero for an expired period until the first new settlement.

Source entry points: `Hosted/Config/PlatformModelCatalog.cs`, `Models/PlatformModels.cs`, `Models/PlatformBudget.cs`, `Hosted/Postgres/PlatformSpend.cs`, `Models/ModelRequestOwner.cs` under `dotnet/Foxwarm`. Tests: `PlatformModelTests`, `HostedStartupTests.Platform`, `ClusterSchemaTests`, `OperatorProjectionTests`.
