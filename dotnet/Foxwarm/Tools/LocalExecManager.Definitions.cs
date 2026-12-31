using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

internal sealed partial class LocalExecManager
{
    internal static JsonArray Definitions(ConnectionServices connections = ConnectionServices.None)
    {
        var result = new JsonArray(
            new JsonObject
            {
                ["type"] = "function",
                ["name"] = "exec",
                ["description"] =
                    "Run a shell command on the current Node. Commands and scripts in the same response may run concurrently, even when listed one after another. Set cwd directly instead of using a preceding exec to change directories. Use one command with && for dependent shell steps, or run_script when later calls depend on earlier results. Output is saved in a command log and shown as a bounded preview. If the command outlasts timeout, it continues in the background and returns an execId; a later event reports completion. The timeout does not kill the command. On supported Nodes, Stop or Run queued ends the wait without killing the command, returning available output and an execId; completion is reported later. Avoid adding head or tail just to shorten the preview: that changes the captured output. If you need both a complete log and a filtered view, save the complete output separately or use tee with a filter that consumes the whole stream. For temporary files, prefer $fw_tmp ($env:fw_tmp in PowerShell) over /tmp; fw_agentdir gives the Agent directory. These environment variables are set for Agent-owned commands on master and CLI Nodes.",
                ["parameters"] = new JsonObject
                {
                    ["type"] = "object",
                    ["additionalProperties"] = false,
                    ["properties"] = new JsonObject
                    {
                        ["summary"] = new JsonObject
                        {
                            ["type"] = "string",
                            ["description"] =
                                "Briefly describe what this command or script will do, in the user's language; the user sees it as progress. State its purpose, not an expected result.",
                        },
                        ["command"] = new JsonObject
                        {
                            ["type"] = "string",
                            ["description"] = "Shell command or pipeline to execute.",
                        },
                        ["cwd"] = new JsonObject
                        {
                            ["type"] = "string",
                            ["description"] =
                                "Working directory for this command; when omitted, the Session working directory, or the Node's default directory when none is set (the Agent directory on master and CLI Nodes). On master and CLI Nodes, a relative path is resolved against that same directory, and a leading $fw_agentdir or $fw_tmp is accepted (other leading $ names are rejected). Other Nodes resolve a relative path against their own default directory.",
                        },
                        ["secretEnv"] = new JsonObject
                        {
                            ["type"] = "object",
                            ["description"] =
                                "Environment variables to set from stored secrets, as {\"VARIABLE\": \"secret-name\"}. The command receives the values; they are not written into the command, exec records or this conversation, and command output that contains them is masked. Available on master and on Nodes that support it.",
                            ["additionalProperties"] = new JsonObject { ["type"] = "string" },
                        },
                        ["timeout"] = new JsonObject
                        {
                            ["type"] = "number",
                            ["minimum"] = 1,
                            ["description"] =
                                "Seconds to wait before returning a still-running command as a background execution. Defaults to 15; values above 60 are reduced to 60 with a warning.",
                        },
                    },
                    ["required"] = new JsonArray("summary", "command"),
                },
                ["strict"] = false,
            }
        );
        if (connections != ConnectionServices.None)
            result[0]!["parameters"]!["properties"]!["connection"] = ConnectionTools.Parameter(connections);
        return result;
    }
}
