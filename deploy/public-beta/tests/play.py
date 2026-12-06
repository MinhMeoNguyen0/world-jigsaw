"""Exercise an ephemeral loopback invite using verified TLS and disposable identities."""

import base64
from http.client import HTTPSConnection
import json
from pathlib import Path
import socket
import ssl
import sys
from uuid import uuid4

import websocket

root = Path(sys.argv[1])
port = int(sys.argv[2])
mode = sys.argv[3]
host = "invite.localhost"
origin = "https://" + host
ctx = ssl.create_default_context(cafile=str(root / "edge.crt"))
credentials = "rehearsal:" + (root / "invite-password").read_text().strip()
auth = "Basic " + base64.b64encode(credentials.encode()).decode()
headers = {"Host": host, "Authorization": auth, "Origin": origin}


def connect_tls():
    peer = socket.create_connection(("127.0.0.1", port), timeout=12)
    return ctx.wrap_socket(peer, server_hostname=host)


def connect_http():
    http = HTTPSConnection(host, timeout=12, context=ctx)
    http.sock = connect_tls()
    return http


def request(method, path, payload=None, status=200):
    http = connect_http()
    try:
        http.request(
            method,
            path,
            headers={**headers, "Content-Type": "application/json"},
            body=json.dumps(payload) if payload is not None else None,
        )
        resp = http.getresponse()
        assert resp.status == status, (method, path, resp.status)
        return json.loads(resp.read()), resp.getheader("Set-Cookie")
    finally:
        http.close()


def confirm_move(board, ws):
    puzzle = board["snapshot"]["puzzleId"]
    turn, _ = request("POST", "/api/v1/game/turns", {
        "schemaVersion": 1, "puzzleId": puzzle, "requestId": str(uuid4()),
    })
    group = next(
        g for g in board["snapshot"]["groups"]
        if len(g["pieceIds"]) == 1 and g["transform"]["rotation"] == 0
        and g["transform"]["translation"] != {"x": 0, "y": 0}
    )
    action = {
        "actionId": str(uuid4()), "kind": "piece", "targetId": group["pieceIds"][0],
        "affectedPieceIds": group["pieceIds"],
        "baseRevisions": [{"groupId": group["groupId"], "revision": group["revision"]}],
        "intendedTransform": {"rotation": 0, "translation": {"x": 0, "y": 0}},
    }
    common = {"schemaVersion": 1, "turnId": turn["turnId"], "puzzleId": puzzle, "generation": 0}
    ws.send(json.dumps({**common, "type": "preview.submit", "sequence": 1, "action": action}))
    preview = json.loads(ws.recv())
    assert preview["type"] == "preview", preview.get("error", {}).get("code")
    confirm, _ = request("POST", "/api/v1/game/turns/" + turn["turnId"] + "/confirm", {
        **common, "turnRevision": 0, "commandId": str(uuid4()), "actions": [preview["action"]],
    })
    assert confirm["outcome"] == "confirmed"


def check_chat():
    http = connect_http()
    try:
        http.request("GET", "/api/v1/chat/stream", headers=headers)
        stream = http.getresponse()
        assert stream.status == 200 and stream.readline().strip() == b": connected"
        message = {"schemaVersion": 1, "text": "fixture delivery", "messageId": str(uuid4())}
        request("POST", "/api/v1/chat/messages", message, status=202)
        while line := stream.readline():
            if line.startswith(b"data: "):
                event = json.loads(line[6:])
                assert event["messageId"] == message["messageId"] and event["text"] == message["text"]
                return
        raise AssertionError("SSE closed before the posted message arrived")
    finally:
        http.close()


state = root / "client-state"
if mode == "before":
    _, set_cookie = request("POST", "/api/v1/session")
    assert all(flag in set_cookie for flag in ("HttpOnly", "Secure", "SameSite=Strict"))
    cookie = set_cookie.split(";", 1)[0]
else:
    assert mode == "after"
    prior = json.loads(state.read_bytes())
    cookie = prior["cookie"]

headers["Cookie"] = cookie
board, _ = request("GET", "/api/v1/game/current")
puzzle = board["snapshot"]["puzzleId"]
ws = websocket.create_connection(
    "wss://" + host + "/api/v1/game/stream", timeout=12, host=host, origin=origin,
    cookie=cookie, header={"Authorization": auth}, socket=connect_tls(),
)
try:
    ws.send(json.dumps({
        "schemaVersion": 1, "type": "subscribe", "puzzleId": puzzle, "afterBoardVersion": None,
    }))
    assert json.loads(ws.recv())["type"] == "subscribed"
    if mode == "before":
        confirm_move(board, ws)
        board, _ = request("GET", "/api/v1/game/current")
        assert board["allowance"]["used"] == 1
        state.touch(mode=0o600, exist_ok=False)
        state.write_text(json.dumps({
            "cookie": cookie, "snapshot": board["snapshot"],
            "definition": board["definition"], "allowance": board["allowance"],
        }))
    else:
        for key in ("snapshot", "definition", "allowance"):
            assert board[key] == prior[key], key
finally:
    ws.close()
check_chat()
print(mode, "verified session, board, WSS subscription, spent move, chat POST and SSE",
      puzzle, board["snapshot"]["boardVersion"])
