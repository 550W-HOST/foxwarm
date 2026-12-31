using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

internal static class ToolScriptToolDefinitions
{
    internal static JsonArray Definitions() =>
        JsonNode
            .Parse(
                """
[
  {
    "type": "function",
    "name": "run_script",
    "description": "Run Python-subset ToolScript to combine related tool calls without extra model turns. Use sequential call_tool calls to pass results to dependent steps, branch on results, or stop after a failed prerequisite. Keep independent calls in one outer tool batch instead, where they may run concurrently. A command or another script in the same response doesn't wait for this script or see a Node it selects. Supply code or filePath; args is the input dictionary. call_tool is synchronous (no await); its first argument is a tool name or a tool ID from `ctl tool search`, such as `call_tool(\"mcp:github/list_issues\", {...})`; call MCP and Node tools this way, not through `ctl tool call`. Example: code='created = call_tool(\"task\", args[\"task\"])\nreturn call_tool(\"create_child_session\", dict(args[\"child\"], taskId=created[\"taskId\"]))', with complete Task and child arguments in args. Tools return native values, not a common response envelope. A failed call raises an exception, which stops the script unless caught. Use call_tool for filesystem/process access rather than Python OS APIs. A defined main(args) is called automatically. Use return for the result. Returns status and runId; resume time-budget or agent-input pauses with continue_script using runId and continuationId. In background mode, a run that outlasts timeoutSecs continues on its own and a background-script-finished event reports its outcome; wait for it with waitExecIds and the runId, or stop it with `ctl script cancel <run-id>`. In background mode, call listen() before creating child Sessions; receive(timeoutSecs=3600) then returns their next message or Task event, or None on timeout, instead of it reaching you. Return an object with top-level inlineData, inlineDataItems, or image-bearing parts to pass one or more images to the model. A nested wait takes effect in the calling Session only if it remains the last host call when the script completes normally.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "required": ["summary"],
      "properties": {
        "summary": {
          "type": "string",
          "description": "Briefly describe what this command or script will do, in the user's language; the user sees it as progress. State its purpose, not an expected result."
        },
        "node": {
          "type": "string",
          "description": "Node containing filePath. Omit or use current for this Session's current Node; otherwise name a Node such as master. Source selection does not change script execution or nested tools' default Node."
        },
        "filePath": {
          "type": "string",
          "description": "Script path on the source Node. Relative paths follow that Node's file-tool path rules; surrounding whitespace is trimmed. Omit when using inline code."
        },
        "code": {
          "type": "string",
          "description": "Inline ToolScript. Top-level code can read args and return a result; a defined main(args) is called automatically. When supplied, filePath is not required."
        },
        "args": {
          "type": "object",
          "additionalProperties": true,
          "description": "Input object available to the script as args."
        },
        "argsJson": {
          "type": "string",
          "description": "Input encoded as a JSON object string when args cannot be supplied."
        },
        "mode": {
          "type": "string",
          "enum": [
            "foreground",
            "background"
          ],
          "description": "foreground (default) runs until a result or pause. background waits like exec: if the run outlasts timeoutSecs, the call returns and the run continues on its own. Stop or Run queued ends that wait without stopping the run."
        },
        "timeoutSecs": {
          "type": "number",
          "description": "Foreground: time budget in seconds for this run segment, default 30; at a safe pause point after the budget is reached, the run pauses for continue_script rather than failing. Background: seconds to wait before returning while the run continues, default 15, at most 60."
        }
      }
    }
  },
  {
    "type": "function",
    "name": "start_toolscript_run",
    "description": "Start a background ToolScript run. Retained for existing automation; use run_script with mode=background for new calls.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "node": {
          "type": "string",
          "description": "Node containing filePath. Omit or use current for this Session's current Node; otherwise name a Node such as master. Source selection does not change script execution or nested tools' default Node."
        },
        "filePath": {
          "type": "string",
          "description": "Script path on the source Node. Relative paths follow that Node's file-tool path rules; surrounding whitespace is trimmed. Omit when using inline code."
        },
        "code": {
          "type": "string",
          "description": "Inline ToolScript. Top-level code can read args and return a result; a defined main(args) is called automatically. When supplied, filePath is not required."
        },
        "args": {
          "type": "object",
          "additionalProperties": true,
          "description": "Input object available to the script as args."
        },
        "argsJson": {
          "type": "string",
          "description": "Input encoded as a JSON object string when args cannot be supplied."
        },
        "mode": {
          "type": "string",
          "enum": [
            "foreground",
            "background"
          ],
          "description": "Run mode. Defaults to background for this compatibility entry point. Both modes execute the initial segment before returning; agent-input and time-budget pauses require continue_script in either mode."
        },
        "timeoutSecs": {
          "type": "number",
          "description": "Time budget in seconds for this run segment. Defaults to 30. At a safe pause point after the budget is reached, the run pauses for continue_script rather than failing."
        }
      }
    }
  },
  {
    "type": "function",
    "name": "continue_script",
    "description": "Resume a ToolScript run paused for agent input or a time budget. Use the runId and continuationId from the pause result. The returned stdout contains only newly produced output; `ctl script get <run-id>` returns the accumulated output.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "runId": {
          "type": "string",
          "description": "Run ID returned by run_script."
        },
        "continuationId": {
          "type": "string",
          "description": "Continuation ID from the pause result."
        },
        "input": {
          "type": "string",
          "description": "Text returned to the script's paused ask_agent call. Encode structured input as JSON text. Ignored when resuming a time-budget pause."
        },
        "timeoutSecs": {
          "type": "number",
          "description": "Time budget for this continuation, in seconds. Defaults to the previous segment's budget. For a background run, seconds to wait before returning while the run continues, at most 60."
        }
      },
      "required": [
        "runId",
        "continuationId"
      ]
    }
  },
  {
    "type": "function",
    "name": "list_toolscript_runs",
    "description": "List this session's ToolScript runs with their status and timestamps; use script get for one run's details.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "limit": {
          "type": "number",
          "description": "Maximum runs to return. Defaults to 20, up to 200."
        },
        "status": {
          "type": "string",
          "enum": [
            "running",
            "waiting",
            "completed",
            "failed",
            "cancelled"
          ],
          "description": "Include only runs with this status."
        }
      }
    }
  },
  {
    "type": "function",
    "name": "run_skill",
    "description": "Run a runnable skill's entry script as a ToolScript run, with arguments checked against the skill's schema.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "required": ["skillName"],
      "properties": {
        "grant": {
          "type": "string",
          "description": "Optional installation grant for running the named skill as its configured Session."
        },
        "skillName": {
          "type": "string",
          "description": "Skill to run."
        },
        "args": {
          "type": "object",
          "additionalProperties": true,
          "description": "Arguments for the skill, as its run schema describes."
        },
        "mode": {
          "type": "string",
          "enum": [
            "foreground",
            "background"
          ],
          "description": "Run mode. Defaults to the skill's own mode for its entry, otherwise foreground."
        },
        "timeoutSecs": {
          "type": "number",
          "description": "Time budget in seconds, as for run_script. Defaults to the skill's own budget for its entry, otherwise 30."
        },
        "script": {
          "type": "string",
          "description": "ToolScript file of the skill to run instead of its entry, relative to the skill directory. Its arguments are not checked."
        },
        "agentName": {
          "type": "string",
          "description": "Agent whose available skills to use. Defaults to this Session's Agent."
        }
      }
    }
  },
  {
    "type": "function",
    "name": "get_toolscript_run",
    "description": "Inspect a ToolScript run, including its status, pause details, accumulated output, and tool activity.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "runId": {
          "type": "string",
          "description": "Run to inspect."
        }
      },
      "required": [
        "runId"
      ]
    }
  },
  {
    "type": "function",
    "name": "cancel_toolscript_run",
    "description": "Cancel a waiting ToolScript run, or request cancellation of an active run, owned by this session. Already started tool effects are not undone.",
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "runId": {
          "type": "string",
          "description": "Run to cancel."
        }
      },
      "required": [
        "runId"
      ]
    }
  }
]
"""
            )!
            .AsArray();
}
