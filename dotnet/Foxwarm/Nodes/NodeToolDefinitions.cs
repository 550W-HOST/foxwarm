using System.Text.Json.Nodes;

namespace Foxwarm.Nodes;

internal static class NodeToolDefinitions
{
    internal static JsonArray All() =>
        JsonNode
            .Parse(
                """
                [
                  {
                    "type": "function", "name": "node",
                    "description": "List available Nodes, select this Session's execution Node, or manage a Node through its configured Provider. Inspect a Provider to see its supported operations and parameters. For select, you may put exec or file calls after it in the same response. Those calls use the selected Node; if selection fails, the remaining calls in that batch are skipped. Provider operations may create or remove resources; inspect the Provider's behavior before assuming what will be retained or deleted.",
                    "parameters": { "type": "object", "properties": {
                      "action": { "type": "string", "enum": ["list", "status", "select", "create", "ensure", "inspect", "destroy"], "description": "list shows Nodes and Providers; status shows this Session's current Node and working directory; select changes this Session's Node; create or ensure uses a Provider; inspect shows Node or Provider details; destroy requests a Node's removal." },
                      "nodeId": { "type": "string", "description": "Node to select, inspect, or destroy; requested ID for create or ensure. Required for ensure when your Agent was created by another Agent. Without it, ensure cannot check Node-subtree permissions before the Provider runs." },
                      "query": { "type": "string", "description": "Keeps Nodes whose ID, label, type, kind or Provider contains this text, ignoring case." },
                      "availability": { "type": "string", "enum": ["ready", "offline", "unavailable", "error"], "description": "Keeps Nodes with this availability: ready, offline, unavailable, error." },
                      "none": { "type": "boolean", "description": "With select: clear this Session's Node selection instead of naming a Node." },
                      "providerId": { "type": "string", "description": "Configured Provider to inspect or use for create or ensure. Inspect accepts either providerId or nodeId, not both. Existing Nodes identify their own Provider for destroy." },
                      "parameters": { "type": "object", "description": "Provider-specific options for the lifecycle operation.", "additionalProperties": true },
                      "parentNode": { "type": "string", "description": "Existing Node to place the new Node under. Access granted to that Node also covers the new one. Required for delegated callers when no parent is configured. Not every Provider supports it. An existing Node keeps its parent." },
                      "parametersJson": { "type": "string", "description": "Provider options as a JSON object string when parameters cannot be supplied." },
                      "cascade": { "type": "boolean", "description": "Also destroy the Nodes below this one, deepest first. Requires permission for each of them; if any is refused, nothing is destroyed. Without it, a Node that has Nodes below it cannot be destroyed." },
                      "confirmation": { "type": "string", "description": "For destroy, exactly: destroy node <nodeId>." }
                    }, "required": ["action"] }
                  },
                  {
                    "type": "function", "name": "node_create_auth_token",
                    "description": "Reserve a Node ID and write its auth token to a private file on master or another Node. Returns the Node ID and file path, never the token. Existing Node IDs and files are not replaced. Use run_script with file transfer or exec tools to configure the Node without putting the token in tool arguments or output.",
                    "parameters": { "type": "object", "properties": {
                      "destinationNode": { "type": "string", "description": "Node to write the token file to, instead of master. You need write access there. filePath is then an absolute path on that Node." },
                      "nodeId": { "type": "string", "description": "New Node ID to reserve. Existing IDs are rejected; this does not rotate an existing credential." },
                      "parentNode": { "type": "string", "description": "Existing Node whose authorization subtree will contain the new Node. Required for callers in an Agent created by another Agent; omission otherwise creates a root." },
                      "filePath": { "type": "string", "description": "Absolute path for the new token file, on master or on destinationNode when given. Its parent directory must already exist. The file is created with owner-only permissions and contains the token followed by a newline." }
                    }, "required": ["nodeId", "filePath"] }
                  },
                  {
                    "type": "function", "name": "node_remove",
                    "description": "Revoke an approved Node's credentials and disconnect its active connection. Nodes with descendants require cascade. Does not stop client processes or delete environments, files, Agents, or Sessions.",
                    "parameters": { "type": "object", "properties": {
                      "nodeId": { "type": "string", "description": "Approved Node ID to remove." },
                      "cascade": { "type": "boolean", "description": "Also revoke approved descendants. Each removal must be authorized before any change. A subtree containing executable-provider Nodes is rejected." }
                    }, "required": ["nodeId"], "additionalProperties": false }
                  },
                  {
                    "type": "function", "name": "node_bootstrap_info",
                    "description": "Get Node setup instructions and bootstrap endpoints. The pairing token is written to filePath, a new owner-only file on master; the returned commands show PAIRING_TOKEN in its place, so supply the file's contents when running them on the new Node. Commands use config.url when set; otherwise replace the example address with one reachable from the new Node.",
                    "parameters": { "type": "object", "properties": {
                      "filePath": { "type": "string", "description": "Absolute path on master for a new file that receives the pairing token. The file must not already exist." }
                    }, "required": ["filePath"], "additionalProperties": false }
                  },
                  {
                    "type": "function", "name": "node_pair_approve",
                    "description": "Approve a pending Node pairing request. First inspect node_pair_list and verify the request is from the Node you intend to trust. Callers in an Agent created by another Agent must use node_create_auth_token with parentNode instead.",
                    "parameters": { "type": "object", "properties": {
                      "pendingId": { "type": "string", "description": "Pending request ID from node_pair_list." },
                      "nodeId": { "type": "string", "description": "Node ID to assign. Defaults to the requested name." }
                    }, "required": ["pendingId"] }
                  },
                  {
                    "type": "function", "name": "node_pair_list",
                    "description": "List Node pairing requests awaiting approval.",
                    "parameters": { "type": "object", "properties": {} }
                  }
                ]
                """
            )!
            .AsArray();
}
