# ToolScript: creates an Agent from a built-in template, as New agent in the WebUI does.
# Run it only after the user agreed; references/AGENT-TEMPLATES.md describes the arguments.
import json

RULES = {
    "readOnly": "read-only",
    "restrictedWorker": "restricted-worker",
    "channelAssistant": "channel-assistant",
}


def resource(path):
    return call_tool("skill", {"action": "load", "skillName": "agent-management", "path": "references/" + path})["content"]


def front_matter(text):
    head, memory = text[4:].split("\n---\n", 1)
    copy = {}
    for line in head.split("\n"):
        key, separator, value = line.partition(": ")
        if separator and not line.startswith(" "):
            copy[key] = json.loads(value) if value.startswith('"') else value
    return copy, memory.strip() + "\n"


def main(args):
    folder = "agent-templates/" + args["template"] + "/"
    settings = json.loads(resource(folder + "template.json"))
    copy, memory = front_matter(resource(folder + args["language"] + ".md"))
    agent = args.get("agentId") or settings["agentId"]
    permissions = settings["permissions"]
    node = (args.get("node") or "").strip()
    cwd = (args.get("directory") or "").strip()
    answer = (args.get("answer") or "").strip()

    if settings.get("directory") and not cwd:
        raise ValueError("This template needs `directory`: " + copy.get("directoryLabel", "the working directory"))
    if permissions in ("restrictedWorker", "channelAssistant") and node in ("", "master"):
        raise ValueError("This template needs `node`: a Node other than master, where its permissions refuse everything. Nothing was created.")
    field = settings.get("field")
    if field:
        placeholder = "{{" + field["id"] + "}}"
        if answer:
            memory = memory.replace(placeholder, answer)
        elif field.get("required"):
            raise ValueError("This template needs `answer`: " + copy["fieldLabel"])
        else:
            memory = "\n".join([line for line in memory.split("\n") if placeholder not in line])

    request = {"agentName": agent, "createMainSession": False, "displayName": copy["name"], "description": copy["summary"]}
    if permissions != "none":
        request["rules"] = json.loads(resource("memory-templates/" + RULES[permissions] + ".rules.json"))
    if node:
        request["defaultNode"] = node
    if cwd:
        request["defaultCwd"] = cwd
    call_tool("create_agent", request)
    # The main Session comes last, so that its first prompt has the memory.
    call_tool("write_memory", {"agentName": agent, "filePath": "MEMORY.md", "content": memory})
    call_tool("create_session", {"agentName": agent, "sessionName": "main"})
    session = agent + "/main"
    result = {"agentId": agent, "sessionId": session, "permissions": permissions, "firstMessage": copy["firstMessage"]}
    if args.get("timer") and settings.get("timer"):
        result["timer"] = call_tool("create_timer", {"sessionId": session, "cron": settings["timer"]["cron"], "message": copy["timerMessage"]})
    return result
