#!/usr/bin/env python3
"""Fail-closed, per-file SHA-256 installer for pinned LarkAgentX sources.

No upstream source lives in this repository.  Downloads are staged outside the
active tree and every locked path is verified before the tree is activated.
Python 3.9+ compatible; the installer itself uses only the standard library.
"""
from __future__ import annotations

import argparse
import hashlib
import hmac
import io
import re
import tarfile
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
import urllib.request
import venv
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any, Callable, Dict, Iterable, List, Optional, Tuple

DEFAULT_FETCH_TIMEOUT = 45
MAX_BYTES = 64 * 1024 * 1024


class InstallError(Exception):
    """A structured, non-secret installer failure."""

    def __init__(self, code: str, message: str, relative_path: Optional[str] = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.relative_path = relative_path

    def as_dict(self) -> Dict[str, Any]:
        error: Dict[str, Any] = {"code": self.code, "message": self.message}
        if self.relative_path is not None:
            error["path"] = self.relative_path
        return error


def _fail(code: str, message: str, path: Optional[str] = None) -> None:
    raise InstallError(code, message, path)


def _entries(manifest: Dict[str, Any]) -> List[Tuple[str, str]]:
    raw_files = manifest.get("files")
    if isinstance(raw_files, dict):
        items: Iterable[Any] = raw_files.items()
    elif isinstance(raw_files, list):
        items = []
        for item in raw_files:
            if not isinstance(item, dict):
                _fail("MANIFEST_INVALID", "each file entry must be an object")
            items.append((item.get("path"), item.get("sha256")))
    else:
        _fail("MANIFEST_INVALID", "files must be a list or object")

    normalized: List[Tuple[str, str]] = []
    seen = set()
    for raw_path, raw_digest in items:
        path = _validate_relative_path(raw_path)
        if path in seen:
            _fail("DUPLICATE_FILE", "manifest contains a duplicate path", path)
        seen.add(path)
        if not isinstance(raw_digest, str):
            _fail("MANIFEST_INVALID", "file SHA-256 must be a string", path)
        digest = raw_digest.lower()
        if len(digest) != 64 or any(c not in "0123456789abcdef" for c in digest):
            _fail("MANIFEST_INVALID", "file SHA-256 must be 64 hex characters", path)
        normalized.append((path, digest))
    if not normalized:
        _fail("MANIFEST_INVALID", "manifest contains no files")
    return normalized


def _validate_relative_path(raw_path: Any) -> str:
    if not isinstance(raw_path, str) or not raw_path:
        _fail("UNSAFE_PATH", "file path must be a non-empty string")
    if "\x00" in raw_path or "\\" in raw_path:
        _fail("UNSAFE_PATH", "file path contains an unsupported character", str(raw_path))
    # Validate both POSIX and Windows spellings even when running on macOS.
    windows = PureWindowsPath(raw_path)
    if raw_path.startswith("/") or PurePosixPath(raw_path).is_absolute() or windows.is_absolute() or windows.drive:
        _fail("PATH_TRAVERSAL", "absolute file paths are not allowed", raw_path)
    parts = raw_path.split("/")
    if any(part in ("", ".", "..") for part in parts):
        _fail("PATH_TRAVERSAL", "path traversal and empty path components are not allowed", raw_path)
    return raw_path


def load_manifest(manifest_path: os.PathLike) -> Dict[str, Any]:
    try:
        with open(manifest_path, "r", encoding="utf-8") as handle:
            manifest = json.load(handle)
    except (OSError, UnicodeError, json.JSONDecodeError):
        _fail("MANIFEST_UNREADABLE", "manifest cannot be read as UTF-8 JSON")
    if not isinstance(manifest, dict):
        _fail("MANIFEST_INVALID", "manifest root must be an object")
    # Validate eagerly so every public entry point fails closed consistently.
    _entries(manifest)
    if not re.fullmatch("[0-9a-f]{40}", manifest.get("commit", "")):
        _fail("MANIFEST_INVALID", "a full commit SHA is required")
    return manifest


def _root(path: os.PathLike) -> str:
    root = os.path.abspath(os.fspath(path))
    try:
        st = os.lstat(root)
    except FileNotFoundError:
        _fail("NOT_INSTALLED", "upstream target directory does not exist")
    except OSError:
        _fail("TARGET_UNREADABLE", "upstream target cannot be inspected")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        _fail("TARGET_UNSAFE", "upstream target must be a real directory")
    if stat.S_IMODE(st.st_mode) & 0o077:
        _fail("UNSAFE_DIRECTORY_PERMISSIONS", "upstream directories must not be group/world accessible")
    return root


def _safe_full_path(root: str, relative_path: str) -> str:
    full = os.path.abspath(os.path.join(root, *relative_path.split("/")))
    if os.path.commonpath([root, full]) != root:
        _fail("PATH_TRAVERSAL", "path escapes the install root", relative_path)
    return full


def _verify_tree(manifest: Dict[str, Any], target_dir: os.PathLike) -> Dict[str, Any]:
    root = _root(target_dir)
    entries = _entries(manifest)
    expected = dict(entries)
    actual_files = set()

    def walk(directory: str, prefix: str) -> None:
        try:
            children = list(os.scandir(directory))
        except OSError:
            _fail("TARGET_UNREADABLE", "upstream directory cannot be read", prefix or None)
        for child in children:
            relative = prefix + child.name if not prefix else prefix + "/" + child.name
            try:
                if child.is_symlink():
                    _fail("SYMLINK_REJECTED", "symlinks are not allowed in an install", relative)
                if child.is_dir(follow_symlinks=False):
                    mode = stat.S_IMODE(child.stat(follow_symlinks=False).st_mode)
                    if mode & 0o077:
                        _fail("UNSAFE_DIRECTORY_PERMISSIONS", "upstream directories must be private", relative)
                    if not any(path.startswith(relative + "/") for path in expected):
                        _fail("UNEXPECTED_ENTRY", "unexpected directory in install tree", relative)
                    walk(child.path, relative)
                elif child.is_file(follow_symlinks=False):
                    if relative not in expected:
                        _fail("UNEXPECTED_FILE", "unexpected file in install tree", relative)
                    mode = stat.S_IMODE(child.stat(follow_symlinks=False).st_mode)
                    if mode != 0o600:
                        _fail("UNSAFE_FILE_PERMISSIONS", "installed files must be mode 0600", relative)
                    actual_files.add(relative)
                else:
                    _fail("UNSUPPORTED_ENTRY", "only regular files and directories are allowed", relative)
            except OSError:
                _fail("TARGET_UNREADABLE", "installed entry cannot be inspected", relative)

    walk(root, "")
    for relative, expected_digest in entries:
        if relative not in actual_files:
            _fail("MISSING_FILE", "manifest file is missing", relative)
        full = _safe_full_path(root, relative)
        digest = hashlib.sha256()
        try:
            with open(full, "rb") as handle:
                for chunk in iter(lambda: handle.read(1024 * 1024), b""):
                    digest.update(chunk)
        except OSError:
            _fail("FILE_UNREADABLE", "installed file cannot be read", relative)
        if not hmac.compare_digest(digest.hexdigest(), expected_digest):
            _fail("DIGEST_MISMATCH", "installed file SHA-256 does not match the manifest", relative)

    return {
        "ok": True,
        "files": len(entries),
        "commit": manifest.get("commit"),
        "target": root,
    }


def verify_installed(manifest_path: os.PathLike, target_dir: os.PathLike) -> Dict[str, Any]:
    """Verify every locked file and reject missing, extra, linked, or unsafe entries.

    Returns a small non-secret summary on success and raises :class:`InstallError`
    on any failure.  The target itself must be a private (``0700``) directory.
    """

    manifest = load_manifest(manifest_path)
    return _verify_tree(manifest, target_dir)


def _archive(manifest: Dict[str, Any]) -> Dict[str, bytes]:
    """One bounded download. Never extract an archive path to disk."""
    revision = manifest["commit"]
    url = "https://codeload.github.com/cv-cat/LarkAgentX/tar.gz/" + revision
    if manifest.get("archive") != url:
        _fail("MANIFEST_INVALID", "archive must match the pinned repository and commit")
    wanted = dict(_entries(manifest))
    prefix = "LarkAgentX-" + revision + "/"
    files = {}
    try:
        with urllib.request.urlopen(url, timeout=DEFAULT_FETCH_TIMEOUT) as stream:
            body = stream.read(MAX_BYTES + 1)
        if len(body) > MAX_BYTES:
            _fail("ARCHIVE_TOO_LARGE", "upstream archive too large")
        with tarfile.open(fileobj=io.BytesIO(body), mode="r:gz") as archive:
            size = 0
            for member in archive:
                size += member.size
                if size > MAX_BYTES:
                    _fail("ARCHIVE_TOO_LARGE", "uncompressed archive too large")
                relative = member.name.removeprefix(prefix)
                if relative not in wanted:
                    continue
                if not member.name.startswith(prefix) or not member.isfile() or relative in files:
                    _fail("INVALID_ARCHIVE", "invalid upstream archive member")
                files[relative] = archive.extractfile(member).read()
    except InstallError:
        raise
    except Exception:
        _fail("FETCH_FAILED", "pinned upstream archive could not be downloaded")
    if files.keys() != wanted.keys():
        _fail("MISSING_FILE", "archive is incomplete")
    return files


def _check_target(target: str) -> None:
    try:
        st = os.lstat(target)
    except FileNotFoundError:
        return
    except OSError:
        _fail("TARGET_UNREADABLE", "target directory cannot be inspected")
    if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
        _fail("TARGET_UNSAFE", "target must not be a symlink or non-directory")


def _write_private(stage: str, relative: str, body: bytes) -> None:
    parts = relative.split("/")
    current = stage
    for part in parts[:-1]:
        current = os.path.join(current, part)
        try:
            if os.path.isdir(current) and not os.path.islink(current):
                os.chmod(current, 0o700)
                continue
            os.mkdir(current, 0o700)
        except FileExistsError:
            _fail("UNEXPECTED_ENTRY", "duplicate staged path is not a directory", relative)
        os.chmod(current, 0o700)
    full = _safe_full_path(stage, relative)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(full, flags, 0o600)
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(body)
            handle.flush()
            os.fchmod(handle.fileno(), 0o600)
            os.fsync(handle.fileno())
    except Exception:
        try:
            os.close(fd)
        except OSError:
            pass
        raise


def install_upstream(
    manifest_path: os.PathLike,
    target_dir: os.PathLike,
    fetcher: Optional[Callable[..., bytes]] = None,
) -> Dict[str, Any]:
    """Fetch by relative path (injected tests) or pinned archive, verify and activate."""

    manifest = load_manifest(manifest_path)
    target = os.path.abspath(os.fspath(target_dir))
    _check_target(target)
    parent = os.path.dirname(target) or "."
    try:
        if not os.path.isdir(parent):
            os.makedirs(parent, mode=0o700)
            os.chmod(parent, 0o700)
    except OSError:
        _fail("DATA_DIRECTORY_ERROR", "target parent directory cannot be created")

    stage = tempfile.mkdtemp(prefix="." + (os.path.basename(target) or "upstream") + ".staging-", dir=parent)
    os.chmod(stage, 0o700)
    backup: Optional[str] = None
    try:
        fetch = fetcher or _archive(manifest).__getitem__
        for relative, expected_digest in _entries(manifest):
            try:
                body = fetch(relative)
            except Exception:
                _fail("FETCH_FAILED", "missing upstream file", relative)
            actual_digest = hashlib.sha256(body).hexdigest()
            if not hmac.compare_digest(actual_digest, expected_digest):
                _fail("DIGEST_MISMATCH", "downloaded file SHA-256 does not match the manifest", relative)
            _write_private(stage, relative, body)

        # Verify the complete staged tree, including unexpected entries and modes.
        _verify_tree(manifest, stage)

        if os.path.lexists(target):
            backup = tempfile.mkdtemp(prefix="." + os.path.basename(target) + ".backup-", dir=parent)
            os.rmdir(backup)
            os.replace(target, backup)
        try:
            os.replace(stage, target)
        except OSError:
            if backup is not None and not os.path.lexists(target):
                os.replace(backup, target)
            raise
        try:
            dir_fd = os.open(parent, os.O_RDONLY)
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
        except OSError:
            pass
        return _verify_tree(manifest, target)
    except InstallError:
        raise
    except OSError:
        _fail("INSTALL_IO_ERROR", "upstream installation could not be completed")
    finally:
        if os.path.isdir(stage):
            shutil.rmtree(stage, ignore_errors=True)
        if backup is not None and os.path.isdir(backup):
            shutil.rmtree(backup, ignore_errors=True)


def ensure_data_dir(data_dir: os.PathLike) -> str:
    path = os.path.abspath(os.fspath(data_dir))
    os.makedirs(path, mode=0o700, exist_ok=True)
    if not os.path.isdir(path) or os.path.islink(path):
        _fail("DATA_DIRECTORY_UNSAFE", "data directory must be a real directory")
    # This is a caller-supplied isolated runtime directory, so tightening an
    # existing mode is intentional and protects session credentials.
    os.chmod(path, 0o700)
    return path


def ensure_venv(data_dir: os.PathLike) -> Dict[str, str]:
    """Create the isolated dependency virtualenv at ``<data_dir>/venv``."""

    root = ensure_data_dir(data_dir)
    target = os.path.join(root, "venv")
    if os.path.islink(target) or (os.path.lexists(target) and not os.path.isdir(target)):
        _fail("VENV_UNSAFE", "virtualenv path must be a real directory")
    if not os.path.isdir(target):
        try:
            builder = venv.EnvBuilder(with_pip=True, clear=False, symlinks=True)
            builder.create(target)
        except Exception:
            _fail("VENV_CREATE_FAILED", "isolated virtualenv could not be created")
    python = os.path.join(target, "bin", "python")
    if os.name == "nt":
        python = os.path.join(target, "Scripts", "python.exe")
    if not os.path.isfile(python):
        _fail("VENV_INVALID", "virtualenv Python executable is missing")
    return {"path": target, "python": python}


def install_dependencies(data_dir: os.PathLike) -> None:
    """One isolated, hash-checked install. No pip subprocess runs inside the plugin worker."""
    env = ensure_venv(data_dir)
    requirements = Path(__file__).with_name("requirements.txt")
    digest = hashlib.sha256(requirements.read_bytes()).hexdigest()
    stamp = Path(env["path"]) / ".requirements-sha256"
    if stamp.is_file() and stamp.read_text() == digest:
        return
    subprocess.run([
        env["python"], "-I", "-m", "pip", "--isolated", "--disable-pip-version-check",
        "install", "--no-input", "--index-url", "https://pypi.org/simple",
        "--require-hashes", "-r", str(requirements)
    ], timeout=180, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    stamp.write_text(digest)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--prepare", required=True, action="store_true")
    parser.parse_args()
    os.umask(0o077)
    root = Path.home() / ".orca-lark-bot-bridge"
    try:
        if root.is_symlink():
            return 1
        install_dependencies(root / "personal-web")
        return 0
    except Exception:
        return 1


if __name__ == "__main__":
    sys.exit(main())
