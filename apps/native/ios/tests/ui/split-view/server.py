"""Offline SAM API: real Rust transport/models feed the production SwiftUI views."""
import json
import pathlib
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs

PROJECTS = [
    {"id": "atlas", "name": "Atlas", "repository": "example/atlas", "activeSessionCount": 1},
    {"id": "orchard", "name": "Orchard", "repository": "example/orchard", "activeSessionCount": 1},
    {"id": "research", "name": "Research", "repository": None, "activeSessionCount": 0},
]
TOPICS = {"atlas": "Build the dashboard", "orchard": "Improve onboarding"}
REPLIES = {"atlas": "The dashboard layout is ready for review.",
           "orchard": "The onboarding flow now explains each step."}


def session(project):
    return {"id": project + "-session", "topic": TOPICS[project], "status": "active",
            "isMine": True, "isIdle": True, "startedAt": 1794819600000, "messageCount": 2}


def make_server(port=0):
    reads = []
    submitted = {}
    replies = {}
    options = {}

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            path = urlsplit(self.path).path
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            if path == "/fixture/reset":
                submitted.clear()
                replies.clear()
                TOPICS.pop("research", None)
                REPLIES.pop("research", None)
                options.clear()
                options.update(body)
                self.respond(200, {})
                return
            if path == "/fixture/spawn":
                options["spawned"] = True
                self.respond(202, {})
                return
            if path == "/fixture/freeze":
                options["frozenReads"] = sum(r["path"] == "/api/projects/atlas/sessions" for r in reads)
                self.respond(200, {})
                return
            if path == "/fixture/assert-frozen":
                count = sum(r["path"] == "/api/projects/atlas/sessions" for r in reads)
                self.respond(200 if count == options["frozenReads"] else 409, {"reads": count})
                return
            assert self.headers.get("Cookie") == "fixture=split-view"
            if path == "/api/projects/atlas/sessions/atlas-session/prompt":
                assert body["content"].strip(), body
                assert body["deliveryIntent"] in ("queue", "steer"), body
                if options.pop("rejectReplyOnce", False):
                    options["replyRejected"] = True
                    self.respond(503, {"error": "UNAVAILABLE", "message": "Reply was rejected. Please retry."})
                    return
                replies.setdefault("atlas", []).append(body["content"])
                self.respond(202, {"accepted": True})
                return
            assert path == "/api/projects/research/tasks/submit", path
            assert body["message"].strip(), body
            if options.pop("rejectNext", False):
                self.respond(503, {"error": "UNAVAILABLE", "message": "Please retry the task."})
                return
            submitted["research"] = body["message"]
            TOPICS["research"] = "First research task"
            REPLIES["research"] = "The first task was received."
            self.respond(202, {"taskId": "research-task", "sessionId": "research-session"})

        def respond(self, status, body):
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            path = urlsplit(self.path).path
            authenticated = self.headers.get("Cookie") == "fixture=split-view"
            reads.append({"path": path, "authenticated": authenticated})
            print(json.dumps(reads[-1]), flush=True)
            status, body = 200, {}
            if not authenticated:
                status = 401
            elif path == "/api/auth/get-session":
                body = {"user": {"id": "fixture-user", "name": "Sample User", "email": "sample@example.com"}}
            elif path == "/api/sam/settings":
                body = {"enabled": False, "available": False}
            elif path == "/api/projects":
                time.sleep(0.5)  # Exercise a notification while its sidebar data is still arriving.
                if options.get("paginationProjects"):
                    if parse_qs(urlsplit(self.path).query).get("cursor") == ["older"]:
                        time.sleep(2)
                        body = {"projects": PROJECTS[1:], "nextCursor": None}
                    else:
                        body = {"projects": PROJECTS[:1], "nextCursor": "older"}
                else:
                    body = {"projects": PROJECTS, "nextCursor": None}
            elif path == "/api/notifications":
                body = {"notifications": [], "nextCursor": None}
            elif path == "/api/report-issue/config":
                body = {"enabled": False}
            elif path.startswith("/api/projects/"):
                parts = path.split("/")
                project = parts[3]
                if path.endswith("/agent-profiles"):
                    body = {"items": []}
                elif path.endswith("/agent-profiles/picker"):
                    body = {"recentIds": [], "hiddenIds": []}
                elif path.endswith("/sessions"):
                    if project in submitted and options.get("slowRefresh"):
                        time.sleep(10)
                    body = {"sessions": [session(project)] if project in TOPICS else []}
                    if project == "atlas" and options.get("paginationSessions"):
                        if parse_qs(urlsplit(self.path).query).get("offset") == ["50"]:
                            time.sleep(2)
                            body = {"sessions": [{"id": "atlas-older", "topic": "Older pagination agent", "startedAt": 1}], "hasMore": False}
                        else:
                            body["hasMore"] = True
                    if project == "atlas" and options.get("spawned"):
                        body["sessions"].insert(0, {
                            "id": "atlas-child", "topic": "New delegated agent", "status": "active",
                            "isMine": True, "startedAt": 1794819700000, "messageCount": 0,
                        })
                elif len(parts) == 6 and parts[4] == "sessions" and project in TOPICS:
                    # Reject a stale conversation paired with a newly selected project.
                    assert parts[5] == project + "-session", self.path
                    body = {"session": session(project), "hasMore": False, "messages": [
                        {"id": project + "-user", "role": "user", "content": submitted.get(project, "Please prepare the next iteration."),
                         "createdAt": 1794819600000, "sequence": 1},
                        {"id": project + "-agent", "role": "assistant", "content": REPLIES[project],
                         "createdAt": 1794819601000, "sequence": 2},
                    ]}
                    if options.get("replyRejected"):
                        body["messages"].append({
                            "id": project + "-after-rejection", "role": "user",
                            "content": "Transcript refreshed after rejection.",
                            "createdAt": 1794819602000, "sequence": 3,
                        })
                    for index, content in enumerate(replies.get(project, [])):
                        body["messages"].append({
                            "id": project + "-reply-" + str(index), "role": "user", "content": content,
                            "createdAt": 1794819603000 + index, "sequence": 4 + index,
                        })
                else:
                    status = 404
            else:
                status = 404
            data = json.dumps(body).encode()
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

    return ThreadingHTTPServer(("127.0.0.1", port), Handler), reads


if __name__ == "__main__" and len(sys.argv) > 1 and sys.argv[1] == "--serve":
    server, _ = make_server(int(sys.argv[2]))
    pathlib.Path(sys.argv[3]).write_text(str(server.server_port))
    server.serve_forever()
