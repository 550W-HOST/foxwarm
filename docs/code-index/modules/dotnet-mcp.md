# Module: MCP

The .NET MCP boundary owns ordinary inbound external contexts, explicit Session notifications/replies, and configured outbound SDK connections. Concrete external authorization and real Session/CLI services back the inbound catalog; outbound tools also contribute to ordinary internal unified discovery. MCP does not replace Session ownership or persistence.

## Units

- [Exact-run internal runtime MCP bridge](../units/session-claude-runtime.md)
- [Ordinary inbound MCP](../units/dotnet-inbound-mcp.md)
- [Session notifications and explicit text channels](../units/dotnet-mcp-notifications.md)
- [Outbound MCP client](../units/mcp.md)
- [Instance-shared outbound OAuth](../units/dotnet-mcp-oauth.md)

**Inbound skill grants.** `foxwarm_call` exposes `run_skill`, `continue_script`, and `get_toolscript_run` for grants, with matching inbound `ctl` commands. Start and continuation require authenticated exact grant membership and an allow decision. Continuation and retrieval are bound to the same MCP context, whose release ends active delegated work. A missing run and a run owned by another context produce the same rejection. Clients can poll by run ID; an active notification receiver can also learn when a detached segment settles. See [the inbound adapter](../units/dotnet-inbound-mcp.md).

## Cross-module contract

Tool resolution and authorization remain canonical in [Tools, permissions, and exec](../threads/tools-permissions-and-exec.md); this module supplies both the client side and the separately authorized external-context entry.
