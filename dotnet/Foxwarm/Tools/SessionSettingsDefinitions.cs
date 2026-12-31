using System.Text.Json.Nodes;

namespace Foxwarm.Tools;

internal static class SessionSettingsDefinitions
{
    internal static JsonArray Definitions() =>
        JsonNode
            .Parse(
                """
[
  {
    "type": "function",
    "name": "set_session_model",
    "description": "Show or change the model, effort and compaction prewarm for this Session or a descendant. Model and effort changes apply from the next request, even during a turn, and start a new prompt cache. With perMessageEffort, an effort-only change keeps the cache and may apply from the next input. Changing prewarm alone keeps the cache.",
    "strict": false,
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "sessionId": {
          "type": "string",
          "description": "This Session or a descendant Session. Defaults to this Session."
        },
        "model": {
          "type": "string",
          "description": "Configured model key; default returns to the default model. Omit all settings to inspect the current selection and available models."
        },
        "compactPrewarm": {
          "type": "string",
          "description": "Prewarm the next request’s prefix after compaction: off, busy (during a turn), always (also when idle), or default (follow the model, at least busy while a fast thread runs). Each prewarm is a billed request.",
          "enum": ["off", "busy", "always", "default"]
        },
        "effort": {
          "type": "string",
          "description": "Effort setting; use default or unset to clear the override.",
          "enum": [
            "none",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
            "default",
            "unset"
          ]
        }
      },
      "required": []
    }
  },
  {
    "type": "function",
    "name": "set_session_runtime",
    "description": "Show the current Session runtime and choices, preview a change with preview=true, or switch an idle Session to another runtime. Targets this Session or a descendant. The change applies on the next turn.",
    "strict": false,
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "sessionId": {
          "type": "string",
          "description": "This Session or a descendant Session. Defaults to this Session."
        },
        "runtime": {
          "type": "string",
          "description": "foxwarm, claude-code or a configured ACP runtime name. Omit to list choices."
        },
        "preview": {
          "type": "boolean",
          "description": "Report what would carry over without switching."
        }
      },
      "required": []
    }
  },
  {
    "type": "function",
    "name": "set_session_child_model",
    "description": "Inspect or change the default model and effort for future child or related new sessions. Unset settings use the default child model and effort configured for all sessions when set, otherwise the source session's model and effort defaults.",
    "strict": false,
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "sessionId": {
          "type": "string",
          "description": "Session whose defaults to inspect or change. Defaults to this session."
        },
        "model": {
          "type": "string",
          "description": "Configured model key for future child or related new sessions."
        },
        "effort": {
          "type": "string",
          "description": "Effort setting; use default or unset to clear the override.",
          "enum": [
            "none",
            "low",
            "medium",
            "high",
            "xhigh",
            "max",
            "default",
            "unset"
          ]
        },
        "clear": {
          "type": "boolean",
          "description": "Clear only the model override. Do not combine with model."
        }
      },
      "required": []
    }
  },
  {
    "type": "function",
    "name": "set_session_brief",
    "description": "Show, set or clear the file the WebUI shows as this Session's brief.",
    "strict": false,
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "path": {
          "type": "string",
          "description": "File in this Agent's folder, relative or $fw_agentdir/..., ending in .md and outside memory/. It may not exist yet. Omit to show the current binding."
        },
        "clear": {
          "type": "boolean",
          "description": "Remove the binding. The file stays."
        },
        "sessionId": {
          "type": "string",
          "description": "This Session or a descendant. Defaults to this Session."
        }
      },
      "required": []
    }
  },
  {
    "type": "function",
    "name": "set_session_compact_threshold",
    "description": "Inspect or change the context-token threshold that triggers automatic compaction for a session. Without an override, the threshold follows the active model's context window.",
    "strict": false,
    "parameters": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "sessionId": {
          "type": "string",
          "description": "Session to inspect or change. Defaults to this session."
        },
        "thresholdTokens": {
          "type": "number",
          "description": "Token threshold for automatic compaction. Omit to inspect the current setting."
        },
        "clear": {
          "type": "boolean",
          "description": "Remove the override and use the model-derived default."
        }
      },
      "required": []
    }
  }
]
"""
            )!
            .AsArray();
}
