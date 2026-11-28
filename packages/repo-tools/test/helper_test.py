"""Deterministic fault injection reaches the real atomic publication implementation."""
import errno
import importlib.util
import os
from pathlib import Path
import tempfile
import sys
sys.dont_write_bytecode = True
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('broker', Path(__file__).parent.parent / 'src/helper.py')
broker = importlib.util.module_from_spec(spec)
spec.loader.exec_module(broker)

with tempfile.TemporaryDirectory(prefix='aiws-helper-') as directory:
    root = Path(directory) / 'repo'
    root.mkdir()
    file = root / 'file'
    file.write_text('before')
    identity = broker.handle({'action': 'open', 'root': str(root)})
    request = {'action': 'write', 'root': str(root), 'rootIdentity': identity,
               'payload': {'path': 'file', 'content': 'after',
                           'expectedSha256': broker.hashlib.sha256(b'before').hexdigest()}}
    real_fsync = os.fsync
    for failure_call in (1, 2):
        calls = [0]
        def fail_once(fd):
            calls[0] += 1
            if calls[0] == failure_call:
                raise OSError(errno.ENOSPC, 'injected full disk')
            return real_fsync(fd)
        with patch.object(broker.os, 'fsync', fail_once):
            try:
                broker.handle(request)
                raise AssertionError('fault did not reach publication')
            except OSError:
                pass
        assert file.read_text() == 'before'
        assert list(root.iterdir()) == [file]

    calls = [0]
    def fail_after_committed_publication(fd):
        calls[0] += 1
        if calls[0] == 3:
            raise OSError(errno.ENOSPC, 'injected cleanup sync failure')
        return real_fsync(fd)
    with patch.object(broker.os, 'fsync', fail_after_committed_publication):
        try:
            broker.handle(request)
            raise AssertionError('post-publication uncertainty not detected')
        except broker.Refused as error:
            assert error.code == 'uncertain'
    assert file.read_text() == 'after'
    file.write_text('before')

    real_exchange = broker.exchange
    calls = [0]
    def replace_with_external_before_exchange(parent, first, second):
        calls[0] += 1
        if calls[0] == 1:
            temporary = root / 'external'
            temporary.write_text('external change')
            os.replace(temporary, file)
        return real_exchange(parent, first, second)
    with patch.object(broker, 'exchange', replace_with_external_before_exchange):
        try:
            broker.handle(request)
            raise AssertionError('race not rejected')
        except broker.Refused as error:
            assert error.code == 'stale'
    assert file.read_text() == 'external change'
    assert list(root.iterdir()) == [file]

    file.write_text('before')
    outside = Path(directory) / 'outside'
    outside.write_text('outside secret')
    calls = [0]
    def replace_with_link_before_exchange(parent, first, second):
        calls[0] += 1
        if calls[0] == 1:
            file.unlink()
            file.symlink_to(outside)
        return real_exchange(parent, first, second)
    with patch.object(broker, 'exchange', replace_with_link_before_exchange):
        try:
            broker.handle(request)
            raise AssertionError('symlink race not rejected')
        except OSError:
            pass
    assert file.is_symlink()
    assert outside.read_text() == 'outside secret'
    assert list(root.iterdir()) == [file]

    file.unlink()
    file.write_text('before')
    calls = [0]
    def replace_after_exchange(parent, first, second):
        result = real_exchange(parent, first, second)
        calls[0] += 1
        if calls[0] == 1:
            temporary = root / 'external'
            temporary.write_text('new external change')
            os.replace(temporary, file)
        return result
    with patch.object(broker, 'exchange', replace_after_exchange):
        try:
            broker.handle(request)
            raise AssertionError('uncertain rollback not detected')
        except broker.Refused as error:
            assert error.code == 'uncertain'
    assert file.read_text() == 'new external change'
    backups = list(root.glob('.aiws-write-*'))
    assert len(backups) == 1 and backups[0].read_text() == 'before'

print('helper regression checks passed')
