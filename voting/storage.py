"""Atomic JSON persistence with explicit private/public boundaries."""

import hashlib
import json
import os
import tempfile
from pathlib import Path
from datetime import datetime, timezone


def unique_json_fields(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON field")
        result[key] = value
    return result


def read_json(path: Path):
    with path.open("rb") as stream:
        data = stream.read(1_000_001)
    if len(data) > 1_000_000:
        raise ValueError("JSON record exceeds 1 MB")
    try:
        return json.loads(data)
    except RecursionError:
        raise ValueError("JSON record is nested too deeply") from None


def write_json(path: Path, value, *, private=False):
    path.parent.mkdir(parents=True, exist_ok=True)
    # The Go client's built-in ignore rules exclude this temporary filename.
    descriptor, temporary = tempfile.mkstemp(prefix=f"{path.name}.syft.tmp.", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w") as stream:
            json.dump(value, stream, allow_nan=False, sort_keys=True)
            stream.flush()
            os.fsync(stream.fileno())
        os.chmod(temporary, 0o600 if private else 0o644)
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class Store:
    def __init__(self, private: Path, datasites: Path, email: str, app_name: str, legacy_app_names=()):
        self.private = private
        self.datasites = datasites
        self.email = email
        self.app_name = app_name
        self.app_names = tuple(dict.fromkeys((app_name, *legacy_app_names)))
        private.mkdir(parents=True, exist_ok=True, mode=0o700)

    def public(self, email=None, app_name=None):
        return self.datasites / (email or self.email) / "public" / (app_name or self.app_name)

    def public_roots(self, email=None):
        return [self.public(email, name) for name in self.app_names]

    def legacy_roots(self, email=None):
        """Locations used by the original app, for visibility and migration tools.

        They are intentionally not treated as authoritative election records: old
        files can contain private keys and have a different schema. Users import
        those definitions explicitly instead of silently publishing them.
        """
        identity = email or self.email
        return [
            self.datasites / identity / "app_data" / name
            for name in self.app_names
        ] + [
            self.datasites / identity / "api_data" / name
            for name in self.app_names
        ]

    def local_election(self, election_id):
        return self.private / "elections" / f"{election_id}.json"

    def local_ballot(self, election_id, voter):
        voter_id = hashlib.sha256(voter.encode()).hexdigest()
        return self.private / "ballots" / election_id / f"{voter_id}.json"

    def outgoing_vote(self, election_id):
        return self.private / "outgoing" / f"{election_id}.json"

    def vote_decision(self, voter, request_id):
        voter_id = hashlib.sha256(voter.encode()).hexdigest()
        return self.private / "receipts" / voter_id / f"{request_id}.json"

    def published_elections(self):
        for _, record in self.published_entries():
            yield record

    def published_entries(self):
        if not self.datasites.exists():
            return
        for datasite in sorted(self.datasites.iterdir()):
            if not datasite.is_dir() or "@" not in datasite.name:
                continue
            seen = set()
            for root in self.public_roots(datasite.name):
                for path in sorted(root.glob("elections/*.json")):
                    try:
                        record = read_json(path)
                        if (record["creator"] == datasite.name and record["id"] == path.stem
                                and record["id"] not in seen):
                            seen.add(record["id"])
                            yield root, record
                    except (OSError, ValueError, KeyError, TypeError):
                        continue

    def sync_status(self):
        """Return a safe, cheap view of the files visible to this datasite.

        This deliberately reports counts and timestamps only; it never returns
        ballot contents, private keys, or absolute filesystem paths.
        """
        datasite_count = 0
        election_count = 0
        canonical_count = 0
        legacy_count = 0
        latest = None
        if self.datasites.exists():
            for datasite in sorted(self.datasites.iterdir()):
                if not datasite.is_dir() or "@" not in datasite.name:
                    continue
                datasite_count += 1
                for index, root in enumerate(self.public_roots(datasite.name)):
                    for pattern in ("elections/*.json", "results/*.json"):
                        for path in root.glob(pattern):
                            try:
                                stat = path.stat()
                                latest = max(latest or stat.st_mtime, stat.st_mtime)
                                if pattern.startswith("elections"):
                                    election_count += 1
                                    if index == 0:
                                        canonical_count += 1
                                    else:
                                        legacy_count += 1
                            except OSError:
                                continue
                for root in self.legacy_roots(datasite.name):
                    if not root.exists():
                        continue
                    # Do not recursively walk arbitrary Syft event payloads on
                    # every UI health poll. Only known legacy election locations
                    # contribute to migration visibility.
                    paths = list(root.glob("*.json"))
                    for directory in ("elections", "public"):
                        paths.extend(root.glob(f"{directory}/*.json"))
                    for path in paths:
                        try:
                            stat = path.stat()
                            latest = max(latest or stat.st_mtime, stat.st_mtime)
                            legacy_count += 1
                        except OSError:
                            continue
        return {
            "app_name": self.app_name,
            "app_names": list(self.app_names),
            "datasites": datasite_count,
            "elections": election_count,
            "canonical_elections": canonical_count,
            "legacy_files": legacy_count,
            "latest_change": datetime.fromtimestamp(latest, timezone.utc).isoformat() if latest else None,
        }
