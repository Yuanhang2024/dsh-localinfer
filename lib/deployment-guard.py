"""One Linux deployment start. The only lease is the owning Host's pipe.

Run isolated (-I -B). No daemon registry, scanning, port-based teardown, or
commands reconstructed from status files. Only fixed installed adapters that
can prove *this* generation of resources may perform automatic cleanup.
"""

import array
import contextlib
import fcntl
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import pwd
import re
import select
import socket
import stat
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace


def require(condition):
    if not condition:
        raise RuntimeError('unverified deployment generation')


def report(line):
    try:
        os.write(3, (line + '\n').encode('ascii'))
    except (BrokenPipeError, ConnectionResetError):
        pass  # The Host can die before even the initial acknowledgement.


def read(path):
    require(path.resolve() == path)
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as stream:
        info = os.fstat(stream.fileno())
        require(stat.S_ISREG(info.st_mode) and info.st_size <= 16 * 1024 ** 2)
        return stream.read(16 * 1024 ** 2)


def module(source):
    spec = importlib.util.spec_from_file_location(source.stem, source)
    loaded = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = loaded
    spec.loader.exec_module(loaded)
    return loaded


class Lease:
    """Consume newline-framed updates even while a controller is starting."""

    def __init__(self):
        self.pending = b''
        self.closed = False
        while b'\n' not in self.pending:
            chunk = os.read(0, 65536)
            require(chunk and len(self.pending) + len(chunk) <= 1024 * 1024)
            self.pending += chunk
        line, self.pending = self.pending.split(b'\n', 1)
        self.spec = json.loads(line)
        self.stop = self.spec['stop']
        self.consume()

    def consume(self):
        while b'\n' in self.pending:
            line, self.pending = self.pending.split(b'\n', 1)
            if line == b'release':
                self.stop, self.closed = False, True
                return
            require(line in (b'keep', b'stop'))
            self.stop = line == b'stop'

    def read(self):
        try:
            chunk = os.read(0, 4096)
        except ConnectionResetError:
            chunk = b''
        if not chunk:
            self.closed = True
        else:
            self.pending += chunk
            self.consume()

    def wait(self, child, cancel):
        # poll() before signaling keeps the child unreaped until its identity
        # is no longer needed. A policy update never blocks child observation.
        while child.poll() is None:
            if self.closed:
                if self.stop:
                    cancel()
                break
            if select.select([0], [], [], 0.25)[0]:
                self.read()
        return child.wait()

    def follow(self):
        while not self.closed:
            self.read()
        return self.stop


@contextlib.contextmanager
def locked(path):
    require(path.resolve() == path)
    with os.fdopen(os.open(path, os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK), 'r+b') as stream:
        require(stat.S_ISREG(os.fstat(stream.fileno()).st_mode))
        # An acceptance test can hold this for minutes. The Host has already
        # detached; wait for the real lock, then revalidate the generation.
        fcntl.flock(stream, fcntl.LOCK_EX)
        require(os.path.samestat(path.lstat(), os.fstat(stream.fileno())))
        yield


def stamp(state):
    generation = [state.get(k) for k in ('id', 'planFingerprint', 'ownerId', 'resources')]
    return hashlib.sha256(json.dumps(generation, sort_keys=True).encode()).hexdigest()


def start_controller(channel, argv):
    """Use the controller's normal CLI admission. Seal a receipt INSIDE its
    own start critical section, not against an unlocked before/after snapshot.
    No modifications to the operator's installed Python files or records.
    """
    source, action, model_id = argv[:3]
    require(action == 'start' and Path(source) == Path.cwd() / 'deployment_control.py')
    sys.path.insert(0, str(Path.cwd()))
    api = module(Path(source))
    directory = Path.cwd() / 'deployment-state'
    control = directory / (model_id + '-control.lock')
    record = directory / (model_id + '-runtime.json')
    lock_file, heartbeat = api.lock_file, api.Controller.heartbeat

    @contextlib.contextmanager
    def capture(path):
        with lock_file(path):
            if path != control:
                yield
                return
            before = json.loads(read(record)).get('resources') if record.exists() else None
            try:
                yield
            finally:
                state = json.loads(read(record)) if record.exists() else {}
                resources = state.get('resources') or {}
                if resources and resources != before and state.get('operation') == 'start':
                    proc = Path('/proc/self')
                    identity = dict(pid=os.getpid(), startTicks=(proc / 'stat').read_text().rsplit(') ', 1)[1].split()[19],
                                    bootId=Path('/proc/sys/kernel/random/boot_id').read_text().strip(),
                                    commandHash=hashlib.sha256((proc / 'cmdline').read_bytes()).hexdigest())
                    require(state.get('id') == model_id and state.get('controllerIdentity') == identity and state.get('planFingerprint'))
                    previous = {item['id'] for item in (before or {}).get('containers', {}).values()}
                    minted = [item['id'] for item in resources.get('containers', {}).values() if item['id'] not in previous]
                    if 'containers' in resources:
                        require(minted and len(minted) <= 2)
                    else:
                        require(all(not (before or {}).get(k) or v != before[k] for k, v in resources.items()))
                    channel.sendall(json.dumps([stamp(state), minted]).encode())

    creating = False

    def checkpoint(ctl):
        if not creating and select.select([channel], [], [], 0)[0]:
            ctl.cancelled = True
        return heartbeat(ctl)

    def protect_create(create):
        # Controller.run also heartbeats while waiting for `docker run` over
        # SSH. Killing the client there can lose the ID of an already-started
        # container. Let that bounded creation finish and persist the receipt.
        def launch(ctl, *args, **kwargs):
            nonlocal creating
            checkpoint(ctl)
            creating = True
            try:
                result = create(ctl, *args, **kwargs)
            finally:
                creating = False
            checkpoint(ctl)
            return result
        return launch

    for name in ('launch_tensorfold_ranks', 'start_deepseek'):
        create = getattr(api.Controller, name, None)
        if create:
            setattr(api.Controller, name, protect_create(create))
    api.lock_file = capture
    api.Controller.heartbeat = checkpoint
    return api.main(argv[1:])


def controller(root, model_id, argv, unchanged, lease):
    directory = root / 'deployment-state'
    state_file = directory / (model_id + '-runtime.json')
    lock = directory / (model_id + '-control.lock')
    receiver, sender = socket.socketpair()
    with receiver:
        with sender:
            child = subprocess.Popen([argv[0], '-I', '-B', __file__, 'start', str(sender.fileno()), *argv[2:]],
                                     stdin=subprocess.DEVNULL, pass_fds=(sender.fileno(),), start_new_session=True)
        report(f'pid {child.pid}')
        code = lease.wait(child, lambda: receiver.shutdown(socket.SHUT_WR))
        data = receiver.recv(4096)
    if not data:
        report(f'exit {code or 1}')
        require(code not in (0, 125))
        return None
    sealed, minted = json.loads(data)

    def stop():
        # Do not invoke CLI stop: it cancels a controller before locking and
        # reloads whoever owns the deployment *after* locking. Reuse its exact
        # in-lock backend (including the per-host image/ID/StartedAt checks).
        with locked(lock):
            unchanged()
            current = json.loads(read(state_file))
            require(stamp(current) == sealed)
            if current.get('status') == 'stopped':
                return
            sys.path.insert(0, str(root))  # The same sibling modules as the installed controller.
            api = module(root / 'deployment_control.py')
            model = api.load_model(root / 'deployment-plan.json', model_id)
            require(model['fingerprint'] == current['planFingerprint'])
            ctl = api.Controller(model, directory, require_manager=False)
            require(stamp(ctl.state) == sealed)
            if minted:
                # A partial start can retain an old stopped rank's record.
                # Never allow that record to authorize a stop after a restart.
                stop_rank = ctl._stop_tensorfold_rank
                def owned_rank(probe):
                    require(probe['containerId'] in minted)
                    return stop_rank(probe)
                ctl._stop_tensorfold_rank = owned_rank
            ctl.stop()
            require(ctl.state.get('status') == 'stopped')

    return code, stop


# The pinned adapter itself re-execs this clean Bash/source entry point. At
# its exact replace boundary, honor cancellation and transfer the held lock
# only after the old generation has been verified absent. A subsequent health
# check can fail even though new ranks were created. No settings become code.
MIA_ENTRY = '''
readonly LI_HELPER=$1 LI_RECEIPT=$2
shift 2
function /usr/bin/python3 {
    if [[ $1 == -I && ${2-} == "${support-}" && ${3-} == lifecycle && ${4-} == replace ]]; then
        command /usr/bin/python3 -I -B "$LI_HELPER" check "$LI_RECEIPT" || return 1
        command /usr/bin/python3 "$@" || return 1
        command /usr/bin/python3 -I -B "$LI_HELPER" receipt "$LI_RECEIPT" || return 1
    else
        command /usr/bin/python3 "$@"
    fi
}
source "$1" "${@:2}"
'''


def receive_lock(channel, lock):
    fds = array.array('i')
    data, control, _, _ = channel.recvmsg(1, socket.CMSG_SPACE(fds.itemsize))
    if not data:
        return None
    require(data == b'L' and len(control) == 1 and control[0][:2] == (socket.SOL_SOCKET, socket.SCM_RIGHTS))
    fds.frombytes(control[0][2])
    require(len(fds) == 1 and os.path.samestat(lock.lstat(), os.fstat(fds[0])))
    return os.fdopen(fds[0], 'ab')


def mia(root, model_id, argv, unchanged, lease):
    stage = Path.cwd()
    require(root in stage.parents and Path(argv[1]) == stage / 'launch_localinfer.sh' and argv[2] == '--start')
    lock = stage / 'runtime/state/start.lock'
    require(lock.resolve() == lock)
    os.environ.clear()
    os.environ.update(PATH='/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL='C', HOME=pwd.getpwuid(os.getuid()).pw_dir)
    receiver, sender = socket.socketpair()
    with receiver:
        with sender:
            child = subprocess.Popen([argv[0], '-c', MIA_ENTRY, 'mia-localinfer', __file__, str(sender.fileno()), *argv[1:]],
                                     stdin=subprocess.DEVNULL, pass_fds=(sender.fileno(),), start_new_session=True)
        report(f'pid {child.pid}')
        code = lease.wait(child, lambda: receiver.shutdown(socket.SHUT_WR))
        receiver.settimeout(3)
        held = receive_lock(receiver, lock)
        if held is None:
            require(code != 0)
            report(f'exit {code}')
            return None
        with held:
            fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
            unchanged()
            api = module(stage / 'localinfer_recipe.py')
            require(api.BINDING['id'] == model_id and api.STATE_DIR == lock.parent)
            # Only nonsecret process stamps are retained, never the environment.
            original = tuple(replace(item, env=()) for item in api.observe_service())
            require(len(original) == 3 and all(item.status in ('running', 'stopped') for item in original))
            require(code != 0 or all(item.status == 'running' for item in original[:2]))
            guards = [api.watchdog(rank) for rank in (0, 1)]

    def stop():
        # The normal --stop adapter admits the current pair. An automatic
        # shutdown may only admit the pair sealed under the original lock.
        with locked(lock):
            unchanged()
            def current():
                items = api.fence_observations(original, api.observe_service(original))
                require(all(item.status in ('running', 'stopped') for item in items))
                return items

            items = current()
            with ThreadPoolExecutor(max_workers=2) as pool:
                jobs = [pool.submit(api.guarded_action, rank, item, 'stop', 30) for rank, item in enumerate(items[:2])]
                for job in jobs:
                    job.result()  # Re-probe: a rank can exit just before stop.
            items = current()
            require(all(item.status == 'stopped' for item in items[:2]))
            api.guarded_action(0, items[2], 'stop', 30)
            require(all(item.status == 'stopped' for item in current()))
            for rank, token in enumerate(guards):
                if token and token != 'absent':
                    require(api.watchdog(rank, token) == 'absent')

    return code, stop


def main():
    lease = Lease()
    spec = lease.spec
    mode, argv, root, model_id = spec['mode'], spec['argv'], Path(spec['root']), spec['id']
    require(re.fullmatch(r'[A-Za-z0-9][\w.-]{0,159}', model_id, re.ASCII) and root.resolve() == root)
    files = []
    if mode == 'mia':
        files.extend(Path.cwd() / name for name in ('launch_localinfer.sh', 'localinfer_recipe.py', 'localinfer-recipe.json'))
    else:
        name = 'mia_serving_control.py' if mode == 'bridge' else 'deployment_control.py'
        require(mode in ('bridge', 'controller') and Path.cwd() == root and Path(argv[2]).resolve() == root / name)
        require(argv[:2] == ['/usr/bin/python3', '-B'] and argv[3:5] == ['start', model_id])
        files.append(root / name)
        files.extend(root / name for name in ('deployment_tuning.py', 'glm1104_runtime.py', 'glm1210_runtime.py') if (root / name).exists())

    def fingerprint():
        plan = json.loads(read(root / 'deployment-plan.json'))
        rows = [row for row in plan['models'] if row.get('id') == model_id]
        require(len(rows) == 1)
        return (plan.get('version'), plan.get('policy'), rows[0], plan.get('modelUpgradeTargets', {}).get(model_id),
                [hashlib.sha256(read(path)).digest() for path in files])

    pinned = fingerprint()
    def unchanged():
        require(fingerprint() == pinned)

    if mode == 'bridge':
        # Unlike a rank launcher, the foreground bridge owns and cleans its
        # resources in finally. Signal only our own still-unreaped child.
        child = subprocess.Popen(argv, stdin=subprocess.DEVNULL, start_new_session=True)
        report(f'pid {child.pid}')
        report('armed')
        report(f'exit {lease.wait(child, child.terminate)}')
        return

    captured = (mia if mode == 'mia' else controller)(root, model_id, argv, unchanged, lease)
    if captured is not None:
        code, stop = captured
        report('armed')
        report(f'exit {code}')
        if lease.follow():
            stop()


if __name__ == '__main__':
    try:
        if sys.argv[1:2] == ['start']:
            with socket.socket(fileno=int(sys.argv[2])) as channel:
                channel.set_inheritable(False)
                sys.exit(start_controller(channel, sys.argv[3:]))
        elif sys.argv[1:2] in (['check'], ['receipt']):
            with socket.socket(fileno=int(sys.argv[2])) as channel:
                require(not select.select([channel], [], [], 0)[0])
                if sys.argv[1] == 'receipt':
                    channel.sendmsg([b'L'], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array('i', [9]))])
        else:
            main()
    except Exception:
        print('LocalInfer: could not verify this launch or confirm its shutdown. Check the deployment and ranks.', file=sys.stderr)
        # Distinguish an adapter/identity failure from ordinary admission refusal.
        sys.exit(125 if sys.argv[1:2] == ['start'] else 1)
