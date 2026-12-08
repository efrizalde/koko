#!/usr/bin/env python3
"""An ACP agent that replays a recorded session (`--fixture <file>`).

The fixture holds the agent's side of a recorded conversation (ACP V1 or V2): the answers to
`initialize` and `session/new`, and for each `session/prompt` the messages the agent sent, in order. `"$SESSION"`
stands for the session id and `"$PROMPT"` for the prompt's last line of text. A step `{"ask": …}`
sends a request to the client and waits for its answer. `session/list` answers with the fixture's
entry, and `session/load` replays the fixture's updates for that session id, then answers. Everything
read is logged to `acp-received.jsonl` in the working folder (or `--log <file>`), so a test can check
what the client sent and answered.
"""
import json, sys

fixture = json.load(open(sys.argv[sys.argv.index("--fixture") + 1]))
log = open(sys.argv[sys.argv.index("--log") + 1] if "--log" in sys.argv else "acp-received.jsonl", "a")
asked = 0

def send(message):
    message["jsonrpc"] = "2.0"
    sys.stdout.write(json.dumps(message) + "\n")
    sys.stdout.flush()

def read():
    line = sys.stdin.readline()
    if not line:
        sys.exit(0)
    log.write(line)
    log.flush()
    return json.loads(line)

def fill(value, session, prompt):
    text = json.dumps(value).replace('"$SESSION"', json.dumps(session)).replace("$PROMPT", prompt.replace('"', "'"))
    return json.loads(text)

session = fixture.get("session/new", {}).get("sessionId")
turn = 0
while True:
    message = read()
    method, mid, params = message.get("method"), message.get("id"), message.get("params") or {}
    if method in ("initialize", "session/new", "session/list", "session/set_mode", "session/set_config_option", "authenticate", "auth/login"):
        send({"id": mid, "result": fixture.get(method, {})})
    elif method == "session/load" and params.get("sessionId") in fixture.get("session/load", {}):
        for update in fixture["session/load"][params["sessionId"]]:
            send({"method": "session/update", "params": {"sessionId": params["sessionId"], "update": update}})
        send({"id": mid, "result": {}})
    elif method == "session/prompt":
        blocks = [block.get("text", "") for block in params.get("prompt", []) if block.get("type") == "text"]
        prompt = ("".join(blocks).strip().splitlines() or [""])[-1]
        turns = fixture["session/prompt"]
        for step in turns[min(turn, len(turns) - 1)]:
            if "ask" in step:
                asked += 1
                send({"id": f"agent-{asked}", **fill(step["ask"], session, prompt)})
                while True:
                    answer = read()
                    if answer.get("id") == f"agent-{asked}" and "method" not in answer:
                        break
            elif "update" in step:
                send({"method": "session/update", "params": {"sessionId": session, "update": fill(step["update"], session, prompt)}})
            elif "reply" in step:
                send({"id": mid, "result": step["reply"]})
        turn += 1
    elif mid is not None and method is not None:
        send({"id": mid, "error": {"code": -32601, "message": f"method not found: {method}"}})
