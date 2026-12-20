# Module: WebUI channel

The .NET HTTP/WebSocket surface consumed by the React WebUI. `HttpServer` owns auth/static/prefix composition; these partial route units own DTO validation and delegation to Session/task/image/Code/terminal services.

## Units

- [Shared access identities and scoped WebUI](../units/dotnet-access-identities.md)
- [WebUI channel registration and shared DTO contract](../units/dotnet-webui-core.md)
- [WebUI history, Session list, and bounded replay routes](../units/dotnet-webui-history-list.md)
- [WebUI files, images, and uploads](../units/dotnet-webui-files-images.md)
- [WebUI tasks, relations, and architecture actions](../units/dotnet-webui-tasks-relations.md)
- [Session plan read](../units/session-plan.md#api)
- [WebUI Proposals routes](../units/webui-proposals.md#routes)
- [WebUI Agent, setup, and model configuration routes](../units/dotnet-webui-agents-setup.md)
- [WebUI deletion and terminal routes](../units/dotnet-webui-lifecycle-terminal.md)
- [Managed Main Logs and file diagnostics](../units/dotnet-webui-logs.md)
- [Main-owned artifact publication and reads](../units/dotnet-artifacts.md)
- [WebUI realtime event publisher](../units/dotnet-webui-realtime.md)
- [Live overview feed](../units/live-overview.md)
- [Session sequence projection route](../units/dotnet-session-sequence.md)
- [Structured user question routes](../units/session-questions.md)

## Cross-module contracts

- [.NET WebUI boundary](../threads/dotnet-webui-boundary.md)
- [Session ownership and persistence](../threads/session-ownership-and-persistence.md)
- [Tasks, timers, waits, and notifications](../threads/tasks-timers-and-waits.md)
- [Session sequence view](../threads/session-sequence-view.md)
