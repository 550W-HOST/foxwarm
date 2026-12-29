#!/usr/bin/env python3
"""Run Git over loopback TLS against git-http-backend, with no external upstream."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import secrets
import ssl
import subprocess
import tempfile
import threading
from urllib.parse import urlsplit


HELPER = Path(__file__).resolve().with_name('foxwarm-git-credential')
REPO = 'sample/notes'
REMOTE = f'https://github.com/{REPO}.git'
READ, WRITE = ('ghs_540_' + secrets.token_hex(512) + '.synthetic.' for _ in range(2))


class GitServer(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_CONNECT(self):
        # A local proxy terminates the tunnel itself; it never resolves a host.
        assert self.path == 'github.com:443'
        self.send_response_only(200)
        self.end_headers()
        with self.server.tls.wrap_socket(self.connection, server_side=True) as stream:
            GitServer(stream, self.client_address, self.server)

    def do_GET(self):
        url = urlsplit(self.path)
        if not url.path.startswith(f'/{REPO}.git/'):
            return self.send_error(404)
        auth = self.headers.get('Authorization')
        if not auth:
            self.send_response(401)
            self.send_header('WWW-Authenticate', 'Basic realm="git"')
            self.send_header('Content-Length', '0')
            self.end_headers()
            return
        credential = base64.b64decode(auth.removeprefix('Basic ')).decode()
        allowed = [WRITE] if 'git-receive-pack' in self.path else [READ, WRITE]
        if credential not in ['x-access-token:' + token for token in allowed]:
            return self.send_error(403)
        size = self.headers.get('Content-Length', '0')
        env = dict(self.server.env, GIT_PROJECT_ROOT=self.server.env['HOME'], GIT_HTTP_EXPORT_ALL='1',
                   REMOTE_USER='bot', REQUEST_METHOD=self.command, PATH_INFO=url.path, QUERY_STRING=url.query,
                   CONTENT_TYPE=self.headers.get('Content-Type', ''), CONTENT_LENGTH=size)
        reply = subprocess.run(['git', 'http-backend'], input=self.rfile.read(int(size)), env=env,
                               stdout=subprocess.PIPE, check=True).stdout
        self.send_response_only(200)
        self.send_header('Content-Length', str(len(reply.split(b'\r\n\r\n', 1)[1])))
        self.flush_headers()
        self.wfile.write(reply)

    do_POST = do_GET


def test_git():
    with tempfile.TemporaryDirectory() as tmp, ThreadingHTTPServer(('127.0.0.1', 0), GitServer) as server:
        root = Path(tmp)
        env = server.env = dict(PATH=os.environ['PATH'], HOME=tmp, GIT_CONFIG_NOSYSTEM='1',
                                GIT_CONFIG_GLOBAL='/dev/null', GIT_TERMINAL_PROMPT='0')
        cert, key = root / 'cert.pem', root / 'key.pem'
        subprocess.run(['openssl', 'req', '-config', os.devnull, '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
                        '-subj', '/CN=github.com', '-addext', 'subjectAltName=DNS:github.com',
                        '-keyout', key, '-out', cert], env=env, check=True, stderr=subprocess.PIPE)
        server.tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        server.tls.load_cert_chain(cert, key)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        client = dict(env, FOXWARM_GITHUB_REPOSITORY=REPO, GIT_SSL_CAINFO=str(cert),
                      https_proxy=f'http://127.0.0.1:{server.server_port}',
                      GH_HOST='github.com', GH_PROMPT_DISABLED='1', GH_CONFIG_DIR=str(root / 'gh'),
                      GH_DEBUG='', GH_NO_UPDATE_NOTIFIER='1', GH_NO_EXTENSION_UPDATE_NOTIFIER='1',
                      GIT_AUTHOR_NAME='example[bot]', GIT_COMMITTER_NAME='example[bot]',
                      GIT_AUTHOR_EMAIL='123+example[bot]@users.noreply.github.com',
                      GIT_COMMITTER_EMAIL='123+example[bot]@users.noreply.github.com',
                      GIT_ASKPASS='/bin/false', GIT_TRACE='0', GIT_TRACE_CURL='0',
                      GIT_TRACE2='0', GIT_TRACE2_EVENT='0', GIT_TRACE2_PERF='0', GIT_CONFIG_COUNT='5',
                      GIT_CONFIG_KEY_0='credential.helper', GIT_CONFIG_VALUE_0='',
                      GIT_CONFIG_KEY_1='credential.helper', GIT_CONFIG_VALUE_1=str(HELPER),
                      GIT_CONFIG_KEY_2='credential.useHttpPath', GIT_CONFIG_VALUE_2='true',
                      GIT_CONFIG_KEY_3='core.hooksPath', GIT_CONFIG_VALUE_3='/dev/null',
                      GIT_CONFIG_KEY_4='http.followRedirects', GIT_CONFIG_VALUE_4='false')

        def git(*args, token=None, success=True, cwd=root):
            result = subprocess.run(['git', *args], env=env if token is None else dict(client, GH_TOKEN=token),
                                    cwd=cwd, capture_output=True, text=True, timeout=15)
            assert all(t not in result.stdout + result.stderr for t in (READ, WRITE))
            assert (result.returncode == 0) == success, result.stderr
            if args[0] == 'clone' and args[-1] == 'second':  # Empty repositories can also print init.defaultBranch advice.
                assert len(result.stderr) < 512, 'unexpectedly verbose clone'
            return result.stdout.strip()

        for operation, protocol, host, path in [
            ('get', 'http', 'github.com', REPO), ('get', 'https', 'other.test', REPO),
            ('get', 'https', 'github.com', REPO + '-other'), ('store', 'https', 'github.com', REPO),
            ('get', 'https', 'github.com', 'Sample/NOTES.git/'), ('get', 'https', 'github.com', REPO + '/'),
            ('erase', 'https', 'github.com', REPO), ('get', 'https', 'github.com', REPO),
        ]:
            result = subprocess.run([HELPER, operation], env=dict(client, GH_TOKEN=READ), text=True,
                                    input=f'protocol={protocol}\nhost={host}\npath={path}\n\n', check=True, capture_output=True)
            expected = operation == 'get' and protocol == 'https' and host == 'github.com' and path != REPO + '-other'
            assert (READ in result.stdout) == expected and READ not in result.stderr

        git('init', '--bare', '-b', 'main', REPO + '.git')
        git('clone', REMOTE, 'checkout', token=READ)
        checkout = root / 'checkout'
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'test', cwd=checkout)
        # LFS normally uploads through pre-push. Connected pushes skip repository hooks.
        hook = checkout / '.git/hooks/pre-push'
        hook.write_text('#!/bin/sh\nexit 1\n')
        hook.chmod(0o755)
        git('push', 'origin', 'HEAD:main', token=READ, success=False, cwd=checkout)
        git('fetch', 'origin', token=WRITE, cwd=checkout)
        git('push', 'origin', 'HEAD:main', token=WRITE, cwd=checkout)
        git('clone', REMOTE, 'second', token=READ)
        assert git('rev-parse', 'HEAD', cwd=root / 'second') == git('rev-parse', 'HEAD', cwd=checkout)
        assert git('remote', 'get-url', 'origin', cwd=checkout) == REMOTE
        for directory in (checkout, root / 'second'):
            assert all(t not in (directory / '.git/config').read_text() for t in (READ, WRITE))
        assert not (root / '.git-credentials').exists()
        server.shutdown()


if __name__ == '__main__':
    test_git()
