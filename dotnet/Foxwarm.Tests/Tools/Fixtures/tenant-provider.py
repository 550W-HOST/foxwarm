"""Executable Provider fixture with separate tenant inventories and a persistent service."""
import json
import fcntl
import os
import pathlib
import shutil
import subprocess
import sys
import threading
import time

root, mode = pathlib.Path(sys.argv[1]), sys.argv[2]
# Pin this invocation to the opened store even if its configured path is replaced.
os.chdir(root)
root = pathlib.Path('.')
request = json.loads(sys.stdin.readline())
tenant = request.get('tenantId')
assert tenant is None or type(tenant) is int
operation = request['operation']
workspace = root / ('legacy' if tenant is None else str(tenant))

def record(message):
    with (root / 'calls.jsonl').open('a') as out:
        out.write(json.dumps(message) + '\n')

def send(value):
    print(json.dumps(value), flush=True)

def node(name):
    return dict(id=name, type='fixture', availability='ready', filesystem='read', defaultCwd='/work',
                exec=True, execStop=True, services={'vscode-fs': 1})

record(request)
notes = root / ('stderr-' + str(tenant) + '-' + operation)
if notes.exists():
    sys.stderr.buffer.write(notes.read_bytes())
    sys.stderr.buffer.flush()
identity = {key: request[key] for key in ('protocol', 'requestId', 'providerId', 'operation')}
if tenant is not None:
    identity['tenantId'] = tenant + 1 if (root / ('mismatch-' + operation)).exists() else tenant
if 'resourceNamespace' in request:
    identity['resourceNamespace'] = ('different' if (root / ('wrong-namespace-' + operation)).exists()
                                     else request['resourceNamespace'])
body = request.get('request', {})
destination = (root / 'resource-namespace').read_text() if mode == 'extended' else None
retired = root / ('retired-' + str(tenant))

def refuse(reason):
    send(dict(identity, ok=False, error={'code': 'REFUSED', 'message': reason}))
    sys.exit(0)

def live_handle():
    handle = (root / ('live-' + str(tenant))).open('a')
    fcntl.flock(handle, fcntl.LOCK_SH)
    return handle

if operation != 'describe':
    if tenant is not None and (destination is None or request.get('resourceNamespace') != destination):
        refuse('Backing store changed')
    guard = (root / ('guard-' + str(tenant))).open('a')
    fcntl.flock(guard, fcntl.LOCK_EX)
    if operation != 'retire-tenant':
        if retired.exists():
            refuse('Tenant retired')
        workspace.mkdir(exist_ok=True)
if operation == 'describe':
    if mode == 'broken':
        sys.exit(1)
    result = dict(label='fixture', description='tenant-aware fixture', lifecycle=['create', 'ensure', 'inspect', 'destroy'])
    if (root / 'port-publishing').exists():
        result['portPublishing'] = True
    zone_flag = root / ('create-time-zone-' + request['providerId'])
    if zone_flag.exists():
        result['createTimeZone'] = json.loads(zone_flag.read_text())
    if mode == 'extended':
        result['tenancy'] = 'per-tenant'
        if tenant is not None:
            result['resourceNamespace'] = destination
elif operation == 'retire-tenant':
    if tenant is None or destination is None:
        refuse('Not a tenant namespace')
    retired.touch()
    with (root / ('live-' + str(tenant))).open('a') as live:
        fcntl.flock(live, fcntl.LOCK_EX)
        if workspace.exists():
            shutil.rmtree(workspace)
    result = {'retired': True}
elif operation == 'list':
    result = dict(nodes=[node(p.stem) for p in sorted(workspace.glob('*.node'))])
elif operation in ('create', 'ensure', 'inspect', 'destroy'):
    name = body.get('nodeId', 'allocated')
    if operation == 'destroy':
        (workspace / (name + '.node')).unlink()
        result = {'nodeId': name}
    else:
        if operation != 'inspect':
            (workspace / (name + '.node')).touch()
        result = {'node': node(name)}
elif operation in ('port-list', 'port-publish', 'port-unpublish'):
    assert (root / 'port-publishing').exists()
    name = body['nodeId']
    assert (workspace / (name + '.node')).is_file()
    path = workspace / (request['providerId'] + '.ports')
    inventory = json.loads(path.read_text()) if path.exists() else {}
    ports = inventory.setdefault(name, [])
    total = sum(len(items) for items in inventory.values())
    if operation == 'port-list':
        result = dict(ports=ports, total=total)
    else:
        port, protocol = body['port'], body['protocol']
        found = next((p for p in ports if p['port'] == port and p['protocol'] == protocol), None)
        if operation == 'port-unpublish':
            if found:
                ports.remove(found)
            result = dict(removed=found is not None)
        elif found:
            result = found
        else:
            if 'limit' in body and total >= body['limit']:
                refuse('Port limit reached')
            result = dict(port=port, protocol=protocol, publicHost='ports.example.test', publicPort=41000 + total)
            ports.append(result)
        path.write_text(json.dumps(inventory))
        if operation == 'port-publish':
            result = dict(result, warning='Listen on 0.0.0.0.')
elif operation == 'connect':
    live = live_handle()
    guard.close()
    def watch_retirement():
        while not retired.exists():
            time.sleep(.05)
        os._exit(0)
    threading.Thread(target=watch_retirement, daemon=True).start()
    send(dict(identity, ok=True, result={'nodeId': body['nodeId'], 'services': {'vscode-fs': 1}}))
    for line in sys.stdin:
        frame = json.loads(line)
        record(frame)
        assert 'tenantId' not in frame
        if frame['type'] == 'node_service_request':
            reply = {'type': 'node_service_response', 'requestId': frame['requestId'], 'result': {'owner': tenant}}
            send(reply)
    sys.exit(0)
elif operation == 'exec-start':
    until = time.monotonic() + 5
    while (root / 'hold-start').exists() and time.monotonic() < until:
        time.sleep(0.015)
    result = dict(ref='opaque-job', cwd='/work', outputPath='/log')
    if body['command'] == 'wait for retirement':
        with live_handle() as live:
            child = subprocess.Popen([sys.executable, '-c',
                'import pathlib,sys,time\nend=time.monotonic()+60\n'
                'while not pathlib.Path(sys.argv[1]).exists() and time.monotonic()<end: time.sleep(.025)\n'
                'pathlib.Path(sys.argv[2]).touch()', str(retired), str(root / ('stopped-' + str(tenant)))],
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                pass_fds=(live.fileno(),))
            result['pid'] = child.pid
elif operation == 'exec-poll':
    result = dict(state='finished', exitCode=0) if (workspace / 'job-ended').exists() else dict(state='running')
elif operation == 'exec-stop':
    (workspace / 'job-ended').touch()
    result = dict(state='stopped')
elif operation == 'filesystem':
    result = dict(type='file', size=0)
else:
    raise ValueError(operation)
if operation == 'describe':
    detail = root / ('diagnostic-' + str(tenant))
    print('fixture diagnostic' + (' ' + detail.read_text() if detail.exists() else ''), file=sys.stderr)
    if mode == 'duplicate':
        print(json.dumps(dict(identity, ok=True))[:-1] + ',"result":{"label":"first","label":"second"}}')
        sys.exit(0)
if (root / ('lose-' + operation)).exists():
    sys.exit(1)
send(dict(identity, ok=True, result=result))
