"""Perform one checked file operation relative to an opened project directory."""

import ctypes
import errno
import hashlib
import json
import os
import stat
import sys
import uuid
from contextlib import contextmanager

MAX_BYTES = 100_000
MOVE_MAX_BYTES = 64 * 1024 * 1024
RENAME_EXCL = 0x00000004
RENAME_NOFOLLOW_ANY = 0x00000010
RENAME_RESOLVE_BENEATH = 0x00000020
RENAME_SCOPED_CREATE = RENAME_EXCL | RENAME_NOFOLLOW_ANY | RENAME_RESOLVE_BENEATH


class BoundaryError(Exception):
    pass


def read_target(directory, name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    except FileNotFoundError:
        return None
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise BoundaryError("linked-target") from None
        raise
    with os.fdopen(fd, "rb") as source:
        metadata = os.fstat(source.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_nlink != 1:
            raise BoundaryError("invalid-target")
        data = source.read(MAX_BYTES + 1)
        if len(data) > MAX_BYTES:
            raise BoundaryError("invalid-target")
        return (metadata.st_dev, metadata.st_ino, stat.S_IMODE(metadata.st_mode), data)


def rename_exclusive(directory, source, destination, flags=RENAME_EXCL):
    rename = ctypes.CDLL(None, use_errno=True).renameatx_np
    rename.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
    rename.restype = ctypes.c_int
    if rename(directory, os.fsencode(source), directory, os.fsencode(destination), flags) != 0:
        code = ctypes.get_errno()
        if code == errno.EEXIST:
            raise BoundaryError("changed-target")
        raise OSError(code, os.strerror(code))


def path_parts(path):
    parts = path.split("/")
    if len(parts) > 8 or any(not part or part.startswith(".") or "\x00" in part for part in parts):
        raise BoundaryError("invalid-target")
    return parts


@contextmanager
def parent_directory(directory, path, private=False):
    parts = path_parts(path)
    parent = os.dup(directory)
    try:
        root_device = os.fstat(directory).st_dev
        for part in parts[:-1]:
            try:
                child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
            except OSError as error:
                if error.errno in (errno.ENOENT, errno.ELOOP, errno.ENOTDIR):
                    raise BoundaryError("invalid-parent") from None
                raise
            os.close(parent)
            parent = child
            metadata = os.fstat(parent)
            if metadata.st_uid != os.getuid() or metadata.st_dev != root_device or (private and metadata.st_mode & 0o077):
                raise BoundaryError("invalid-parent")
        yield parent, parts[-1]
    finally:
        os.close(parent)


def move_identity(parent, name):
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    except FileNotFoundError:
        return None
    except OSError as error:
        if error.errno == errno.ELOOP:
            raise BoundaryError("linked-target") from None
        raise
    with os.fdopen(fd, "rb") as source:
        before = os.fstat(source.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_uid != os.getuid() or before.st_nlink != 1 or before.st_size > MOVE_MAX_BYTES or before.st_dev != os.fstat(parent).st_dev:
            raise BoundaryError("invalid-move-file")
        digest = hashlib.sha256()
        remaining = before.st_size
        while remaining:
            block = source.read(min(remaining, 1_048_576))
            if not block:
                raise BoundaryError("changed-source")
            digest.update(block)
            remaining -= len(block)
        after = os.fstat(source.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (after.st_size, after.st_mtime_ns, after.st_ctime_ns):
            raise BoundaryError("changed-source")
        return {"device": str(before.st_dev), "inode": str(before.st_ino), "size": before.st_size, "sha256": digest.hexdigest()}


def directory_identity(fd):
    metadata = os.fstat(fd)
    return [str(metadata.st_dev), str(metadata.st_ino)]


def target_exists(parent, name):
    try:
        os.stat(name, dir_fd=parent, follow_symlinks=False)
        return True
    except FileNotFoundError:
        return False


def move(directory, request):
    source = request["source"]
    destination = request["destination"]
    expected = request.get("expected")
    with parent_directory(directory, source) as (source_fd, source_name), parent_directory(directory, destination) as (dest_fd, dest_name):
        directories = [directory_identity(source_fd), directory_identity(dest_fd)]
        current = move_identity(source_fd, source_name)
        if expected is None:
            if current is None:
                raise BoundaryError("missing-source")
            if target_exists(dest_fd, dest_name):
                raise BoundaryError("destination-exists")
            return {"directories": directories, "file": current}
        if directories != expected["directories"]:
            raise BoundaryError("invalid-parent")
        if current is None:
            if move_identity(dest_fd, dest_name) == expected["file"]:
                return "verified move"
            raise BoundaryError("changed-source")
        if current != expected["file"]:
            raise BoundaryError("changed-source")
        if target_exists(dest_fd, dest_name):
            raise BoundaryError("destination-exists")
        # Anchor the kernel operation to the approved project, including when a parent is replaced.
        rename_exclusive(directory, source, destination, RENAME_SCOPED_CREATE)
    try:
        with parent_directory(directory, source) as (source_fd, source_name), parent_directory(directory, destination) as (dest_fd, dest_name):
            current_directories = [directory_identity(source_fd), directory_identity(dest_fd)]
            if current_directories != expected["directories"] or target_exists(source_fd, source_name) or move_identity(dest_fd, dest_name) != expected["file"]:
                raise BoundaryError("verify-failed")
    except (OSError, BoundaryError):
        raise BoundaryError("verify-failed") from None
    return "moved"


@contextmanager
def staged_bytes(directory, content, mode):
    name_in_stage = ".personal-agent-" + uuid.uuid4().hex
    fd = os.open(name_in_stage, os.O_WRONLY | os.O_NOFOLLOW | os.O_CREAT | os.O_EXCL, mode, dir_fd=directory)
    try:
        with os.fdopen(fd, "wb") as destination:
            destination.write(content)
            destination.flush()
            os.fsync(destination.fileno())
        yield name_in_stage
    finally:
        try:
            os.unlink(name_in_stage, dir_fd=directory)
        except FileNotFoundError:
            pass


def nested_target(directory, path):
    with parent_directory(directory, path, private=True) as (parent, name):
        return read_target(parent, name)


def ensure_folders(directory, parts):
    for depth in range(1, len(parts)):
        path = "/".join(parts[:depth])
        with parent_directory(directory, path, private=True) as (parent, name):
            if target_exists(parent, name):
                continue
        temporary = ".personal-agent-" + uuid.uuid4().hex
        os.mkdir(temporary, mode=0o700, dir_fd=directory)
        try:
            rename_exclusive(directory, temporary, path, RENAME_SCOPED_CREATE)
        except BoundaryError as error:
            if str(error) != "changed-target":
                raise
        finally:
            try:
                os.rmdir(temporary, dir_fd=directory)
            except FileNotFoundError:
                pass


def create_nested(directory, path, content):
    ensure_folders(directory, path_parts(path))
    before = nested_target(directory, path)
    if before is not None:
        if before[3] == content:
            return "verified existing"
        raise BoundaryError("changed-target")
    with staged_bytes(directory, content, 0o600) as staged:
        rename_exclusive(directory, staged, path, RENAME_SCOPED_CREATE)
    after = nested_target(directory, path)
    if after is None or after[3] != content:
        raise BoundaryError("verify-failed")
    return "created"


def apply(directory, name, content, previous, stage_only):
    before = read_target(directory, name)
    if stage_only:
        if before is None or before[3] != previous:
            raise BoundaryError("changed-target")
        return "source verified"
    if before is not None and before[3] == content:
        return "verified existing"
    if before is None and previous is not None or before is not None and before[3] != previous:
        raise BoundaryError("changed-target")
    mode = before[2] & 0o777 if before else 0o600
    with staged_bytes(directory, content, mode) as name_in_stage:
        if before is None:
            rename_exclusive(directory, name_in_stage, name)
        else:
            if read_target(directory, name) != before:
                raise BoundaryError("changed-target")
            os.replace(name_in_stage, name, src_dir_fd=directory, dst_dir_fd=directory)
    after = read_target(directory, name)
    if after is None or after[3] != content:
        raise BoundaryError("verify-failed")
    return "updated" if before is not None else "created"


def main():
    value = json.loads(sys.stdin.buffer.read(1_250_000))
    directory = os.open(value["directory"], os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        meta = os.fstat(directory)
        if str(meta.st_dev) != value["device"] or str(meta.st_ino) != value["inode"] or meta.st_uid != os.getuid():
            raise BoundaryError("changed-directory")
        if "move" in value:
            return move(directory, value["move"])
        name = value["name"]
        content = value["content"].encode("utf-8", "strict")
        previous = value.get("previous")
        previous = previous.encode("utf-8", "strict") if previous is not None else None
        if len(content) > MAX_BYTES or previous is not None and len(previous) > MAX_BYTES:
            raise BoundaryError("invalid-target")
        if value.get("createParents") is True:
            if previous is not None or value["stageOnly"] or meta.st_mode & 0o077:
                raise BoundaryError("invalid-parent")
            return create_nested(directory, name, content)
        if len(path_parts(name)) != 1:
            raise BoundaryError("invalid-target")
        return apply(directory, name, content, previous, value["stageOnly"])
    finally:
        os.close(directory)


if __name__ == "__main__":
    try:
        print(json.dumps({"action": main()}))
    except BoundaryError as error:
        print(json.dumps({"error": str(error)}))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        print(json.dumps({"error": "unavailable"}))
