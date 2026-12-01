"""Synthetic-lab witness observations, distinct from relay availability.

The coordinator's fresh challenge and each witness response travel in directed
SyftBox lanes. Signatures establish only that enrolled witnesses observed the
pinned projection and challenge on their replicas during the challenge window.
They do not establish public access, continued reachability or production trust.
"""

import argparse
import json
import os
import secrets
import sqlite3
import stat
import sys
import time
from contextlib import closing
from hashlib import sha256
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from pydantic import Field, ValidationError

from .hierarchy import HierarchyContract, SchemaVersion
from .mailbox import Mailbox
from .models import Identifier, Revision
from .storage import Store

_DOMAIN = b"syftbox-voting:lab-publication-observation:v1\n"
_MAX_WINDOW = 600


class Challenge(HierarchyContract):
    schema_version: SchemaVersion = 1
    election_id: Identifier
    revision: Revision
    context_digest: Revision
    network_domain: Revision
    projection_digest: Revision
    nonce: Revision
    issued_at: int = Field(strict=True, ge=0)
    expires_at: int = Field(strict=True, ge=0)


class Observation(HierarchyContract):
    schema_version: SchemaVersion = 1
    challenge: Challenge
    role: int = Field(strict=True, ge=1, le=5)
    signature: str = Field(pattern=r"^[0-9a-f]{128}$")


def _bytes(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode("ascii")


def _projection_digest(lab):
    return sha256(_bytes(lab.election())).hexdigest()


def _message(challenge, role):
    return _DOMAIN + _bytes({"challenge": challenge.model_dump(mode="json"), "role": role})


def _check_challenge(lab, challenge, now):
    if (not lab.scoped or lab.custodian_policy is None or len(lab.witnesses) != 5
            or len(set(lab.witnesses)) != 5 or lab.organizer in lab.witnesses):
        raise ValueError("Publication observations require the enrolled synthetic custody roster.")
    if (challenge.election_id != lab.definition.id or challenge.revision != lab.revision
            or challenge.context_digest != lab.context_digest
            or challenge.network_domain != lab.custodian_policy.network_domain
            or challenge.projection_digest != _projection_digest(lab)
            or not 0 < challenge.expires_at - challenge.issued_at <= _MAX_WINDOW
            or not challenge.issued_at <= now < challenge.expires_at):
        raise ValueError("The publication challenge is expired or belongs to a different election.")


def _mailbox(lab):
    # Separate namespace avoids treating observations as ballot envelopes.
    return Mailbox(Store(lab.private, lab.root, lab.email, f"lab-pub-{lab.definition.id}"))


def issue_challenge(lab, *, now=None, window=300):
    if lab.email != lab.organizer or type(window) is not int or not 0 < window <= _MAX_WINDOW:
        raise ValueError("Only the organizer can issue a bounded publication challenge.")
    now = int(time.time()) if now is None else now
    lab.election()
    challenge = Challenge(election_id=lab.definition.id, revision=lab.revision,
                          context_digest=lab.context_digest, network_domain=lab.custodian_policy.network_domain,
                          projection_digest=_projection_digest(lab), nonce=secrets.token_hex(32),
                          issued_at=now, expires_at=now + window)
    _check_challenge(lab, challenge, now)
    lane = _mailbox(lab)
    for witness in lab.witnesses:
        lane.send(witness, lab.definition.id, challenge.model_dump(mode="json"))
    return challenge


def observe_challenge(lab, key, *, now=None):
    """Sign only the challenge and projection actually read in this replica."""
    fixed_now = now
    now = int(time.time()) if now is None else now
    if lab.email not in lab.witnesses or lab.email == lab.organizer:
        raise ValueError("Only an enrolled witness can attest a publication.")
    role = lab.witnesses.index(lab.email) + 1
    if key.public_key().public_bytes_raw().hex() != lab.custodian_policy.custodians[role - 1].signing_key:
        raise ValueError("The signing key does not match the enrolled witness role.")
    lane = _mailbox(lab)
    value = lane.read_request(lab.organizer, lab.definition.id)
    if value is None:
        raise LookupError("The publication challenge has not arrived.")
    challenge = Challenge.model_validate(value)
    _check_challenge(lab, challenge, now)
    signature = key.sign(_message(challenge, role)).hex()
    _check_challenge(lab, challenge, int(time.time()) if fixed_now is None else fixed_now)
    observation = Observation(challenge=challenge, role=role, signature=signature)
    lane.send(lab.organizer, lab.definition.id, observation.model_dump(mode="json"))
    return observation


def observation_needed(lab, *, now=None):
    """Avoid launching a signer without a fresh, unfulfilled challenge."""
    now = int(time.time()) if now is None else now
    try:
        role = lab.witnesses.index(lab.email) + 1
        lane = _mailbox(lab)
        incoming = lane.read_request(lab.organizer, lab.definition.id)
        if incoming is None:
            return False
        challenge = Challenge.model_validate(incoming)
        _check_challenge(lab, challenge, now)
        sent = lane._read(lab.email, lab.organizer, lane._filename("request", lab.definition.id))
        if sent is None:
            return True
        try:
            observation = Observation.model_validate(sent)
            if observation.role != role or observation.challenge != challenge:
                return True
            key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(lab.custodian_policy.custodians[role - 1].signing_key))
            key.verify(bytes.fromhex(observation.signature), _message(challenge, role))
            return False
        except (ValueError, ValidationError, InvalidSignature):
            return True
    except (OSError, ValueError, ValidationError):
        return False


def verify_observations(lab, challenge, *, now=None):
    """Count valid responses to the current challenge; never trust filenames alone."""
    if lab.email != lab.organizer:
        raise ValueError("Only the organizer can verify these directed observations.")
    fixed_now = now
    now = int(time.time()) if now is None else now
    _check_challenge(lab, challenge, now)
    lane = _mailbox(lab)
    valid = set()
    for role, witness in enumerate(lab.witnesses, 1):
        value = lane.read_request(witness, lab.definition.id)
        if value is None:
            continue
        try:
            observation = Observation.model_validate(value)
            if observation.role != role or observation.challenge != challenge:
                continue
            key = Ed25519PublicKey.from_public_bytes(bytes.fromhex(lab.custodian_policy.custodians[role - 1].signing_key))
            key.verify(bytes.fromhex(observation.signature), _message(challenge, role))
        except (ValueError, ValidationError, InvalidSignature):
            continue
        valid.add(role)
    _check_challenge(lab, challenge, int(time.time()) if fixed_now is None else fixed_now)
    return len(valid) >= 4


class PublicationCoordinator:
    """Keep the current challenge private and reverify evidence on every use."""

    def __init__(self, lab):
        self.lab = lab
        directory = lab.private
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Publication state requires an owner-only directory.")
        self.path = directory / "publication-observation.sqlite3"
        fd = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1:
                raise ValueError("Publication state requires an owner-only regular file.")
        finally:
            os.close(fd)
        with closing(sqlite3.connect(self.path, timeout=5)) as db, db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("CREATE TABLE IF NOT EXISTS state (id INTEGER PRIMARY KEY CHECK(id=1), challenge TEXT, attempt TEXT, last_attempt INTEGER)")
            db.execute("INSERT OR IGNORE INTO state(id) VALUES (1)")

    def _connect(self):
        db = sqlite3.connect(self.path, timeout=5)
        db.execute("PRAGMA synchronous=FULL")
        return db

    def ensure_challenge(self, *, now=None):
        now = int(time.time()) if now is None else now
        failure = None
        with closing(self._connect()) as db, db:
            db.execute("BEGIN IMMEDIATE")
            payload, _, last = db.execute("SELECT challenge, attempt, last_attempt FROM state WHERE id=1").fetchone()
            if payload:
                try:
                    _check_challenge(self.lab, Challenge.model_validate_json(payload), now)
                    return
                except (ValueError, ValidationError):
                    pass
            if last is not None and now < last + 15:
                return
            try:
                challenge = issue_challenge(self.lab, now=now)
            except (OSError, ValueError, LookupError) as error:
                db.execute("UPDATE state SET challenge=NULL, attempt=NULL, last_attempt=? WHERE id=1", (now,))
                failure = error
            else:
                db.execute("UPDATE state SET challenge=?, attempt=NULL, last_attempt=? WHERE id=1",
                           (challenge.model_dump_json(), now))
        if failure is not None:
            raise failure

    def confirmed(self, *, now=None):
        fixed_now = now
        now = int(time.time()) if now is None else now
        try:
            with closing(self._connect()) as db:
                payload = db.execute("SELECT challenge FROM state WHERE id=1").fetchone()[0]
            if payload is None:
                return False
            if not verify_observations(self.lab, Challenge.model_validate_json(payload), now=fixed_now):
                return False
            with closing(self._connect()) as db:
                current = db.execute("SELECT challenge FROM state WHERE id=1").fetchone()[0]
            if current != payload:
                return False
            _check_challenge(self.lab, Challenge.model_validate_json(payload), int(time.time()) if fixed_now is None else fixed_now)
            return True
        except (OSError, sqlite3.Error, ValueError, LookupError, ValidationError):
            return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--registry", type=Path, required=True)
    parser.add_argument("--relay", required=True)
    parser.add_argument("--email", required=True)
    parser.add_argument("--private", type=Path, required=True)
    parser.add_argument("--datasites", type=Path, required=True)
    parser.add_argument("--election", required=True)
    args = parser.parse_args()
    try:
        from .hierarchy_custody_lab import _role_key
        from .hierarchy_lab_registry import HierarchyLabRegistry

        store = Store(args.private, args.datasites, args.email, "syftbox-voting")
        lab = HierarchyLabRegistry(store, args.registry, args.relay).select(args.election)
        observe_challenge(lab, _role_key(lab.private / "identity"))
    except (OSError, LookupError, ValueError, ValidationError):
        print("Synthetic publication observation unavailable.", file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
