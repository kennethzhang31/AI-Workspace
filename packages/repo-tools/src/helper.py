"""Fixed, isolated filesystem broker. Requests are data, never Python or shell code."""
import ctypes
import fcntl
import hashlib
import json
import os
import pwd
import re
import stat
import sys
import unicodedata
import uuid

MAX_READ = 64 * 1024
MAX_WRITE = 8 * 1024
MAX_OPERATION = 12 * 1024
MAX_RESPONSE = 96 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC
PROTECTED = {
    '.git', '.codex', '.claude', '.agents', '.aws', '.config', '.ssh', '.local',
    '.cache', '.gnupg', 'node_modules', 'credentials', 'secrets', 'credential.json',
    'credentials.json', 'auth.json', 'tokens.json', 'managed.env', 'service.env',
    'task.json', 'registration.json', 'dispatch.json', 'stop.json', 'outbox.sqlite',
    'id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa',
}
SAFE_DOT_NAMES = {'.gitignore', '.gitattributes', '.editorconfig', '.github', '.vscode'}


class Refused(Exception):
    def __init__(self, code='denied'):
        self.code = code


def demand(value, code='denied'):
    if not value:
        raise Refused(code)


def protected(name):
    lower = name.lower()
    return (
        lower in PROTECTED or lower.startswith(('.env', '.aiws-')) or
        (lower.startswith('.') and lower not in SAFE_DOT_NAMES and
         not lower.startswith(('.eslintrc', '.prettierrc'))) or
        lower.endswith(('.pem', '.key', '.p12', '.pfx', '.jks', '.keystore')) or
        '.sqlite' in lower or lower.startswith(('credentials.', 'secrets.'))
    )


def parts(value, listing=False):
    demand(isinstance(value, str) and len(value.encode('utf-8')) <= 1024)
    if listing and value == '.':
        return []
    demand(value and not value.startswith('/') and '\\' not in value)
    result = value.split('/')
    for item in result:
        demand(item not in ('', '.', '..') and not protected(item))
        demand(all(not unicodedata.category(char).startswith('C') for char in item))
    return result


def identity(info):
    return {'dev': str(info.st_dev), 'ino': str(info.st_ino)}


def root_open(root, expected=None):
    demand(isinstance(root, str) and root.startswith('/') and len(root.encode('utf-8')) <= 4096)
    demand(root == os.path.normpath(root) and root != '/' and '\\' not in root)
    home = pwd.getpwuid(os.getuid()).pw_dir
    demand(root not in {home, '/home', '/tmp', '/var', '/var/tmp', '/srv'})
    # /run/media/<user>/<mount>/... holds user data mounts; the rest of /run stays blocked.
    demand((root.startswith('/run/media/') and root.count('/') >= 4) or
           not any(root == name or root.startswith(name + '/') for name in
                   ('/proc', '/sys', '/dev', '/run', '/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64')))
    components = root[1:].split('/')
    demand(all(item and item not in ('.', '..') and
               all(not unicodedata.category(char).startswith('C') for char in item)
               for item in components))
    demand(not any(protected(item) for item in components))
    fd = os.open('/', DIRECTORY)
    try:
        for item in components:
            child = os.open(item, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        current = identity(os.fstat(fd))
        demand(expected is None or current == expected, 'stale')
        return fd, current
    except BaseException:
        os.close(fd)
        raise


def directory_open(root_fd, components):
    fd = os.dup(root_fd)
    try:
        for item in components:
            child = os.open(item, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except BaseException:
        os.close(fd)
        raise


def read_fd(fd):
    info = os.fstat(fd)
    demand(stat.S_ISREG(info.st_mode) and info.st_nlink == 1)
    demand(info.st_size <= MAX_READ, 'limit')
    data = bytearray()
    while len(data) <= MAX_READ:
        chunk = os.read(fd, min(8192, MAX_READ + 1 - len(data)))
        if not chunk:
            break
        data.extend(chunk)
    demand(len(data) <= MAX_READ, 'limit')
    content = bytes(data).decode('utf-8', errors='strict')
    demand(all(ord(char) >= 32 or char in '\n\r\t' for char in content))
    return info, bytes(data), content


def inspect_file(parent, name):
    try:
        fd = os.open(name, FILE, dir_fd=parent)
    except FileNotFoundError:
        return None
    try:
        info, data, content = read_fd(fd)
        return info, hashlib.sha256(data).hexdigest(), content
    finally:
        os.close(fd)


def expected_file(parent, name, expected):
    demand(expected is None or isinstance(expected, str) and re.fullmatch('[a-f0-9]{64}', expected))
    current = inspect_file(parent, name)
    demand((current is None and expected is None) or
           (current is not None and expected is not None and current[1] == expected), 'stale')
    return current


def exchange(parent, first, second):
    # Linux exchange preserves the displaced entry for validation and safe rollback.
    libc = ctypes.CDLL(None, use_errno=True)
    function = getattr(libc, 'renameat2', None)
    demand(function is not None)
    function.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    function.restype = ctypes.c_int
    if function(parent, os.fsencode(first), parent, os.fsencode(second), 2) != 0:
        error = ctypes.get_errno()
        raise OSError(error, 'atomic exchange unavailable')


def write_file(root, expected_root, parent, parent_parts, name, content, expected):
    current = expected_file(parent, name, expected)
    old_fd = None
    if current is not None:
        old_fd = os.open(name, FILE, dir_fd=parent)
        fcntl.flock(old_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        opened, data, _ = read_fd(old_fd)
        demand(identity(opened) == identity(current[0]) and hashlib.sha256(data).hexdigest() == expected, 'stale')
    temporary = '.aiws-write-' + uuid.uuid4().hex
    published = False
    exchanged = False
    preserve = False
    try:
        fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC,
                     0o600, dir_fd=parent)
        try:
            data = content.encode('utf-8')
            offset = 0
            while offset < len(data):
                offset += os.write(fd, data[offset:])
            os.fchmod(fd, stat.S_IMODE(current[0].st_mode) & 0o777 if current else 0o644)
            os.fsync(fd)
            new_identity = identity(os.fstat(fd))
        finally:
            os.close(fd)
        # Re-open the authority root and parent immediately before publication.
        verified_root, _ = root_open(root, expected_root)
        try:
            verified_parent = directory_open(verified_root, parent_parts)
            try:
                demand(identity(os.fstat(parent)) == identity(os.fstat(verified_parent)), 'stale')
            finally:
                os.close(verified_parent)
        finally:
            os.close(verified_root)
        expected_file(parent, name, expected)
        if current is None:
            os.link(temporary, name, src_dir_fd=parent, dst_dir_fd=parent, follow_symlinks=False)
            published = True
            os.fsync(parent)
            os.unlink(temporary, dir_fd=parent)
        else:
            exchange(parent, temporary, name)
            exchanged = True
            displaced = inspect_file(parent, temporary)
            target = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if displaced is None or displaced[1] != expected or identity(displaced[0]) != identity(current[0]):
                demand(identity(target) == new_identity, 'uncertain')
                exchange(parent, temporary, name)
                exchanged = False
                os.fsync(parent)
                raise Refused('stale')
            demand(identity(target) == new_identity, 'uncertain')
            os.fsync(parent)
            os.unlink(temporary, dir_fd=parent)
            exchanged = False
            published = True
        os.fsync(parent)
        return {'path': '/'.join(parent_parts + [name]), 'sha256': hashlib.sha256(data).hexdigest()}
    except BaseException:
        if exchanged:
            # Never destroy the displaced file if another writer won a race.
            try:
                target = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if identity(target) == new_identity:
                    exchange(parent, temporary, name)
                    os.fsync(parent)
                else:
                    preserve = True
            except BaseException:
                preserve = True
        if published:
            # Publication may already be durable; its result is intentionally uncertain.
            raise Refused('uncertain')
        if preserve:
            raise Refused('uncertain')
        raise
    finally:
        if old_fd is not None:
            os.close(old_fd)
        if not preserve:
            try:
                os.unlink(temporary, dir_fd=parent)
            except FileNotFoundError:
                pass


def check_boundaries(target, request, writes=False):
    names = ['forbiddenRoots'] + (['forbiddenWriteRoots'] if writes else [])
    for key in names:
        boundaries = request.get(key, [])
        demand(isinstance(boundaries, list) and len(boundaries) <= 32)
        for boundary in boundaries:
            demand(isinstance(boundary, str) and boundary.startswith('/') and
                   os.path.normpath(boundary) == boundary)
            demand(target != boundary and not target.startswith(boundary + '/'))


def handle(request):
    demand(isinstance(request, dict) and set(request) <= {'action', 'root', 'rootIdentity', 'payload', 'forbiddenWriteRoots', 'forbiddenRoots'})
    action = request.get('action')
    root = request.get('root')
    root_fd, root_identity = root_open(root, request.get('rootIdentity'))
    try:
        check_boundaries(root, request)
        if action == 'open':
            return root_identity
        payload = request.get('payload')
        demand(isinstance(payload, dict))
        if action == 'list':
            demand(set(payload) <= {'path'})
            path = payload.get('path', '.')
            components = parts(path, listing=True)
            check_boundaries(os.path.join(root, *components), request)
            fd = directory_open(root_fd, components)
            try:
                entries = []
                truncated = False
                with os.scandir(fd) as listing:
                    for count, entry in enumerate(listing):
                        if count >= 4096 or len(entries) >= 200:
                            truncated = True
                            break
                        if protected(entry.name) or any(unicodedata.category(c).startswith('C') for c in entry.name):
                            continue
                        try:
                            check_boundaries(os.path.join(root, *components, entry.name), request)
                        except Refused:
                            continue
                        info = entry.stat(follow_symlinks=False)
                        if stat.S_ISDIR(info.st_mode):
                            entries.append({'name': entry.name, 'kind': 'directory'})
                        elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                            entries.append({'name': entry.name, 'kind': 'file'})
                return {'path': path, 'entries': sorted(entries, key=lambda entry: entry['name']), 'truncated': truncated}
            finally:
                os.close(fd)
        demand(action in ('read', 'prepare', 'write'))
        components = parts(payload.get('path'))
        check_boundaries(os.path.join(root, *components), request)
        parent = directory_open(root_fd, components[:-1])
        try:
            name = components[-1]
            if action == 'read':
                demand(set(payload) == {'path'})
                current = inspect_file(parent, name)
                demand(current is not None)
                return {'path': payload['path'], 'sha256': current[1], 'content': current[2]}
            demand(set(payload) == {'path', 'content', 'expectedSha256'})
            check_boundaries(os.path.join(root, *components), request, writes=True)
            content = payload['content']
            demand(isinstance(content, str) and len(content.encode('utf-8')) <= MAX_WRITE, 'limit')
            demand(all(ord(char) >= 32 or char in '\n\r\t' for char in content))
            expected = payload['expectedSha256']
            expected_file(parent, name, expected)
            operation = {'kind': 'repo.write', 'root': root, 'rootIdentity': root_identity,
                         'path': payload['path'], 'expectedSha256': expected,
                         'newSha256': hashlib.sha256(content.encode('utf-8')).hexdigest(), 'content': content}
            demand(len(json.dumps(operation, ensure_ascii=False, separators=(',', ':')).encode('utf-8')) <= MAX_OPERATION, 'limit')
            if action == 'prepare':
                return operation
            return write_file(root, root_identity, parent, components[:-1], name, content, expected)
        finally:
            os.close(parent)
    finally:
        os.close(root_fd)


def main():
    os.umask(0o077)
    try:
        raw = sys.stdin.buffer.read(64 * 1024 + 1)
        demand(len(raw) <= 64 * 1024, 'limit')
        request = json.loads(raw.decode('utf-8'))
        result = handle(request)
        encoded = json.dumps({'result': result}, ensure_ascii=False, separators=(',', ':')).encode('utf-8')
        demand(len(encoded) <= MAX_RESPONSE, 'limit')
    except Refused as error:
        encoded = json.dumps({'error': error.code}).encode('utf-8')
    except (OSError, ValueError, UnicodeError, TypeError, KeyError):
        encoded = b'{"error":"denied"}'
    sys.stdout.buffer.write(encoded + b'\n')


if __name__ == '__main__':
    main()
