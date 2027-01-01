# ToolScript: creates an Agent from a built-in template, as New agent in the WebUI does.
# Run it only after the user agreed; references/AGENT-TEMPLATES.md describes the arguments.
import json

RULES = {
    "readOnly": "read-only",
    "restrictedWorker": "restricted-worker",
    "channelAssistant": "channel-assistant",
}

# The new Agent answers the user in its own Session, not the Agent that created it.
HANDOFF = {
    "en": ("The user asked me to create you in another conversation and wants you to start with the request below. "
           "The user will read this conversation here, so reply to the user directly and ask any questions here. Don't report to me.",
           "What the user has already said:", "The user's request:"),
    "zh-CN": ("用户在另一个会话里请我建了你，并请你从下面这件事开始。用户会到你这个会话里来看，请直接回复用户，有问题也在这里问，不用向我汇报。",
              "用户已经说过的：", "用户的请求："),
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


def fill(text, values):
    # As New agent does: a line whose value is empty goes, and so does a heading left with nothing under it.
    kept = []
    heading = -1
    emptied = False
    dropped = False
    for line in text.split("\n") + [None]:
        if line is None or (line.startswith("#") and line.lstrip("#").startswith(" ")):
            if emptied and heading >= 0 and not "".join(kept[heading + 1:]).strip():
                kept = kept[:heading]
            if line is None:
                break
            heading = len(kept)
            emptied = False
        if any(["{{" + key + "}}" in line and not value for key, value in values.items()]):
            emptied = dropped = True
            continue
        if dropped and not line.strip() and kept and not kept[-1].strip():
            continue
        dropped = False
        for key, value in values.items():
            line = line.replace("{{" + key + "}}", value)
        kept.append(line)
    return "\n".join(kept).rstrip() + "\n"


def main(args):
    folder = "agent-templates/" + args["template"] + "/"
    settings = json.loads(resource(folder + "template.json"))
    copy, memory = front_matter(resource(folder + args["language"] + ".md"))
    agent = args.get("agentId") or settings["agentId"]
    permissions = settings["permissions"]
    node = (args.get("node") or "").strip()
    cwd = (args.get("directory") or "").strip()
    answer = (args.get("answer") or "").strip()
    name = " ".join((args.get("name") or "").split())
    background = (args.get("background") or "").strip()

    if settings.get("directory") and not cwd:
        raise ValueError("This template needs `directory`: " + copy.get("directoryLabel", "the working directory"))
    if settings.get("onMaster") and node == "master":
        permissions = "none"
    if permissions in ("restrictedWorker", "channelAssistant") and node in ("", "master"):
        raise ValueError("This template needs `node`: a Node other than master, where its permissions refuse everything. Nothing was created.")
    values = {}
    if settings.get("asksName"):
        if not name:
            raise ValueError("This template needs `name`: " + copy["nameLabel"])
        values["name"] = name
    field = settings.get("field")
    if field:
        if field.get("required") and not answer:
            raise ValueError("This template needs `answer`: " + copy["fieldLabel"])
        values[field["id"]] = answer
    memory = fill(memory, values)

    request = {"agentName": agent, "createMainSession": False, "displayName": name or copy["name"], "description": copy["summary"]}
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
    result = {"agentId": agent, "name": request["displayName"], "sessionId": session, "permissions": permissions}
    if args.get("timer") and settings.get("timer"):
        result["timer"] = call_tool("create_timer", {"sessionId": session, "cron": settings["timer"]["cron"], "message": copy["timerMessage"]})
    intro, known, asked = HANDOFF[args["language"]]
    first = (not cwd and copy.get("firstMessageNoDirectory")) or copy["firstMessage"]
    parts = [intro] + ([known + "\n" + background] if background else []) + [asked + "\n" + fill(first, values).strip()]
    result["sent"] = "\n\n".join(parts)
    call_tool("send_to_session", {"sessionId": session, "message": result["sent"]})
    return result
