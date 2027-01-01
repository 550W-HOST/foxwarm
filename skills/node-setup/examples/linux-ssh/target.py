"""Target-side helper sent over SSH or a container engine's exec; no Foxwarm installation or daemon required."""
import base64
from datetime import datetime, timezone
import errno
import fcntl
import hashlib
import heapq
import json
import os
from pathlib import Path
import re
import select
import shlex
import shutil
import signal
import stat
import struct
import subprocess
import sys
import termios
import time
import uuid


def timestamp():
    return datetime.now(timezone.utc).isoformat()


def atomic_json(path, value):
    temporary = str(path) + ".tmp"
    Path(temporary).write_text(json.dumps(value), encoding="utf-8")
    os.replace(temporary, path)


def identity(pid):
    """PID reuse and reboot must not identify an unrelated execution as running."""
    try:
        fields = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
        if fields[0] == "Z":
            return None
        return {"start": fields[19], "boot": Path("/proc/sys/kernel/random/boot_id").read_text().strip()}
    except (FileNotFoundError, ProcessLookupError):
        return None


def resolve(value, cwd):
    return os.path.abspath(os.path.join(cwd, os.path.expanduser(value)))


def file_stat(value):
    mode = value.st_mode
    kind = "file" if stat.S_ISREG(mode) else "directory" if stat.S_ISDIR(mode) else "symlink" if stat.S_ISLNK(mode) else "other"
    return {"kind": kind, "size": value.st_size, "modifiedAtMs": value.st_mtime * 1000}


def filesystem(request, default_cwd, state_dir):
    cwd = resolve(request.get("context", {}).get("cwd", default_cwd), os.getcwd())
    path = resolve(request["path"], cwd)
    operation = request["operation"]
    if operation in ('stat', 'read') and Path(path).name == 'output.log' and Path(path).parent.parent == state_dir:
        if not os.path.exists(path):
            raise FileNotFoundError(errno.ENOENT, EXPIRED)
    if operation == "parent":
        return {"path": os.path.dirname(path)}
    if operation == "stat":
        info = os.stat(path)
        if info.st_size == 0:
            acknowledge(path, state_dir)
        return file_stat(info)
    if operation == "read":
        offset, count = request["offset"], request["count"]
        if not isinstance(offset, int) or offset < 0 or not isinstance(count, int) or count < 0 or count > 1024 * 1024:
            raise ValueError("Invalid bounded file read.")
        with open(path, "rb") as stream:
            stream.seek(offset)
            data = stream.read(count)
            if data and offset + len(data) >= os.fstat(stream.fileno()).st_size:
                acknowledge(path, state_dir)
            return {"dataBase64": base64.b64encode(data).decode("ascii")}
    if operation == "readdir":
        return [{"name": entry.name, **file_stat(entry.stat(follow_symlinks=False))} for entry in os.scandir(path)]
    if operation == "write":
        flag = request["flag"]
        if flag not in ("w", "wx", "a"):
            raise ValueError("Invalid write flag.")
        with open(path, {"wx": "xb", "w": "wb", "a": "ab"}[flag]) as stream:
            stream.write(base64.b64decode(request["contentBase64"], validate=True))
        return None
    if operation == "mkdir":
        os.makedirs(path, exist_ok=True)
        return None
    if operation == "remove":
        try:
            if os.path.isdir(path) and not os.path.islink(path):
                shutil.rmtree(path)
            else:
                os.unlink(path)
        except FileNotFoundError:
            pass
        return None
    raise ValueError("Unsupported filesystem operation.")


MIB = 1024 * 1024
DAY = 24 * 3600  # Main retires pending notifications after 24 hours.
EXPIRED = ('Execution records are no longer available. Completed logs expire after 24 hours '
           'or sooner under storage pressure.')


def acknowledge(path, state_dir):
    # Main asks for the log after receiving a terminal poll. A lost poll response alone
    # must not make a result disposable. Empty logs have only a stat, no byte read.
    log = Path(path)
    if log.name == 'output.log' and log.parent.parent == state_dir:
        try:
            (log.parent / 'polled').rename(log.parent / 'collected')
        except OSError:
            pass  # A failed receipt update must not prevent a successful log read.


def abandoned(directory):
    for name in ('process.json', 'shell.json'):
        path = directory / name
        try:
            process = json.loads(path.read_text())
        except FileNotFoundError:
            continue  # A failed launch can leave only part of the directory.
        if process.get('identity') and identity(process['pid']) == process['identity']:
            return False
    return True


def records(root, now):
    with os.scandir(root) as entries:
        for entry in entries:
            if entry.name.startswith('runner-') and re.fullmatch(r'runner-[0-9a-f]{64}\.py', entry.name):
                try:
                    if now - entry.stat(follow_symlinks=False).st_mtime >= DAY:
                        os.unlink(entry.path)
                except FileNotFoundError:
                    pass
                continue
            if len(entry.name) != 36 or not entry.is_dir(follow_symlinks=False):
                continue
            try:
                if str(uuid.UUID(entry.name)) != entry.name:
                    continue
                directory = Path(entry.path)
                try:
                    status = (directory / 'status.json').stat()
                except FileNotFoundError:
                    # A killed supervisor cannot publish status. Keep its tail files for
                    # diagnostics and never remove them while its shell is still alive.
                    if now - entry.stat().st_mtime >= DAY and abandoned(directory):
                        shutil.rmtree(directory, ignore_errors=True)
                    continue
                age = now - status.st_mtime
                # Legacy helpers recorded no delivery information. Their completion time
                # gives an upper bound on the end of the Core tracking window.
                if age < DAY and not (directory / 'collected').exists():
                    continue
                log = (directory / 'output.log').stat()
                yield status.st_mtime, directory, 4096 + 512 * (log.st_blocks + status.st_blocks)
            except (FileNotFoundError, ValueError):
                continue


def discard(directory):
    # The log inode stays put across the process.json -> polled -> collected renames.
    # Check only eviction candidates, and never wait for a background writer.
    try:
        with (directory / 'output.log').open('rb') as log:
            fcntl.flock(log, fcntl.LOCK_EX | fcntl.LOCK_NB)
            shutil.rmtree(directory)
        return True
    except (BlockingIOError, FileNotFoundError):
        return False


def reclaim(root, emergency=False):
    """Stream old directories, keeping only the newest bounded set in memory."""
    now = time.time()
    volume = os.statvfs(root)
    budget = min(256 * MIB, volume.f_blocks * volume.f_frsize * 3 // 8)
    count = 1024 if budget < 64 * MIB else 8192
    kept, total, removed = [], 0, 0
    for finished, directory, size in records(root, now):
        if emergency and now - finished < 3600 and volume.f_bavail * volume.f_frsize >= MIB:
            continue
        if emergency or now - finished >= DAY:
            if discard(directory):
                removed += 1
            if emergency and removed >= 64:
                break
            continue
        heapq.heappush(kept, (finished, directory, size))
        total += size
        while total > budget or len(kept) > count:
            _, victim, charge = heapq.heappop(kept)
            discard(victim)
            total -= charge


def maintain(root, size):
    # Called by the detached supervisor *after* publication. Never make a command wait
    # for a large legacy inventory. Concurrent completions can skip an ongoing sweep.
    fd = os.open(root, os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        marker = root / '.retention'
        try:
            started, count, written = json.loads(marker.read_text())
        except (FileNotFoundError, ValueError):
            started = count = written = 0
        count += 1
        written += size
        if count >= 64 or written >= 8 * MIB or time.time() - started >= 900:
            reclaim(root)
            started, count, written = time.time(), 0, 0
        atomic_json(marker, [started, count, written])
    except OSError:
        # Maintenance cannot change a completed command's outcome.
        pass
    finally:
        os.close(fd)


def log_limit(volume):
    return min(64 * MIB, max(4 * MIB, volume.f_blocks * volume.f_frsize // 16))


class CommandLog:
    """Publish an append-only prefix. Only the separate live tail files rotate."""
    def __init__(self, directory, output):
        self.output = output
        self.current = directory / 'tail.log'
        self.previous = directory / 'tail.previous.log'
        # XFS reports project limits on inheriting directories, not regular files.
        self.segment = log_limit(os.statvfs(directory)) // 4
        self.head = 2 * self.segment - 512  # Leave room for both notices.
        self.length = 0
        self.tail = None
        self.last_newline = self.previous_newline = self.boundary = False

    def write(self, data):
        if self.length < self.head:
            prefix = data[:self.head - self.length]
            self.output.write(prefix)
            self.length += len(prefix)
            data = data[len(prefix):]
        if not data:
            return
        if self.tail is None:
            self.output.write(b'\n[foxwarm: while running, see tail.previous.log and tail.log in this directory for recent output]\n')
            self.tail = self.current.open('wb')
        self.length += len(data)
        while data:
            room = self.segment - self.tail.tell()
            if not room:
                self.tail.close()
                self.boundary, self.previous_newline = self.previous_newline, self.last_newline
                os.replace(self.current, self.previous)
                self.tail = self.current.open('wb')
                room = self.segment
            block = data[:room]
            self.tail.write(block)
            self.tail.flush()
            self.last_newline = block.endswith(b'\n')
            data = data[room:]

    def finish(self):
        if self.tail is None:
            return
        self.tail.close()
        paths = [path for path in (self.previous, self.current) if path.exists()]
        omitted = self.length - self.head - sum(path.stat().st_size for path in paths)
        skip = 0
        if omitted and not self.boundary:
            # Find a whole line even across the rotation boundary. A single line can
            # exceed the entire ring; in that case keep the suffix as bytes.
            for path in paths:
                with path.open('rb') as source:
                    for block in iter(lambda: source.read(65536), b''):
                        end = block.find(b'\n')
                        if end >= 0:
                            skip += end + 1
                            break
                        skip += len(block)
                    else:
                        continue
                    break
            if omitted + skip == self.length - self.head:
                skip = 0
        self.output.write(f'[foxwarm: {omitted + skip} bytes omitted from the middle]\n'.encode())
        for path in paths:
            with path.open('rb') as source:
                offset = min(skip, path.stat().st_size)
                skip -= offset
                source.seek(offset)
                shutil.copyfileobj(source, self.output)
            path.unlink()


def capture(process, log, publish):
    """Report the shell promptly, then keep draining stdout inherited by services."""
    failed = False
    stream = process.stdout
    poller = select.poll()
    poller.register(stream, select.POLLIN)

    def read(count=65536):
        nonlocal failed
        data = os.read(stream.fileno(), count)
        if data and not failed:
            try:
                log.write(data)
            except OSError:
                # A storage failure must not close the pipe or stall the command.
                failed = True
        return len(data)

    # A silent descendant can keep stdout open long after the shell exits.
    # Wake on SIGCHLD as well as pipe activity without a periodic timeout.
    wake, notify = os.pipe2(os.O_NONBLOCK | os.O_CLOEXEC)
    previous = signal.signal(signal.SIGCHLD, lambda *_: None)
    old_fd = signal.set_wakeup_fd(notify)
    poller.register(wake, select.POLLIN)
    try:
        while process.poll() is None:
            for fd, _ in poller.poll():
                if fd == wake:
                    os.read(wake, 4096)
                elif not read():
                    process.wait()
                    break
    finally:
        signal.set_wakeup_fd(old_fd)
        signal.signal(signal.SIGCHLD, previous)
        poller.unregister(wake)
        os.close(wake)
        os.close(notify)
    code = process.wait()
    events = poller.poll(0)
    inherited = not events or not (events[0][1] & select.POLLHUP)
    if inherited:
        # Drain exactly the bytes already queued, even with a continuous writer.
        queued = struct.unpack('i', fcntl.ioctl(stream, termios.FIONREAD, bytes(4)))[0]
        while queued:
            size = read(min(queued, 65536))
            if not size:
                break
            queued -= size
        # Keep the log live through EOF and final assembly, even after Main has
        # collected the status and a day has passed. Closing it releases the lock.
        fcntl.flock(log.output, fcntl.LOCK_SH)
        try:
            publish(code, failed)
        except OSError:
            # Even if there is no space left for status, don't break a live service's pipe.
            failed = True
    while read():
        pass
    stream.close()
    if not failed:
        try:
            log.finish()
        except OSError:
            failed = True
    if not inherited:
        publish(code, failed)


def run_command(directory):
    """A detached supervisor records shell completion after the transport request exits."""
    Path('/proc/self/comm').write_text('foxwarm-exec')
    directory = Path(directory)
    status = directory / 'status.json'

    def publish(code, truncated):
        cwd_file = directory / 'cwd.txt'
        cwd = cwd_file.read_text() if cwd_file.exists() else None
        if cwd and cwd.endswith('\n'):
            cwd = cwd[:-1]
        result = {'state': 'finished', 'exitCode': code if code >= 0 else 128 - code, 'finishedAt': timestamp()}
        if truncated:
            result['error'] = 'Could not store all command output. Check free space or redirect large outputs to a workspace file.'
        if cwd:
            result['cwd'] = cwd
        try:
            atomic_json(status, result)
        except OSError as error:
            if error.errno not in (errno.ENOSPC, errno.EDQUOT):
                raise
            release_reserve(directory.parent)
            atomic_json(status, result)
        replenish(directory.parent)
        for name in ('command.sh', 'cwd.txt'):
            try:
                (directory / name).unlink()
            except FileNotFoundError:
                pass

    try:
        with open(directory / 'output.log', 'ab', buffering=0) as output:
            environment = dict(os.environ)
            environment.pop('fw_agentdir', None)
            environment.pop('fw_tmp', None)
            # The shell leads its own process group, so exec-stop can end the command without this supervisor.
            process = subprocess.Popen(['/bin/bash', str(directory / 'command.sh')], start_new_session=True,
                                       stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=environment)
            try:
                atomic_json(directory / 'shell.json', {'pid': process.pid, 'identity': identity(process.pid)})
            except OSError:
                # The shell already owns the write end. Keep its reader even on ENOSPC.
                pass
            capture(process, CommandLog(directory, output), publish)
    except Exception:
        if not status.exists():
            atomic_json(status, {'state': 'finished', 'exitCode': None, 'finishedAt': timestamp(), 'error': 'Command supervisor failed.'})
    try:
        (directory / 'shell.json').unlink()
    except FileNotFoundError:
        pass
    maintain(directory.parent, (directory / 'output.log').stat().st_size)


def release_reserve(root):
    try:
        (root / '.reserve').unlink()
    except FileNotFoundError:
        pass


def replenish(root):
    # Keep real blocks for publishing status and launching a cleanup command.
    reserve = root / '.reserve'
    if reserve.exists():
        return
    volume = os.statvfs(root)
    if volume.f_bavail * volume.f_frsize < 2 * MIB:
        return
    try:
        with reserve.open('xb') as stream:
            stream.write(bytes(MIB))
    except FileExistsError:
        pass
    except OSError:
        release_reserve(root)


def runner(state_dir):
    # Publish complete source atomically. Concurrent writers for a digest have identical bytes.
    source = SOURCE.encode('utf-8')
    path = state_dir / ('runner-' + hashlib.sha256(source).hexdigest() + '.py')
    try:
        os.utime(path)
    except FileNotFoundError:
        temporary = state_dir / ('.runner-' + str(uuid.uuid4()))
        try:
            temporary.write_bytes(source)
            os.replace(temporary, path)
        finally:
            if temporary.exists():
                temporary.unlink()
    return path


def start(request, cwd, state_dir):
    cwd = resolve(request.get("cwd", cwd), os.getcwd())
    if not os.path.isdir(cwd):
        raise NotADirectoryError(errno.ENOTDIR, "Command working directory does not exist.")
    if not isinstance(request.get("command"), str) or not request["command"].strip():
        raise ValueError("Command must be a non-empty string.")
    # Foxwarm sends env only to Nodes that declare execEnv: stored secret values for this command.
    variables = request.get("env", {})
    if not isinstance(variables, dict) or not all(isinstance(k, str) and isinstance(v, str) for k, v in variables.items()):
        raise ValueError("Command environment must map names to text.")
    state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    volume = os.statvfs(state_dir)
    if volume.f_bavail * volume.f_frsize < MIB:
        release_reserve(state_dir)
    else:
        replenish(state_dir)
    # Allow room for one full log and the temporary duplicate tail during assembly.
    if volume.f_bavail * volume.f_frsize < log_limit(volume) * 3 // 2 + MIB or (volume.f_files and volume.f_favail < 128):
        reclaim(state_dir, emergency=True)
    script_path = runner(state_dir)
    ref = str(uuid.uuid4())
    directory = state_dir / ref
    directory.mkdir(mode=0o700)
    cwd_path = shlex.quote(str(directory / "cwd.txt"))
    # Use a separately quoted trap body so target paths are shell data, never code.
    trap = "foxwarm_exit=$?; pwd > " + cwd_path + '; exit "$foxwarm_exit"'
    script = "#!/bin/bash\ntrap " + shlex.quote(trap) + " EXIT\n" + request["command"]
    if not script.endswith("\n"):
        script += "\n"
    (directory / "command.sh").write_text(script, encoding="utf-8")
    (directory / "output.log").touch(mode=0o600)
    # The values pass only through the supervisor's environment to the command, never to a file.
    process = subprocess.Popen([sys.executable, "-I", str(script_path), "--run", str(directory)], cwd=cwd,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True,
                               env=dict(os.environ, **variables))
    started = timestamp()
    atomic_json(directory / "process.json", {"pid": process.pid, "identity": identity(process.pid)})
    return {"ref": "process:" + ref, "outputPath": str(directory / "output.log"), "cwd": cwd, "startedAt": started, "pid": process.pid}


def job_directory(request, state_dir):
    reference = request["ref"]
    if not isinstance(reference, str) or not reference.startswith("process:"):
        raise ValueError("Invalid execution reference.")
    ref = reference[len("process:"):]
    try:
        if str(uuid.UUID(ref)) != ref:
            raise ValueError()
    except (ValueError, AttributeError):
        raise ValueError("Invalid execution reference.")
    return state_dir / ref


def terminal(directory):
    result = json.loads((directory / 'status.json').read_text())
    try:
        (directory / 'process.json').rename(directory / 'polled')
    except OSError:
        pass
    return result


def poll(request, state_dir):
    directory = job_directory(request, state_dir)
    try:
        if (directory / "status.json").exists():
            return terminal(directory)
        try:
            process = json.loads((directory / "process.json").read_text())
        except FileNotFoundError:
            # Another poll can move the process record after seeing completion.
            return terminal(directory)
        if not process["identity"] or identity(process["pid"]) != process["identity"]:
            # Recheck completion after observing exit; publishing status precedes supervisor exit.
            if (directory / "status.json").exists():
                return terminal(directory)
            reason = "Execution supervisor is no longer present and no completion record is available."
            tails = [str(directory / name) for name in ('tail.previous.log', 'tail.log') if (directory / name).exists()]
            if tails:
                reason += " Recent output: " + ", ".join(tails)
            return {"state": "lost", "reason": reason}
        snapshot = {"state": "running"}
        try:
            shell = json.loads((directory / "shell.json").read_text())
            if shell["identity"] and identity(shell["pid"]) == shell["identity"]:
                snapshot["cwd"] = os.readlink(f'/proc/{shell["pid"]}/cwd')
        except (FileNotFoundError, ProcessLookupError, PermissionError):
            # A shell exiting under gVisor can lose access to /proc/<pid>/cwd
            # between the identity check and readlink. The live cwd is optional.
            pass
        return snapshot
    except FileNotFoundError:
        return {"state": "lost", "reason": EXPIRED}


def stop(request, state_dir):
    """Ends the command's process group: TERM, then KILL after graceMs. The supervisor still records its status."""
    directory = job_directory(request, state_dir)
    grace = request.get("graceMs", 5000)
    if not isinstance(grace, int) or not 0 <= grace <= 60000:
        raise ValueError("graceMs must be an integer from 0 to 60000.")
    if (directory / "status.json").exists():
        return {"state": "finished"}
    try:
        shell = json.loads((directory / "shell.json").read_text())
    except FileNotFoundError:
        if (directory / 'status.json').exists():
            return {'state': 'finished'}
        if not (directory / "process.json").exists():
            return {"state": "lost"}
        raise ProcessLookupError(errno.ESRCH, "The command has not started yet.")
    if not shell["identity"] or identity(shell["pid"]) != shell["identity"]:
        return {"state": "finished"}
    try:
        os.killpg(shell["pid"], signal.SIGTERM)
    except ProcessLookupError:
        return {"state": "finished"}
    deadline = time.monotonic() + grace / 1000
    while time.monotonic() < deadline:
        if (directory / "status.json").exists():
            return {"state": "stopped"}
        time.sleep(0.05)
    try:
        os.killpg(shell["pid"], signal.SIGKILL)
    except ProcessLookupError:
        return {"state": "stopped"}
    return {"state": "killed"}


def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--run":
        run_command(sys.argv[2])
        return
    payload = json.load(sys.stdin)
    try:
        cwd = resolve(payload["defaultCwd"], os.getcwd())
        state_dir = Path(resolve(payload["stateDir"], os.getcwd()))
        operation, request = payload["operation"], payload["request"]
        if operation == "probe":
            if not os.path.isdir(cwd):
                raise NotADirectoryError(errno.ENOTDIR, "Default working directory does not exist.")
            if request.get("requireExec"):
                # A newly created environment must be able to keep files and run commands.
                state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
                if not os.access(cwd, os.W_OK) or not os.access(state_dir, os.W_OK):
                    raise PermissionError(errno.EACCES, "Working or state directory is not writable.")
                if not os.access("/bin/bash", os.X_OK):
                    raise FileNotFoundError(errno.ENOENT, "/bin/bash is not available.")
            result = {"cwd": cwd}
        elif operation == "filesystem":
            result = filesystem(request, cwd, state_dir)
        elif operation == "exec-start":
            result = start(request, cwd, state_dir)
        elif operation == "exec-stop":
            result = stop(request, state_dir)
        elif operation == "exec-poll":
            result = poll(request, state_dir)
        else:
            raise ValueError("Unsupported target operation.")
        print(json.dumps({"ok": True, "result": result}))
    except OSError as error:
        print(json.dumps({"ok": False, "error": {"code": errno.errorcode.get(error.errno, "TargetError"), "message": error.strerror or "Target filesystem operation failed."}}))
    except ValueError as error:
        print(json.dumps({"ok": False, "error": {"code": "InvalidRequest", "message": str(error)}}))


# One-shot adapters pass the helper as a literal for the shared runner.
SOURCE = globals().get("_FOXWARM_HELPER_SOURCE")
if SOURCE is None and '__file__' in globals() and sys.argv[1:2] != ['--run']:
    SOURCE = Path(__file__).read_text(encoding="utf-8")

if __name__ == "__main__":
    main()
