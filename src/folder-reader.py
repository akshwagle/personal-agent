"""Read a bounded selection relative to the already approved folder identities."""

import base64
import json
import os
import re
import stat
import sys
from contextlib import contextmanager
from datetime import datetime, timezone


DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
SECRET_DIRS = {".ssh", ".gnupg", ".aws", ".kube", ".docker", ".git", ".claude", ".codex", "keychains"}
SECRET_FILES = re.compile(
    r"(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|id_(?:rsa|dsa|ecdsa|ed25519)(?:\.pub)?|"
    r"credentials(?:\.json)?|.*\.(?:pem|key|p12|pfx|keychain|keychain-db|kdbx))", re.I
)


class FolderError(Exception):
    pass


def allowed_name(name):
    return (name not in {"", ".", ".."} and name.lower() not in SECRET_DIRS and not SECRET_FILES.fullmatch(name)
            and not any(0xD800 <= ord(char) <= 0xDFFF or ord(char) < 32 or ord(char) == 127 for char in name))


def allowed_path(path):
    folded = path.lower() + "/"
    return not any(part in folded for part in (
        "/.config/gcloud/", "/.config/google-chrome/", "/.mozilla/firefox/",
        "/library/application support/google/chrome/", "/library/application support/firefox/",
        "/library/application support/bravesoftware/", "/library/safari/",
    ))


@contextmanager
def opened(parent, name, flags):
    fd = os.open(name, flags, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


@contextmanager
def descendants(directory, parts, flags, device):
    if any(not allowed_name(part) for part in parts):
        raise FolderError("protected")
    fd = os.dup(directory)
    try:
        for index, part in enumerate(parts):
            child = os.open(part, flags if index == len(parts) - 1 else DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
            if device is not None and os.fstat(fd).st_dev != device:
                raise FolderError("boundary")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def root_directory(pin):
    if not allowed_path(pin["path"]):
        raise FolderError("protected")
    with opened(None, "/", DIRECTORY) as root:
        parts = pin["path"].split("/")[1:]
        with descendants(root, parts, DIRECTORY, None) as folder:
            identity = os.fstat(folder)
            if (str(identity.st_dev), str(identity.st_ino)) != (pin["device"], pin["inode"]):
                raise FolderError("boundary")
            yield folder, identity.st_dev
            with descendants(root, parts, DIRECTORY, None) as current:
                after = os.fstat(current)
                if (identity.st_dev, identity.st_ino) != (after.st_dev, after.st_ino):
                    raise FolderError("boundary")


def entry_type(entry, path, device):
    if not allowed_name(entry.name) or not allowed_path(os.path.join(path, entry.name)):
        return None, None
    try:
        info = entry.stat(follow_symlinks=False)
    except OSError:
        return None, None
    if info.st_dev == device and stat.S_ISDIR(info.st_mode):
        return "folder", info
    if info.st_dev == device and stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
        return "file", info
    return None, None


def listing(directory, path, device, limit):
    entries = []
    with os.scandir(directory) as scan:
        for visits, item in enumerate(scan):
            if visits >= 4000:
                return {"entries": sorted(entries, key=lambda entry: entry["name"].lower()), "truncated": True}
            kind, info = entry_type(item, path, device)
            if not kind:
                continue
            if len(entries) == limit:
                return {"entries": sorted(entries, key=lambda entry: entry["name"].lower()), "truncated": True}
            entry = {"name": item.name, "type": kind, "modified": datetime.fromtimestamp(info.st_mtime, timezone.utc).isoformat()}
            if kind == "file":
                entry["size"] = info.st_size
            entries.append(entry)
    return {"entries": sorted(entries, key=lambda entry: entry["name"].lower()), "truncated": False}


def read_file(fd, limit):
    info = os.fstat(fd)
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
        raise FolderError("invalid_file")
    with os.fdopen(os.dup(fd), "rb") as file:
        raw = file.read(limit + 1)
    return {"size": info.st_size, "raw": base64.b64encode(raw[:limit]).decode("ascii"), "truncated": len(raw) > limit}


def search(roots, query, limit):
    matches = []
    visits = 0
    seen = set()

    def walk(directory, path, device, depth):
        nonlocal visits
        info = os.fstat(directory)
        identity = (info.st_dev, info.st_ino)
        if depth > 6 or identity in seen:
            return
        seen.add(identity)
        with os.scandir(directory) as scan:
            for item in scan:
                if visits >= 20000 or len(matches) >= limit:
                    return
                visits += 1
                kind, _ = entry_type(item, path, device)
                if not kind:
                    continue
                full = os.path.join(path, item.name)
                if query in item.name.lower():
                    matches.append({"path": full, "name": item.name, "type": kind})
                if kind == "folder" and len(matches) < limit and depth < 6:
                    try:
                        with opened(directory, item.name, DIRECTORY) as child:
                            if os.fstat(child).st_dev == device:
                                walk(child, full, device, depth + 1)
                    except OSError:
                        continue

    opened_root = False
    for pin in roots:
        if visits >= 20000 or len(matches) >= limit:
            break
        count = len(matches)
        try:
            with root_directory(pin) as (directory, device):
                walk(directory, pin["path"], device, 0)
            opened_root = True
        except (FolderError, OSError):
            del matches[count:]
            continue
    if not opened_root:
        raise FolderError("boundary")
    return {"matches": matches}


def run(request):
    kind = request["operation"]
    limit = request["limit"]
    if kind == "find":
        return search(request["roots"], request["query"], limit)
    parts = request["parts"]
    path = os.path.join(request["root"]["path"], *parts)
    if not allowed_path(path):
        raise FolderError("protected")
    flags = DIRECTORY if kind == "list" else FILE
    with root_directory(request["root"]) as (folder, device):
        try:
            with descendants(folder, parts, flags, device) as target:
                before = os.fstat(target)
                result = listing(target, path, device, limit) if kind == "list" else read_file(target, limit)
                with descendants(folder, parts, flags, device) as current:
                    after = os.fstat(current)
                    if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
                        raise FolderError("boundary")
                return result
        except NotADirectoryError:
            if kind == "list":
                raise FolderError("not_directory") from None
            raise


try:
    print(json.dumps({"result": run(json.load(sys.stdin))}))
except FolderError as error:
    print(json.dumps({"error": str(error)}))
except (OSError, TypeError, ValueError, KeyError):
    print(json.dumps({"error": "unavailable"}))
