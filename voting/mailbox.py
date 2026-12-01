"""Directed request and receipt files carried by authenticated SyftBox sync."""

import json
import os
import re
import stat
from collections.abc import Iterator
from contextlib import ExitStack
from pathlib import Path
from time import monotonic

from .storage import Store, unique_json_fields, write_json


_DOMAIN_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_EMAIL = re.compile(rf"[a-z0-9_+-]+(?:\.[a-z0-9_+-]+)*@(?:{_DOMAIN_LABEL}\.)+{_DOMAIN_LABEL}")
_APP = re.compile(r"[a-z0-9][a-z0-9_.-]{0,62}[a-z0-9]|[a-z0-9]")
_ID = re.compile(r"[a-f0-9]{32}")
_REQUEST = re.compile(r"request-([a-f0-9]{32})\.json")
_EVIDENCE = re.compile(r"evidence-([a-f0-9]{32})\.json")
_MAX_JSON_BYTES = 1_000_000
_DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
_FILE_FLAGS = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
# A local closing check must stop rather than silently omit work if a scan
# exceeds its operational budget. This is not a network-completeness limit.
_CLOSE_SCAN_MAX_ENTRIES = 1_000_000
_CLOSE_SCAN_MAX_BYTES = 1024 * 1024 * 1024
_CLOSE_SCAN_MAX_SECONDS = 30


def valid_email(value: object) -> bool:
    """Accept canonical Go-client identities safe as path parts and ACL values."""
    return (
        isinstance(value, str)
        and len(value) <= 254
        and len(value.partition("@")[0]) <= 64
        and _EMAIL.fullmatch(value) is not None
        and value not in {"guest@syftbox.net", "guest@syft.org"}
    )


def read_synced_object(root: Path, directory_parts: tuple[str, ...], filename: str, *, strict=False) -> dict | None:
    """Read a bounded object; strict mode distinguishes absence from read failure."""
    if any(not part or part in {".", ".."} or "/" in part for part in (*directory_parts, filename)):
        if strict:
            raise OSError("The synchronized object cannot be read.")
        return None
    try:
        with ExitStack() as stack:
            try:
                directory = os.open(root, _DIRECTORY_FLAGS)
            except FileNotFoundError:
                if strict:
                    raise OSError("The synchronized object cannot be read.") from None
                return None
            stack.callback(os.close, directory)
            for component in directory_parts:
                directory = os.open(component, _DIRECTORY_FLAGS, dir_fd=directory)
                stack.callback(os.close, directory)
            descriptor = os.open(filename, _FILE_FLAGS, dir_fd=directory)
            with os.fdopen(descriptor, "rb") as stream:
                if not stat.S_ISREG(os.fstat(stream.fileno()).st_mode):
                    if strict:
                        raise OSError("The synchronized object cannot be read.")
                    return None
                encoded = stream.read(_MAX_JSON_BYTES + 1)
        if len(encoded) > _MAX_JSON_BYTES:
            if strict:
                raise OSError("The synchronized object cannot be read.")
            return None
        value = json.loads(encoded, object_pairs_hook=unique_json_fields)
        if isinstance(value, dict):
            return value
        if strict:
            raise OSError("The synchronized object cannot be read.")
        return None
    except FileNotFoundError:
        # The sender's directed directory or the receipt may not exist yet.
        return None
    except (OSError, ValueError, RecursionError):
        if strict:
            raise OSError("The synchronized object cannot be read.") from None
        return None


class Mailbox:
    """Read directed mail from sender-owned datasites and publish to our own."""

    def __init__(self, store: Store, *, witnesses: tuple[str, ...] = ()):
        if not valid_email(store.email):
            raise ValueError("Invalid SyftBox identity for voting")
        if _APP.fullmatch(store.app_name) is None or ".." in store.app_name:
            raise ValueError("Invalid SyftBox app name for voting")
        if any(not valid_email(witness) for witness in witnesses) or len(set(witnesses)) != len(witnesses):
            raise ValueError("Invalid mailbox witness roster")
        self.root = Path(store.datasites).absolute()
        self.email = store.email
        self.namespace = f"{store.app_name}-rpc"
        self.witnesses = witnesses

    def _directory_parts(self, owner: str, recipient: str) -> tuple[str, ...]:
        if not valid_email(owner) or not valid_email(recipient):
            raise ValueError("Invalid SyftBox mailbox identity")
        return owner, "private", self.namespace, recipient

    @staticmethod
    def _filename(kind: str, request_id: str) -> str:
        if not isinstance(request_id, str) or _ID.fullmatch(request_id) is None:
            raise ValueError("Invalid voting request ID")
        return f"{kind}-{request_id}.json"

    def _directory(self, owner: str, recipient: str, *, create: bool = False) -> Path:
        current = self.root
        if not stat.S_ISDIR(current.lstat().st_mode):
            raise ValueError("Invalid SyftBox datasites directory")
        for component in self._directory_parts(owner, recipient):
            current /= component
            if create:
                try:
                    current.mkdir(mode=0o700)
                except FileExistsError:
                    pass
            if not stat.S_ISDIR(current.lstat().st_mode):
                raise ValueError("Invalid SyftBox mailbox directory")
        return current

    def _read(self, owner: str, recipient: str, filename: str, *, strict=False) -> dict | None:
        try:
            parts = self._directory_parts(owner, recipient)
        except ValueError:
            if strict:
                raise OSError("The synchronized object cannot be read.") from None
            return None
        return read_synced_object(self.root, parts, filename, strict=strict)

    def _write(self, recipient: str, filename: str, record: dict) -> None:
        directory = self._directory(self.email, recipient, create=True)
        path = directory / filename
        try:
            if not stat.S_ISREG(path.lstat().st_mode):
                raise ValueError("Invalid SyftBox mailbox file")
        except FileNotFoundError:
            pass
        existing = self._read(self.email, recipient, filename)
        # Python considers True == 1 and 1 == 1.0, whereas wire contracts do
        # not. Compare canonical JSON representations so an invalid replica
        # is not mistaken for a correctly published receipt or policy.
        try:
            same = json.dumps(existing, sort_keys=True, ensure_ascii=True, allow_nan=False) == json.dumps(
                record, sort_keys=True, ensure_ascii=True, allow_nan=False)
        except (TypeError, ValueError, RecursionError):
            same = False
        if not same:
            write_json(path, record, private=True)

    def _publish(self, recipient: str, request_id: str, kind: str, record: dict) -> None:
        filename = self._filename(kind, request_id)
        # A separate terminal policy lets the recipient read only envelopes in
        # this lane. Only the datasite owner can write files or change the ACL.
        policy = {
            "terminal": True,
            "rules": [
                {"pattern": "request-*.json", "access": {"read": list(dict.fromkeys((recipient, *self.witnesses)))}},
                {"pattern": "receipt-*.json", "access": {"read": [recipient]}},
            ],
        }
        if self.witnesses:
            policy["rules"].append({"pattern": "evidence-*.json", "access": {"read": list(self.witnesses)}})
        self._write(recipient, "syft.pub.yaml", policy)
        self._write(recipient, filename, record)

    def send(self, recipient: str, request_id: str, record: dict) -> None:
        self._publish(recipient, request_id, "request", record)

    def requests(self) -> Iterator[tuple[str, str, Path]]:
        yield from self._requests_for(self.email)

    def closing_requests(self, *, include_owner) -> Iterator[tuple[str, str, dict]]:
        """Inspect locally observable requests, refusing ambiguous reads.

        This does not provide a filesystem snapshot or establish when an item
        arrived. The synchronizer does not participate in the ledger lock.
        """
        entries = 0
        consumed = 0
        deadline = monotonic() + _CLOSE_SCAN_MAX_SECONDS

        def check_time():
            # Cooperative only: an individual filesystem operation may block.
            if monotonic() >= deadline:
                raise OSError("The local closing scan exceeded its time limit.")

        def count_entry():
            nonlocal entries
            check_time()
            entries += 1
            if entries > _CLOSE_SCAN_MAX_ENTRIES:
                raise OSError("The local closing scan exceeded its entry limit.")

        def check_lineage(lineage):
            for parent, name, expected in lineage:
                check_time()
                current = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if (not stat.S_ISDIR(current.st_mode)
                        or (current.st_dev, current.st_ino) != expected):
                    raise OSError("A local mailbox directory changed during inspection.")

        try:
            check_time()
            with ExitStack() as root_stack:
                root = os.open(self.root, _DIRECTORY_FLAGS)
                root_stack.callback(os.close, root)
                root_identity = os.fstat(root)
                with os.scandir(root) as datasites:
                    for datasite in datasites:
                        count_entry()
                        owner = datasite.name
                        if not valid_email(owner) or not include_owner(owner):
                            continue
                        with ExitStack() as lane_stack:
                            # A datasite observed above disappearing is ambiguous;
                            # unlike a missing directed lane, it is not empty.
                            owner_before = datasite.stat(follow_symlinks=False)
                            directory = os.open(owner, _DIRECTORY_FLAGS, dir_fd=root)
                            lane_stack.callback(os.close, directory)
                            owner_after = os.fstat(directory)
                            if (owner_before.st_dev, owner_before.st_ino) != (owner_after.st_dev, owner_after.st_ino):
                                raise OSError("A local datasite changed during inspection.")
                            lineage = [(root, owner, (owner_after.st_dev, owner_after.st_ino))]
                            missing = False
                            for component in ("private", self.namespace, self.email):
                                check_time()
                                try:
                                    before = os.stat(component, dir_fd=directory, follow_symlinks=False)
                                except FileNotFoundError:
                                    # Most datasites have not sent anything to this lane.
                                    missing = True
                                    break
                                if not stat.S_ISDIR(before.st_mode):
                                    raise OSError("A local mailbox lane is not a directory.")
                                parent = directory
                                directory = os.open(component, _DIRECTORY_FLAGS, dir_fd=parent)
                                lane_stack.callback(os.close, directory)
                                after = os.fstat(directory)
                                if (before.st_dev, before.st_ino) != (after.st_dev, after.st_ino):
                                    raise OSError("A local mailbox lane changed during inspection.")
                                lineage.append((parent, component, (after.st_dev, after.st_ino)))
                            if missing:
                                check_lineage(lineage)
                                continue
                            with os.scandir(directory) as lane:
                                for entry in lane:
                                    count_entry()
                                    match = _REQUEST.fullmatch(entry.name)
                                    if not match:
                                        continue
                                    observed = entry.stat(follow_symlinks=False)
                                    if not stat.S_ISREG(observed.st_mode):
                                        raise OSError("A local request is not a regular file.")
                                    descriptor = os.open(entry.name, _FILE_FLAGS, dir_fd=directory)
                                    with os.fdopen(descriptor, "rb") as stream:
                                        before = os.fstat(stream.fileno())
                                        if (not stat.S_ISREG(before.st_mode)
                                                or (observed.st_dev, observed.st_ino) != (before.st_dev, before.st_ino)):
                                            raise OSError("A local request is not a regular file.")
                                        encoded = stream.read(_MAX_JSON_BYTES + 1)
                                        after = os.fstat(stream.fileno())
                                    named_after = os.stat(entry.name, dir_fd=directory, follow_symlinks=False)
                                    consumed += len(encoded)
                                    if (len(encoded) > _MAX_JSON_BYTES or consumed > _CLOSE_SCAN_MAX_BYTES
                                            or (before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns, before.st_ctime_ns)
                                            != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
                                            or (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns, after.st_ctime_ns)
                                            != (named_after.st_dev, named_after.st_ino, named_after.st_size,
                                                named_after.st_mtime_ns, named_after.st_ctime_ns)):
                                        raise OSError("A local request could not be inspected safely.")
                                    value = json.loads(encoded, object_pairs_hook=unique_json_fields)
                                    if not isinstance(value, dict):
                                        raise OSError("A local request is invalid.")
                                    check_time()
                                    yield owner, match[1], value
                            check_lineage(lineage)
                check_time()
                current_root = os.stat(self.root, follow_symlinks=False)
                if (not stat.S_ISDIR(current_root.st_mode)
                        or (current_root.st_dev, current_root.st_ino) != (root_identity.st_dev, root_identity.st_ino)):
                    raise OSError("The local datasites root changed during inspection.")
        except (OSError, ValueError, RecursionError) as error:
            raise OSError("The local closing scan is incomplete or invalid.") from error

    def _requests_for(self, recipient: str) -> Iterator[tuple[str, str, Path]]:
        try:
            if not stat.S_ISDIR(self.root.lstat().st_mode):
                return
            for datasite in self.root.iterdir():
                owner = datasite.name
                if not valid_email(owner):
                    continue
                try:
                    directory = self._directory(owner, recipient)
                    for path in directory.iterdir():
                        match = _REQUEST.fullmatch(path.name)
                        if not match:
                            continue
                        try:
                            if stat.S_ISREG(path.lstat().st_mode):
                                yield owner, match[1], path
                        except OSError:
                            continue
                except (OSError, ValueError):
                    continue
        except OSError:
            return

    def read_request(self, owner: str, request_id: str) -> dict | None:
        return self._read(owner, self.email, self._filename("request", request_id))

    def reply(self, recipient: str, request_id: str, record: dict) -> None:
        self._publish(recipient, request_id, "receipt", record)

    def receipt(self, expected_sender: str, request_id: str, *, strict=False) -> dict | None:
        return self._read(expected_sender, self.email, self._filename("receipt", request_id), strict=strict)

    def sent_receipt(self, recipient: str, request_id: str) -> dict | None:
        return self._read(self.email, recipient, self._filename("receipt", request_id))

    def attest(self, recipient: str, request_id: str, record: dict) -> None:
        if not self.witnesses:
            raise ValueError("No witnesses are enrolled for this mailbox")
        self._publish(recipient, request_id, "evidence", record)

    def sync_receipt_publication(self, recipient: str, request_id: str, *, evidence: bool) -> None:
        """Synchronize the local directed files; this is not remote delivery."""
        filenames = ["syft.pub.yaml", self._filename("receipt", request_id)]
        if evidence:
            filenames.append(self._filename("evidence", request_id))
        parts = self._directory_parts(self.email, recipient)
        with ExitStack() as stack:
            directory = os.open(self.root, _DIRECTORY_FLAGS)
            stack.callback(os.close, directory)
            directories = [directory]
            for part in parts:
                directory = os.open(part, _DIRECTORY_FLAGS, dir_fd=directory)
                stack.callback(os.close, directory)
                directories.append(directory)
            for filename in filenames:
                fd = os.open(filename, _FILE_FLAGS, dir_fd=directory)
                try:
                    if not stat.S_ISREG(os.fstat(fd).st_mode):
                        raise OSError("The local publication cannot be synchronized")
                    os.fsync(fd)
                finally:
                    os.close(fd)
            # Synchronize each ancestor too: a newly-created lane is not
            # durable merely because its contents are synchronized.
            for fd in reversed(directories):
                os.fsync(fd)

    def witnessed_requests(self, organizer: str) -> Iterator[tuple[str, str, dict]]:
        self._require_witness()
        for voter, request_id, path in self._requests_for(organizer):
            record = self._read(voter, organizer, path.name)
            if record is not None:
                yield voter, request_id, record

    def witnessed_evidence(self, organizer: str) -> Iterator[tuple[str, str, dict]]:
        self._require_witness()
        if not valid_email(organizer):
            raise ValueError("Invalid SyftBox organizer")
        try:
            box = self.root / organizer / "private" / self.namespace
            for lane in box.iterdir():
                voter = lane.name
                if not valid_email(voter):
                    continue
                try:
                    for path in self._directory(organizer, voter).iterdir():
                        match = _EVIDENCE.fullmatch(path.name)
                        if match and (record := self._read(organizer, voter, path.name)) is not None:
                            yield voter, match[1], record
                except (OSError, ValueError):
                    continue
        except OSError:
            return

    def _require_witness(self) -> None:
        if self.email not in self.witnesses:
            raise PermissionError("Only an enrolled witness can inspect certified mailbox evidence")
