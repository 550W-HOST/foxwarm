#!/usr/bin/env python3
"""A dev-server stand-in for Node preview tests, listening on 127.0.0.1 only.

Usage: preview-upstream.py

Prints {"port": N} once listening. HTTP/1.1 with keep-alive. Routes:
  GET  /echo, POST /echo  the request line, headers and body as JSON
  GET  /redirect          302 to http://localhost:<port>/landed (and Content-Location)
  GET  /cookies           Set-Cookie for foxwarm_token, foxwarm_preview and app
  GET  /sse               three server-sent events, the last after /sse-release is requested
  GET  /sse-release       releases the held event
  GET  /ws                a WebSocket that echoes text messages and reports its Origin first
  GET  /big?n=BYTES       BYTES of a repeating pattern
Every other path answers 404.
"""
import asyncio
import base64
import hashlib
import json
import struct
import sys

release = None
port = 0


def response(status, reason, body=b"", headers=()):
    head = [f"HTTP/1.1 {status} {reason}", f"Content-Length: {len(body)}"]
    head.extend(f"{name}: {value}" for name, value in headers)
    return ("\r\n".join(head) + "\r\n\r\n").encode() + body


async def read_request(reader):
    line = await reader.readline()
    if not line:
        return None
    method, target, _ = line.decode().rstrip("\r\n").split(" ", 2)
    headers = []
    while True:
        raw = (await reader.readline()).decode().rstrip("\r\n")
        if not raw:
            break
        name, _, value = raw.partition(":")
        headers.append((name.strip(), value.strip()))
    lookup = {name.lower(): value for name, value in headers}
    body = b""
    if "content-length" in lookup:
        body = await reader.readexactly(int(lookup["content-length"]))
    elif lookup.get("transfer-encoding", "").lower() == "chunked":
        while True:
            size = int((await reader.readline()).strip(), 16)
            if size == 0:
                await reader.readline()
                break
            body += await reader.readexactly(size)
            await reader.readline()
    return method, target, headers, lookup, body


async def websocket(reader, writer, lookup):
    accept = base64.b64encode(hashlib.sha1(
        (lookup["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode()).digest()).decode()
    writer.write(("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                  f"Sec-WebSocket-Accept: {accept}\r\n\r\n").encode())

    def frame(opcode, payload):
        size = len(payload)
        if size < 126:
            header = struct.pack("!BB", 0x80 | opcode, size)
        elif size < 65536:
            header = struct.pack("!BBH", 0x80 | opcode, 126, size)
        else:
            header = struct.pack("!BBQ", 0x80 | opcode, 127, size)
        return header + payload

    writer.write(frame(1, json.dumps({"origin": lookup.get("origin"), "host": lookup.get("host")}).encode()))
    await writer.drain()
    while True:
        first, second = await reader.readexactly(2)
        opcode = first & 0x0F
        size = second & 0x7F
        if size == 126:
            size = struct.unpack("!H", await reader.readexactly(2))[0]
        elif size == 127:
            size = struct.unpack("!Q", await reader.readexactly(8))[0]
        mask = await reader.readexactly(4) if second & 0x80 else b"\0\0\0\0"
        payload = bytes(b ^ mask[i % 4] for i, b in enumerate(await reader.readexactly(size)))
        if opcode == 8:
            writer.write(frame(8, payload[:2]))
            await writer.drain()
            return
        if opcode == 9:
            writer.write(frame(10, payload))
        elif opcode == 1:
            writer.write(frame(1, b"echo:" + payload))
        await writer.drain()


async def handle(reader, writer):
    global release
    try:
        while True:
            request = await read_request(reader)
            if request is None:
                return
            method, target, headers, lookup, body = request
            path = target.split("?", 1)[0]
            if path == "/ws" and lookup.get("upgrade", "").lower() == "websocket":
                await websocket(reader, writer, lookup)
                return
            if path == "/echo":
                payload = json.dumps({"method": method, "target": target, "headers": headers,
                                      "body": body.decode("utf-8", "replace")}).encode()
                writer.write(response(200, "OK", payload, [("Content-Type", "application/json")]))
            elif path == "/redirect":
                writer.write(response(302, "Found", b"", [
                    ("Location", f"http://localhost:{port}/landed?x=1"),
                    ("Content-Location", f"http://127.0.0.1:{port}/content"),
                ]))
            elif path == "/cookies":
                writer.write(response(200, "OK", b"cookies", [
                    ("Set-Cookie", "foxwarm_token=upstream; Path=/"),
                    ("Set-Cookie", "foxwarm_preview=upstream; Path=/"),
                    ("Set-Cookie", "app=1; Path=/"),
                ]))
            elif path == "/sse":
                release = asyncio.Event()
                writer.write(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n"
                             b"Transfer-Encoding: chunked\r\n\r\n")
                for data in (b"data: one\n\n", b"data: two\n\n"):
                    writer.write(b"%x\r\n%s\r\n" % (len(data), data))
                    await writer.drain()
                await release.wait()
                data = b"data: three\n\n"
                writer.write(b"%x\r\n%s\r\n0\r\n\r\n" % (len(data), data))
            elif path == "/sse-release":
                if release is not None:
                    release.set()
                writer.write(response(200, "OK", b"released"))
            elif path == "/big":
                size = int(target.split("n=", 1)[1])
                pattern = bytes(range(256))
                payload = (pattern * (size // 256 + 1))[:size]
                writer.write(response(200, "OK", payload, [("Content-Type", "application/octet-stream")]))
            else:
                writer.write(response(404, "Not Found", b"upstream 404"))
            await writer.drain()
    except (ConnectionError, asyncio.IncompleteReadError):
        pass
    finally:
        writer.close()


async def main():
    global port
    server = await asyncio.start_server(handle, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    sys.stdout.write(json.dumps({"port": port}) + "\n")
    sys.stdout.flush()
    async with server:
        await server.serve_forever()


asyncio.run(main())
