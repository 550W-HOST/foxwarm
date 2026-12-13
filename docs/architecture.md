# 架构设计

Foxwarm 的 Main server 是 .NET 服务。它接收 WebUI 和外部渠道的消息，交给目标 Session 串行处理；Session 选择模型、调用工具并保存历史。工具可以在 Main server 或已连接的 Node 上运行，执行位置与授权分别判断。入口是 `dotnet/Foxwarm/Program.cs`。

- **Agent**：工作区、长期记忆和默认设置。`agent.inherit` 表示记忆继承关系。
- **Session**：一个 Agent 下的会话，可独立选择模型和 Node。更改长期指令后，已有 Session 会在快照刷新时采用新内容，详见[会话管理](session-management.md)。
- **Skill**：由 `SKILL.md` 及其资源构成的可复用工作流。模型先看到经过授权筛选的目录，再用 `ctl skill load <name>` 读取具体内容。

`agents/<agent>/memory/` 保存长期记忆，`state/catalog.sqlite` 保存 Session 身份和关系，`state/sessions/` 保存活跃历史与运行状态，归档由独立的 SQLite 存储维护。应用和模型配置分别位于 `state/config.yaml` 和 `state/models.yaml`；`templates/` 提供示例配置和初次启动资料。

- [Code Index](code-index/overview.md)：源代码入口、模块和端到端契约。
- [持久化与恢复](code-index/behaviors/persistence-and-recovery.md)：权威记录、保存边界和重启行为。
- [配置与生效](code-index/behaviors/configuration-and-activation.md)：配置保存、重载和重启条件。
- [Node 客户端](node-client.md)：连接、启动及远程功能。
- [开发指南](development.md)：构建、扩展和测试。
