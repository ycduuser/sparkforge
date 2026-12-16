"""A tiny stand-in for GitHub / Azure DevOps used by the tests.

* Serves real Git repositories over smart HTTP (``git http-backend``) and requires the right token
  (HTTP Basic, as GitHub and Azure DevOps do).
* Implements the few REST endpoints SparkForge calls: user profile, list repos, create repo, list projects.
"""

import base64
import json
import os
import shutil
import subprocess
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

TOKEN = "test-token-123"


class MockForge:
    def __init__(self, root):
        self.root = root
        os.makedirs(root, exist_ok=True)
        self.git = shutil.which("git")
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), self._handler())
        self.port = self.server.server_address[1]
        self.base = "http://127.0.0.1:%d" % self.port
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)

    def start(self):
        self.thread.start()
        return self

    def stop(self):
        self.server.shutdown()

    def create_bare(self, name):
        path = os.path.join(self.root, name + ".git")
        subprocess.run([self.git, "init", "-q", "--bare", path], check=True)
        subprocess.run([self.git, "symbolic-ref", "HEAD", "refs/heads/main"], cwd=path, check=True)
        subprocess.run([self.git, "config", "http.receivepack", "true"], cwd=path, check=True)
        return "%s/git/%s.git" % (self.base, name)

    def _handler(forge):  # noqa: N805 - closure over the forge instance
        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _authed(self):
                h = self.headers.get("Authorization", "")
                if not h.startswith("Basic "):
                    return False
                return base64.b64decode(h[6:]).decode().split(":", 1)[-1] == TOKEN

            def _json(self, obj, code=200):
                b = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

            def _deny(self):
                self.send_response(401)
                self.send_header("WWW-Authenticate", 'Basic realm="mock"')
                self.send_header("Content-Length", "0")
                self.end_headers()

            def do_GET(self):
                self._route("GET")

            def do_POST(self):
                self._route("POST")

            def _route(self, method):
                path = self.path.split("?")[0]
                if not self._authed():
                    return self._deny()
                if path.startswith("/git/"):
                    return self._git(method)
                body = {}
                if method == "POST":
                    n = int(self.headers.get("Content-Length") or 0)
                    body = json.loads(self.rfile.read(n) or b"{}")
                # GitHub-like API
                if path == "/gh/user":
                    return self._json({"login": "octo", "name": "Octo Cat"})
                if path == "/gh/user/repos" and method == "GET":
                    names = sorted(f[:-4] for f in os.listdir(forge.root) if f.endswith(".git"))
                    return self._json(
                        [
                            {"name": n, "full_name": "octo/" + n, "clone_url": "%s/git/%s.git" % (forge.base, n)}
                            for n in names
                        ]
                    )
                if path == "/gh/user/repos" and method == "POST":
                    url = forge.create_bare(body["name"])
                    return self._json({"name": body["name"], "clone_url": url}, 201)
                # Azure DevOps-like API
                if path == "/vssps/_apis/profile/profiles/me":
                    return self._json({"displayName": "Asha Azure"})
                if path == "/azdo/myorg/_apis/projects":
                    return self._json({"value": [{"name": "Learning"}]})
                if path == "/azdo/myorg/_apis/git/repositories":
                    names = sorted(f[:-4] for f in os.listdir(forge.root) if f.endswith(".git"))
                    return self._json(
                        {
                            "value": [
                                {
                                    "name": n,
                                    "remoteUrl": "%s/git/%s.git" % (forge.base, n),
                                    "project": {"name": "Learning"},
                                }
                                for n in names
                            ]
                        }
                    )
                if path == "/azdo/myorg/Learning/_apis/git/repositories" and method == "POST":
                    return self._json({"name": body["name"], "remoteUrl": forge.create_bare(body["name"])}, 201)
                self._json({"message": "not found"}, 404)

            def _git(self, method):
                path_info = self.path.split("?")[0][len("/git") :]
                query = self.path.split("?", 1)[1] if "?" in self.path else ""
                env = dict(os.environ)
                env.update(
                    GIT_PROJECT_ROOT=forge.root,
                    GIT_HTTP_EXPORT_ALL="1",
                    PATH_INFO=path_info,
                    QUERY_STRING=query,
                    REQUEST_METHOD=method,
                    CONTENT_TYPE=self.headers.get("Content-Type", ""),
                    REMOTE_USER="octo",
                    REMOTE_ADDR="127.0.0.1",
                )
                data = b""
                if method == "POST":
                    data = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                    if self.headers.get("Content-Encoding") == "gzip":
                        env["HTTP_CONTENT_ENCODING"] = "gzip"
                proc = subprocess.run([forge.git, "http-backend"], input=data, env=env, capture_output=True)
                head, _, payload = proc.stdout.partition(b"\r\n\r\n")
                if not _:
                    head, _, payload = proc.stdout.partition(b"\n\n")
                status = 200
                headers = []
                for line in head.decode().splitlines():
                    k, _, v = line.partition(":")
                    if k.lower() == "status":
                        status = int(v.strip().split()[0])
                    elif k:
                        headers.append((k, v.strip()))
                self.send_response(status)
                for k, v in headers:
                    self.send_header(k, v)
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        return H
