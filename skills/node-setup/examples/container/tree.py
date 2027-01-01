"""Opt-in local Docker tree profiles. Only the host adapter touches the XFS mount."""
import contextlib
import fcntl
import json
import os
from pathlib import Path
import re
import subprocess
import sys


class ProviderError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


RESOURCES = ('milliCpu', 'memoryMiB', 'diskMiB', 'nodes')
ZERO = dict.fromkeys(RESOURCES, 0)


def check(condition, message):
    if not condition:
        raise ProviderError('ConfigurationError', message)


def validate(config):
    tree = config['tree']
    check(isinstance(tree, dict) and set(tree) <= {'directory', 'firstProject', 'network', 'sharedReadOnly'},
          'tree accepts directory, firstProject, network and sharedReadOnly.')
    check(config['engine'] == ['docker'] and not config['engineEnv'], 'Tree profiles require local Docker.')
    for key in ('directory', 'sharedReadOnly'):
        if key in tree or key == 'directory':
            path = tree.get(key)
            check(isinstance(path, str) and re.fullmatch(r'/[A-Za-z0-9_./-]+', path) and str(Path(path).resolve()) == path
                  and path != '/', 'Choose an absolute host directory without spaces or links for ' + key + '.')
    check(type(tree.get('firstProject')) is int and 1 <= tree['firstProject'] <= 2147483400,
          'Reserve a positive XFS project ID range for this Provider.')
    network = tree.setdefault('network', 'none')
    check(isinstance(network, str) and re.fullmatch(r'[a-zA-Z0-9][a-zA-Z0-9._-]*', network)
          and network != 'host', 'Choose none or a dedicated Docker network.')
    for profile in config['profiles'].values():
        check(re.fullmatch(r'[1-9][0-9]*:[1-9][0-9]*', profile.get('user') or '') and profile['workdir'] == '/workspace',
              'Tree profiles require numeric non-root uid:gid and /workspace.')
        check('runtime' not in profile and not profile['services'], 'Tree mode uses the default Docker runtime without Code services.')
        check(type(profile.get('diskMiB')) is int and profile['diskMiB'] > 0 and profile.get('pids')
              and re.fullmatch(r'[1-9][0-9]*[mM]', profile.get('memory') or '') and profile.get('cpus')
              and float(profile['cpus'] * 1000).is_integer(),
              'Tree profiles need cpus in whole millicores, memory in m, pids and positive diskMiB.')
        reserve = profile.setdefault('children', ZERO)
        check(isinstance(reserve, dict) and set(reserve) == set(RESOURCES)
              and all(type(n) is int and n >= 0 for n in reserve.values()),
              'children requires nonnegative integers for milliCpu, memoryMiB, diskMiB and nodes.')


def allocation(profile):
    own = {'milliCpu': round(profile['cpus'] * 1000), 'memoryMiB': int(profile['memory'][:-1]),
           'diskMiB': profile['diskMiB'], 'nodes': 1}
    # Each child pays for its entire subtree up front. The running parent's own limits never change.
    return {k: own[k] + profile['children'][k] for k in RESOURCES}


def admit(items, provider_id, parent, charge, max_nodes):
    if parent is None:
        used = sum(item['charge']['nodes'] for item in items if not item['parent'])
        if used + charge['nodes'] > max_nodes:
            raise ProviderError('NodeLimit', 'The Provider has no room for this team reservation.')
        return
    root = next((item for item in items if provider_id + '/' + item['node'] == parent), None)
    if not root:
        raise ProviderError('ParentUnavailable', 'The requested parent container is missing.')
    for resource in RESOURCES:
        used = sum(item['charge'][resource] for item in items if item['parent'] == parent)
        if used + charge[resource] > root['reserve'][resource]:
            raise ProviderError('QuotaExceeded', 'Not enough ' + resource + ' in the parent reservation.')


def admin(*args):
    result = subprocess.run(['sudo', '-n', *args], stdin=subprocess.DEVNULL, capture_output=True,
                            env={**os.environ, 'LC_ALL': 'C'}, text=True)
    if result.returncode:
        print(result.stderr or result.stdout, file=sys.stderr, end="")
        raise ProviderError('VolumeError', 'Cannot administer the configured XFS workspace. Check permissions and quotas.')
    return result.stdout


def quota(tree, *commands):
    return admin('xfs_quota', '-x', *(arg for cmd in commands for arg in ('-c', cmd)), tree['mount'])


def directory(tree, project):
    return Path(tree['directory']) / ('foxwarm-' + str(project))


def release(tree, project):
    path = directory(tree, project)
    if path.exists():
        admin('rm', '-rf', '--one-file-system', '--', str(path))
    quota(tree, f'limit -p bhard=0 {project}', f'limit -p bhard=0 {project + 100}')


@contextlib.contextmanager
def locked(engine, config):
    tree = config['tree']
    # One dedicated mount and nonoverlapping project range per Provider. Preserve the lock
    # in engine children if the request process exits before the Docker client.
    mount = subprocess.check_output(['findmnt', '-n', '-o', 'TARGET', '-T', tree['directory']], text=True).strip()
    check(mount and Path(mount).is_dir(), 'Cannot resolve the XFS mount.')
    tree['mount'] = mount
    with (Path(tree['directory']) / '.foxwarm.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        engine.lock_fd = lock.fileno()
        try:
            yield
        finally:
            engine.lock_fd = None


def prepare(engine, config, provider_id, request, profile, items, labels):
    tree = config['tree']
    parent = request['context'].get('parentNode')
    charge = allocation(profile)
    admit(items, provider_id, parent, charge, config['maxNodes'])
    code, output = engine.run(['image', 'inspect', '--format', '{{json .Config.Volumes}}', profile['image']])
    check(not code and not json.loads(output), 'Use a local image without implicit volumes.')
    code, output = engine.run(['info', '--format', '{{.CgroupVersion}} {{json .SecurityOptions}}'])
    check(not code and output.startswith(b'2 ') and b'rootless' not in output and b'userns' not in output,
          'Tree mode requires rootful Docker with cgroup v2 and host UID mapping.')
    check('Enforcement: ON' in quota(tree, 'state -p'), 'Enable XFS project quota enforcement on the workspace mount.')
    occupied = {item['project'] for item in items}
    first = tree['firstProject']
    # The dedicated directory belongs to this Provider. Only reach here with a successful
    # full inventory (including stopped containers) under the same lock as docker run.
    for n in range(first, first + 100):
        if n not in occupied and directory(tree, n).exists():
            release(tree, n)
    project = next(n for n in range(first, first + config['maxNodes']) if n not in occupied)
    path = directory(tree, project)
    path.mkdir(mode=0o700)
    engine.new_project = project
    labels.update(project=str(project), parent=parent or '', charge=json.dumps(charge), reserve=json.dumps(profile['children']))

    args = ['--read-only', '--memory-swap', profile['memory'], '--log-driver', 'none',
            '--tmpfs', '/tmp:rw,nosuid,nodev,size=32m', '--env', 'HOME=/workspace']
    # A full workspace must not prevent the supervisor from recording an exit or starting rm.
    for name, destination, number, disk in [('work', '/workspace', project, profile['diskMiB']),
                                            ('state', '/var/tmp', project + 100, 64)]:
        folder = path / name
        folder.mkdir(mode=0o700)
        quota(tree, f'project -s -p {folder} {number}', f'limit -p bhard={disk}m {number}')
        admin('chown', profile['user'], str(folder))
        args += ['--mount', f'type=bind,src={folder},dst={destination},bind-recursive=disabled']
    if 'sharedReadOnly' in tree:
        args += ['--mount', 'type=bind,src=' + tree['sharedReadOnly'] + ',dst=/shared,readonly,bind-recursive=disabled']
    return args
