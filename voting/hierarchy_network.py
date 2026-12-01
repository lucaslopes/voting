"""Experimental SyftBox ballot transport and ledger for synthetic lab runs."""

import ipaddress
import json
import os
import re
import signal
import sqlite3
import stat
import subprocess
import sys
import time
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from threading import BoundedSemaphore, Lock, Thread
from typing import Literal
from urllib.parse import urlsplit
from uuid import uuid4

from fastapi import APIRouter, Depends, Header, HTTPException, Response
from pydantic import Field, ValidationError

from .hierarchy import BudgetDefinition, HierarchyContract, SchemaVersion, definition_revision, instant
from .hierarchy_binding import ballot_binding, request_binding
from .hierarchy_catalogue import network_scope_id
from .hierarchy_sequence import (
    MAX_SEQUENCE, SequenceBusy, next_sequence, read_receipt_observation, read_reservation,
    reservation_lock, reservation_names, sync_reservation, write_receipt_observation,
)
from .hierarchy_finalization import CustodianPolicy
from .hierarchy_ledger import (
    CloseManifest, HierarchyLedger, LedgerBusy, LedgerConflict, LedgerReceipt, MAX_ENVELOPE_BYTES,
    OpaquePayload, VerificationUnavailable, ballot_digest, parse_ballot,
)
from .mailbox import Mailbox, read_synced_object
from .models import Identifier
from .hierarchy_public_result import (
    CertifiedBudgetResult, MAX_TRANSPORT_OPTIONS, MIN_TRANSPORT_OPTIONS, verify_public_ceremony, verify_public_result,
)
from .hierarchy_publication import publish_json_once
from .storage import Store, write_json


LAB_NAMESPACE = "syftbox-voting-hierarchy-lab"
LAB_ELECTION_FILE = "election.json"
LAB_RESULT_FILE = "result.json"
LAB_WITHHELD_FILE = "withheld.json"
LAB_CHECKPOINT_DIR = f"{LAB_NAMESPACE}-checkpoint"
LAB_CHECKPOINT_FILE = "closed.json"
LAB_EMAIL = re.compile(r"[a-z][a-z0-9_-]{0,62}@example\.org")
OUTBOX_SCAN_LIMIT = 32
_PUBLICATION_WORKERS = BoundedSemaphore(2)
_RECEIPT_TRANSITIONS = {
    "received": frozenset({"received", "accepted", "rejected", "superseded", "included"}),
    "accepted": frozenset({"accepted", "superseded", "included"}),
    "rejected": frozenset({"rejected"}),
    "superseded": frozenset({"superseded"}),
    "included": frozenset({"included"}),
}


class LabConfiguration(HierarchyContract):
    definition: BudgetDefinition
    public_context: str = Field(min_length=1, max_length=24_000)
    verifier: str = Field(min_length=1, max_length=4096)
    witnesses: tuple[str, ...] = Field(default=(), strict=False, max_length=5)
    custodian_policy: CustodianPolicy | None = None
    random_custody: bool = False
    public_ceremony: dict | None = None
    stream_aggregation: bool = False
    # Selecting this experimental mode is the operator's explicit assertion
    # that no older publisher is running; it cannot verify that assertion.
    receipt_publication_mode: Literal["legacy", "experimental-exclusive"] = "legacy"

    def supports_width(self):
        count = len(self.definition.options)
        return (MIN_TRANSPORT_OPTIONS <= count <= MAX_TRANSPORT_OPTIONS) if self.random_custody else count == 3


class EncryptedSubmission(HierarchyContract):
    request_id: Identifier
    ciphertext_b64: OpaquePayload
    proof_b64: OpaquePayload


class LabWithheldClosure(HierarchyContract):
    schema_version: SchemaVersion
    election_id: Identifier
    state: Literal["withheld"]


class LabRoleDenied(PermissionError):
    """An authenticated lab identity tried to perform another role's action."""


class LabPublicationPending(LookupError):
    """The owner's local projection has not been confirmed by the relay."""


class LabScopeMismatch(ValueError):
    """The local submission is not bound to the requested relay origin."""


def _lab_relay(endpoint):
    target = urlsplit(endpoint)
    if target.scheme != "http" or not target.port:
        return False
    try:
        return ipaddress.ip_address(target.hostname).is_loopback
    except ValueError:
        return False


def lab_domain(relay):
    if not _lab_relay(relay):
        raise ValueError("Custodian fixture commands require the local relay.")
    return sha256(f"syftbox-voting:custody-lab:v1\n{relay.rstrip('/')}".encode("ascii")).hexdigest()


def read_lab_file(path: Path, limit: int = 100_000):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                or info.st_nlink != 1 or info.st_mode & 0o077):
            raise ValueError("The hierarchy lab configuration must be a private regular file.")
        payload = stream.read(limit + 1)
    if len(payload) > limit:
        raise ValueError("The hierarchy lab configuration exceeds its size limit.")
    return payload


def _read_config(path: Path):
    return LabConfiguration.model_validate_json(read_lab_file(path))


class HierarchyNetworkLab:
    def __init__(self, store: Store, config_path: Path, relay_endpoint: str, *, scoped=False, require_parent=None,
                 checked_config: LabConfiguration | None = None, owner_publication_pending=False, registry_path=None):
        if not LAB_EMAIL.fullmatch(store.email) or not _lab_relay(relay_endpoint):
            raise ValueError("Hierarchy laboratory requires reserved example.org identities and a numeric loopback relay.")
        if not config_path.is_absolute() or config_path.resolve().is_relative_to(store.datasites.resolve()):
            raise ValueError("The hierarchy lab configuration must be outside synchronized data.")
        config = checked_config if checked_config is not None else _read_config(config_path)
        self.configuration = config
        if scoped and (not config.random_custody or config.public_ceremony is None or config.custodian_policy is None):
            raise ValueError("A scoped lab election requires an endorsed ceremony and pinned custody policy.")
        self.definition = config.definition
        self.organizer = self.definition.organizer
        if (not LAB_EMAIL.fullmatch(self.organizer) or not config.supports_width()
                or (self.definition.parent is not None and (not scoped or require_parent is None))
                or self.definition.eligibility.mode != "network"):
            raise ValueError("The synthetic lab requires public network eligibility and a supported number of options.")
        if not Path(config.verifier).is_absolute() or not os.access(config.verifier, os.X_OK):
            raise ValueError("A prepared native proof verifier is required.")
        self.email = store.email
        self.verifier = config.verifier
        self.public_context = config.public_context
        self.context_digest = sha256(config.public_context.encode("utf-8")).hexdigest()
        self.revision = definition_revision(self.definition)
        self.custodian_policy = config.custodian_policy
        self.random_custody = config.random_custody
        self.public_ceremony = config.public_ceremony
        self.witnesses = config.witnesses
        self._receipt_outbox_enabled = config.receipt_publication_mode == "experimental-exclusive"
        if self.witnesses and (len(self.witnesses) != 5 or len(set(self.witnesses)) != 5
                               or self.organizer in self.witnesses
                               or any(not LAB_EMAIL.fullmatch(email) for email in self.witnesses)):
            raise ValueError("The laboratory requires five distinct synthetic witnesses separate from the organizer.")
        if self.custodian_policy is not None and (
            not self.witnesses or self.custodian_policy.network_domain != lab_domain(relay_endpoint)
            or self.custodian_policy.election_id != self.definition.id or self.custodian_policy.revision != self.revision
            or self.custodian_policy.context_digest != self.context_digest
        ):
            raise ValueError("The pinned custody policy belongs to a different lab election or relay.")
        if self.random_custody and self.custodian_policy is None:
            raise ValueError("The random custody lab requires a pinned public policy.")
        if self.public_ceremony is not None:
            if not self.random_custody:
                raise ValueError("A signed ceremony requires random custody.")
            verify_public_ceremony(self.public_ceremony, self.definition, self.custodian_policy, self.public_context, self.verifier)
        self.scoped = scoped
        self._owner_publication = owner_publication_pending
        self._registry_path = registry_path
        self._private_root = store.private
        self._relay_endpoint = relay_endpoint
        self._publication_worker = None
        self._publication_worker_lock = Lock()
        self._publication_attempt = 0.0
        self.namespace = f"{LAB_NAMESPACE}-{self.definition.id}" if scoped else LAB_NAMESPACE
        self.private = store.private / "hierarchy-network-lab"
        if scoped:
            self.private.mkdir(mode=0o700, exist_ok=True)
            metadata = self.private.lstat()
            if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
                raise ValueError("Scoped hierarchy state requires an owner-only directory.")
            self.private /= self.definition.id
        self._require_parent = require_parent
        self.mailbox = Mailbox(Store(self.private, store.datasites, store.email, self.namespace), witnesses=self.witnesses)
        self.root = self.mailbox.root
        self.outbound = self.private / "outbound"
        self.outbound.mkdir(mode=0o700, exist_ok=True)
        self._publication_coordinator = None
        if self._owner_publication:
            from .hierarchy_publication_witness import PublicationCoordinator

            self._publication_coordinator = PublicationCoordinator(self)
        self._outbox_scan = None
        self.post_lock = Lock()
        self.result_lock = Lock()
        # This cursor only schedules attempts; the ledger remains the sole
        # authority for verification and survives restart independently.
        self._verification_cursor = 0
        self._verification_through = None
        self._verification_lock = Lock()
        self._receipt_publication_cursor = 0
        self._receipt_publication_through = None
        self._receipt_publication_schedule_lock = Lock()
        self._verified_result = None
        self.ledger = None
        self.witness = None
        if self.email == self.organizer:
            self.ledger = HierarchyLedger(self.private / "ledger", verifier=self.verify,
                                          transition_guard=self.require_parent if self.definition.parent is not None else None,
                                          publication_outbox=self._receipt_outbox_enabled)
            self.ledger.register(self.definition, authenticated_organizer=self.email, context_digest=self.context_digest)
        if self.email in self.witnesses:
            from .hierarchy_checkpoint import WitnessIntake

            witness_dir = self.private / "observer"
            self.witness = WitnessIntake(witness_dir, self.definition, self.context_digest,
                                         provision=not witness_dir.exists())

    def projection(self):
        projection = {"definition": self.definition.model_dump(mode="json"), "revision": self.revision,
                      "context_digest": self.context_digest, "public_context": self.public_context}
        if self.custodian_policy is not None:
            projection["custodian_policy"] = self.custodian_policy.model_dump(mode="json")
        if self.public_ceremony is not None:
            projection["public_ceremony"] = self.public_ceremony
        if self.scoped:
            roster = "\n".join(("syftbox-voting:lab-witness-roster:v1", self.revision, self.context_digest, *self.witnesses))
            projection["witness_roster_digest"] = sha256(roster.encode("ascii")).hexdigest()
        return projection

    @property
    def public_parts(self):
        return self.organizer, "public", self.namespace

    @property
    def checkpoint_parts(self):
        return self.organizer, "private", f"{self.namespace}-checkpoint"

    def _owned_directory(self, parts):
        path = self.root
        if not stat.S_ISDIR(path.lstat().st_mode):
            raise ValueError("Invalid hierarchy lab publication directory.")
        for component in parts:
            path /= component
            path.mkdir(mode=0o700, exist_ok=True)
            if not stat.S_ISDIR(path.lstat().st_mode):
                raise ValueError("Invalid hierarchy lab publication directory.")
        return path

    def start(self):
        self.require_parent()
        if self.ledger is not None:
            path = self._owned_directory(self.public_parts)
            policy = {"terminal": True, "rules": [{"pattern": LAB_ELECTION_FILE, "access": {"read": ["*"]}}]}
            if self.custodian_policy is not None:
                policy["rules"].append({"pattern": LAB_RESULT_FILE, "access": {"read": ["*"]}})
            if self.scoped:
                policy["rules"].append({"pattern": LAB_WITHHELD_FILE, "access": {"read": ["*"]}})
            if read_synced_object(self.root, self.public_parts, "syft.pub.yaml") != policy:
                write_json(path / "syft.pub.yaml", policy)
            projection = self.projection()
            if read_synced_object(self.root, self.public_parts, LAB_ELECTION_FILE) != projection:
                write_json(path / LAB_ELECTION_FILE, projection)
            if manifest := self.ledger.read_manifest(self.definition.id, authenticated_organizer=self.email):
                self._publish_closure(manifest)
        if self.scoped:
            self.election()
        self._publication_tick()
        self._resume_outbox()

    def _resume_outbox(self):
        if self.witness is not None:
            return
        with self.post_lock:
            if self._outbox_scan is None:
                self._outbox_scan = os.scandir(self.outbound)
            for _ in range(OUTBOX_SCAN_LIMIT):
                entry = next(self._outbox_scan, None)
                if entry is None:
                    self._outbox_scan.close()
                    self._outbox_scan = None
                    break
                match = re.fullmatch(r"([a-f0-9]{32})\.json", entry.name)
                if match is None:
                    continue
                request_id = match[1]
                try:
                    _, record = self._local_record(request_id)
                    # Records without an origin binding predate v2. Their origin
                    # cannot be inferred after a relay change, so only an explicit
                    # legacy request may retry them.
                    scope = record.get("network_scope_id")
                    if not isinstance(scope, str) or scope != network_scope_id(self._relay_endpoint):
                        continue
                    with reservation_lock(self.private, request_id, timeout=0):
                        _, record = self._local_record(request_id)
                        self._require_record_scope(record, scope)
                        # Only an explicit, durably recorded authorization can
                        # trigger replay. Older v2 records without a state and
                        # locally held envelopes remain preserved in quarantine.
                        if record.get("delivery_state") != "send_authorized":
                            continue
                        fields = record.get("envelope")
                        if not fields or self._receipt_locked(request_id, scope=scope)["status"] != "queued":
                            continue
                        envelope = parse_ballot(json.dumps(fields).encode("ascii"))
                        if (envelope.request_id, envelope.election_id, envelope.revision, envelope.context_digest) != (
                            request_id, self.definition.id, self.revision, self.context_digest,
                        ):
                            continue
                    self._send_envelope(envelope, scope=scope)
                except (OSError, ValueError, LookupError):
                    continue

    def election(self):
        self.require_parent()
        observed = read_synced_object(self.root, self.public_parts, LAB_ELECTION_FILE)
        if json.dumps(observed, sort_keys=True, separators=(",", ":"), ensure_ascii=True) != json.dumps(
            self.projection(), sort_keys=True, separators=(",", ":"), ensure_ascii=True,
        ):
            raise LookupError("The laboratory election has not arrived from its organizer.")
        return observed

    def require_parent(self):
        if self.definition.parent is not None:
            self._require_parent(self.definition)

    def _local_record(self, request_id):
        path = self.outbound / f"{request_id}.json"
        try:
            record = read_reservation(self.outbound, request_id)
        except FileNotFoundError:
            raise LookupError("No local submission with this request ID.") from None
        except ValueError:
            raise OSError("The private submission record could not be read.") from None
        if not isinstance(record, dict) or type(record.get("sequence")) is not int:
            raise OSError("The private submission record has an invalid format.")
        if "delivery_state" in record and (
            not isinstance(record["delivery_state"], str)
            or record["delivery_state"] not in {"held", "send_authorized"} or "network_scope_id" not in record
            or not isinstance(record.get("envelope"), dict)
        ):
            raise OSError("The private submission record has an invalid delivery state.")
        return path, record

    def _require_scope(self, scope):
        current = network_scope_id(self._relay_endpoint)
        if (not isinstance(scope, str) or not re.fullmatch(r"[0-9a-f]{64}", scope)
                or current is None or scope != current):
            raise LabScopeMismatch("The local submission is not bound to this relay origin.")

    def _require_record_scope(self, record, scope):
        if scope is None:
            if "network_scope_id" in record:
                raise LabScopeMismatch("The local submission uses a different protocol version.")
            return
        self._require_scope(scope)
        if record.get("network_scope_id") != scope:
            raise LabScopeMismatch("The local submission is not bound to this relay origin.")
        if (record.get("voter"), record.get("election_id"), record.get("revision"), record.get("context_digest")) != (
            self.email, self.definition.id, self.revision, self.context_digest,
        ):
            # Earlier v2 records did not prove which identity and election
            # context reserved the request. Keep them on disk in quarantine.
            raise LabScopeMismatch("The local submission has an unknown identity or election context.")

    def prepare(self, *, scope=None):
        if scope is not None:
            self._require_scope(scope)
        self._require_voter()
        self._require_publication()
        self.election()
        with self.post_lock:
            sequence = next_sequence(self.outbound)
            request_id = uuid4().hex
            if scope is not None:
                self._require_scope(scope)
            record = {"sequence": sequence}
            if scope is not None:
                record.update({"network_scope_id": scope, "voter": self.email, "election_id": self.definition.id,
                               "revision": self.revision, "context_digest": self.context_digest})
            write_json(self.outbound / f"{request_id}.json", record, private=True)
            sync_reservation(self.outbound, request_id)
        binding = request_binding(self.context_digest, self.definition.id, self.revision, request_id, self.email, sequence)
        prepared = {"request_id": request_id, "sequence": sequence, "binding": binding, "public_context": self.public_context}
        if scope is not None:
            prepared["network_scope_id"] = scope
        if len(self.definition.options) != 3:
            prepared["option_count"] = len(self.definition.options)
        return prepared

    def _persist_submission(self, submission: EncryptedSubmission, *, scope, held):
        """Persist an exact envelope, serializing an explicit held-to-send transition."""
        if held and scope is None:
            raise LabScopeMismatch("Local holding requires a bound laboratory scope.")
        if scope is not None:
            self._require_scope(scope)
        self._require_voter()
        self._require_publication()
        self.election()
        with self.post_lock:
            # Avoid creating a persistent lock for an unknown or unauthorized
            # request. Recheck under the lock before accessing or updating it.
            _, candidate = self._local_record(submission.request_id)
            self._require_record_scope(candidate, scope)
            # Keep persistent lock files outside the bounded outbox scan.
            with reservation_lock(self.private, submission.request_id):
                path, record = self._local_record(submission.request_id)
                self._require_record_scope(record, scope)
                fields = submission.model_dump() | {"schema_version": 1, "election_id": self.definition.id,
                                                     "revision": self.revision, "context_digest": self.context_digest,
                                                     "sequence": record["sequence"]}
                # The actual file writer emits sorted JSON with spaces. Check that
                # representation too before handing the envelope to SyftBox.
                encoded = json.dumps(fields, sort_keys=True).encode("ascii")
                envelope = parse_ballot(encoded)
                previous = record.get("envelope")
                if previous is not None and previous != envelope.model_dump():
                    raise LedgerConflict("The local request ID is already assigned to a different encrypted submission.")
                if held and previous is not None and record.get("delivery_state") != "held":
                    raise LedgerConflict("A submitted request cannot be returned to local holding.")
                if held:
                    try:
                        observation = read_receipt_observation(self.private, submission.request_id)
                    except ValueError:
                        raise OSError("The private receipt observation could not be read.") from None
                    if observation is not None or self.mailbox.receipt(self.organizer, submission.request_id, strict=True) is not None:
                        raise LedgerConflict("A request with a receipt cannot be held locally.")
                if previous is None:
                    stored = {"sequence": envelope.sequence, "envelope": envelope.model_dump()}
                    if scope is not None:
                        stored.update({"network_scope_id": scope, "voter": self.email,
                                       "election_id": self.definition.id, "revision": self.revision,
                                       "context_digest": self.context_digest})
                    if scope is not None:
                        # The explicit state is committed with the envelope.
                        # Missing state on older records is not permission to send.
                        stored["delivery_state"] = "held" if held else "send_authorized"
                    if len(json.dumps(stored).encode("ascii")) > MAX_ENVELOPE_BYTES:
                        raise ValueError("The encrypted request exceeds its size limit.")
                    write_json(path, stored, private=True)
                elif not held and scope is not None and record.get("delivery_state") != "send_authorized":
                    # Only an explicit submit authorizes automatic recovery of
                    # this exact held or older unclassified envelope.
                    promoted = dict(record)
                    promoted["delivery_state"] = "send_authorized"
                    if len(json.dumps(promoted).encode("ascii")) > MAX_ENVELOPE_BYTES:
                        raise ValueError("The encrypted request exceeds its size limit.")
                    write_json(path, promoted, private=True)
                # A prior write may have reached disk but failed its sync. A
                # retry must not send until the reservation is durable too.
                sync_reservation(self.outbound, submission.request_id)
        return envelope

    def hold_locally(self, submission: EncryptedSubmission, *, scope):
        """Hold one encrypted v2 laboratory ballot; do not transmit or auto-replay.

        This primitive backs the authenticated synthetic laboratory hold route;
        it is not a browser recovery API.
        It does not authenticate a new browser origin, prove inclusion, or
        establish the identity of the relay or the local process.
        """
        envelope = self._persist_submission(submission, scope=scope, held=True)
        return {"request_id": envelope.request_id, "sequence": envelope.sequence,
                "network_scope_id": scope, "local_envelope_digest": ballot_digest(envelope),
                "status": "held"}

    def submit(self, submission: EncryptedSubmission, *, scope=None):
        envelope = self._persist_submission(submission, scope=scope, held=False)
        if scope is None:
            self._send_envelope(envelope)
        else:
            self._send_envelope(envelope, scope=scope)
        return self.receipt(submission.request_id, scope=scope)

    def _send_envelope(self, envelope, *, scope=None):
        if scope is not None:
            self._require_scope(scope)
        self._require_publication()
        self.election()
        if scope is not None:
            self._require_scope(scope)
        self.mailbox.send(self.organizer, envelope.request_id, envelope.model_dump())

    def _require_publication(self):
        if self.owner_publication_pending:
            raise LabPublicationPending("The local publication is awaiting enrolled witness observations.")

    @property
    def owner_publication_pending(self):
        return self._owner_publication and not self._publication_coordinator.confirmed()

    def _publication_tick(self):
        if datetime.now(timezone.utc) >= instant(self.definition.closes_at):
            return
        if self._owner_publication:
            try:
                self._publication_coordinator.ensure_challenge()
            except (OSError, sqlite3.Error, ValueError, LookupError):
                pass
        if self.witness is None or self._registry_path is None:
            return
        now = time.monotonic()
        from .hierarchy_publication_witness import observation_needed
        command = [sys.executable, "-B", "-m", "voting.hierarchy_publication_witness",
                   "--registry", str(self._registry_path), "--relay", self._relay_endpoint,
                   "--email", self.email, "--private", str(self._private_root),
                   "--datasites", str(self.root), "--election", self.definition.id]

        def run_worker():
            try:
                process = subprocess.Popen(command, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                                           stderr=subprocess.DEVNULL, cwd=Path(__file__).resolve().parent.parent,
                                           start_new_session=True)
                try:
                    process.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(process.pid, signal.SIGKILL)
                    except ProcessLookupError:
                        pass
                    process.wait()
            except OSError:
                pass
            finally:
                _PUBLICATION_WORKERS.release()

        with self._publication_worker_lock:
            if self._publication_worker is not None and self._publication_worker.is_alive():
                return
            if now - self._publication_attempt < 10:
                return
            self._publication_attempt = now
            if not observation_needed(self) or not _PUBLICATION_WORKERS.acquire(blocking=False):
                return
            self._publication_worker = Thread(target=run_worker, daemon=True)
            try:
                self._publication_worker.start()
            except RuntimeError:
                self._publication_worker = None
                _PUBLICATION_WORKERS.release()

    def close(self):
        with self._publication_worker_lock:
            worker = self._publication_worker
        if worker is not None:
            worker.join(timeout=20)

    def _require_voter(self):
        if self.witness is not None:
            raise LabRoleDenied("The laboratory custodian role does not cast ballots.")

    def receipt(self, request_id, *, scope=None):
        if not isinstance(request_id, str) or not re.fullmatch(r"[a-f0-9]{32}", request_id):
            raise ValueError("Invalid reservation identifier")
        # Do not create persistent lock files for unknown or unauthorized IDs.
        _, candidate = self._local_record(request_id)
        self._require_record_scope(candidate, scope)
        with reservation_lock(self.private, request_id):
            return self._receipt_locked(request_id, scope=scope)

    def _receipt_observation(self, request_id, scope, sequence, digest):
        try:
            stored = read_receipt_observation(self.private, request_id)
        except ValueError:
            raise OSError("The private receipt observation could not be read.") from None
        if stored is None:
            return None
        expected = {"schema_version": 1, "network_scope_id": scope, "voter": self.email,
                    "organizer": self.organizer, "election_id": self.definition.id, "revision": self.revision,
                    "context_digest": self.context_digest, "request_id": request_id,
                    "sequence": sequence, "local_envelope_digest": digest}
        if (not isinstance(stored, dict) or set(stored) != {*expected, "receipt"}
                or type(stored.get("schema_version")) is not int or type(stored.get("sequence")) is not int
                or any(stored.get(key) != value for key, value in expected.items())):
            raise OSError("The private receipt observation does not match its local submission.")
        try:
            receipt = LedgerReceipt.model_validate(stored["receipt"])
        except ValidationError:
            raise OSError("The private receipt observation could not be interpreted.") from None
        if (receipt.request_id, receipt.election_id, receipt.revision, receipt.sequence) != (
            request_id, self.definition.id, self.revision, sequence,
        ):
            raise OSError("The private receipt observation does not match its local submission.")
        return receipt

    def _store_receipt_observation(self, request_id, scope, sequence, digest, receipt):
        value = {"schema_version": 1, "network_scope_id": scope, "voter": self.email,
                 "organizer": self.organizer, "election_id": self.definition.id, "revision": self.revision,
                 "context_digest": self.context_digest, "request_id": request_id, "sequence": sequence,
                 "local_envelope_digest": digest, "receipt": receipt.model_dump(mode="json")}
        try:
            write_receipt_observation(self.private, request_id, value)
        except ValueError:
            raise OSError("The private receipt observation could not be written.") from None

    def _receipt_locked(self, request_id, *, scope=None):
        """Read and sync a reservation while its caller holds the request lock."""
        _, record = self._local_record(request_id)
        self._require_record_scope(record, scope)
        if record.get("delivery_state") == "held":
            raise LookupError("The encrypted ballot has not been submitted.")
        envelope = record.get("envelope")
        if envelope is None:
            raise LookupError("The prepared submission has no encrypted ballot yet.")
        try:
            parsed = parse_ballot(json.dumps(envelope, ensure_ascii=True, sort_keys=True).encode("ascii"))
        except (TypeError, ValueError, RecursionError):
            raise ValueError("The private submission envelope is invalid.") from None
        if (parsed.request_id, parsed.election_id, parsed.revision, parsed.context_digest, parsed.sequence) != (
            request_id, self.definition.id, self.revision, self.context_digest, record["sequence"],
        ):
            raise ValueError("The private submission does not match its election and scope.")
        # A previous submit may have written the envelope but failed its sync.
        # A queued receipt is only safe after the file and its directory sync.
        sync_reservation(self.outbound, request_id)
        local_digest = None
        previous = None
        if scope is not None:
            # This digest describes the local durable envelope only. The v1
            # organizer receipt does not attest this digest or prove inclusion.
            local_digest = ballot_digest(parsed)
            previous = self._receipt_observation(request_id, scope, record["sequence"], local_digest)
        current = self.mailbox.receipt(self.organizer, request_id, strict=True)
        if current is not None:
            try:
                receipt = LedgerReceipt.model_validate(current)
            except ValidationError:
                raise OSError("The synchronized receipt could not be interpreted.") from None
            if (receipt.request_id, receipt.election_id, receipt.revision, receipt.sequence) != (
                request_id, self.definition.id, self.revision, record["sequence"],
            ):
                raise OSError("The synchronized receipt does not match its local submission.")
            if previous is not None:
                if (receipt.received_at != previous.received_at
                        or receipt.status not in _RECEIPT_TRANSITIONS[previous.status]
                        or (receipt.status == previous.status and receipt != previous)):
                    raise OSError("The synchronized receipt conflicts with a previous observation.")
            if scope is not None and receipt != previous:
                self._store_receipt_observation(request_id, scope, record["sequence"], local_digest, receipt)
            value = receipt.model_dump()
            return value | {"network_scope_id": scope, "local_envelope_digest": local_digest} if scope is not None else value
        if previous is not None:
            raise OSError("A previously observed receipt is temporarily unavailable.")
        if scope is not None and "delivery_state" not in record:
            # This may be an older submission or a held record whose marker is
            # missing. Without an organizer receipt, queued cannot be claimed.
            raise OSError("The local submission requires explicit recovery.")
        value = {"request_id": request_id, "election_id": self.definition.id, "status": "queued", "sequence": record["sequence"]}
        return value | {"network_scope_id": scope, "local_envelope_digest": local_digest} if scope is not None else value

    def receipt_summary(self, *, include_legacy=True, include_bound=True, expected_scope=None):
        """Return the latest local attempt and the last known accepted or included ballot."""
        if expected_scope is not None and network_scope_id(self._relay_endpoint) != expected_scope:
            return None, None
        latest = current = None
        submissions = sorted(self._local_submissions(include_legacy=include_legacy, include_bound=include_bound),
                             reverse=True)
        seen_sequences = set()
        for sequence, _, _, _ in submissions:
            if sequence in seen_sequences:
                # A sequence is the ordering rule for replacements. Choosing a
                # request by its UUID would present an arbitrary winner when an
                # older, non-serialized writer created conflicting reservations.
                raise OSError("Private reservations have an ambiguous sequence.")
            seen_sequences.add(sequence)
        if include_bound:
            self._check_unmatched_observations({request_id for _, request_id, _, bound in submissions if bound})
        for _, request_id, has_envelope, _ in submissions:
            if not has_envelope:
                continue
            try:
                _, record = self._local_record(request_id)
                scope = record.get("network_scope_id")
                if scope is None and not include_legacy:
                    continue
                if scope is not None and not include_bound:
                    continue
                receipt = self.receipt(request_id, scope=scope)
            except OSError:
                # A busy lock or an unsynchronized private record is not the
                # same as an absent receipt. Let the catalogue report a
                # temporary failure instead of hiding this participation.
                raise
            except LabScopeMismatch:
                # A record that no longer belongs to this scope remains in
                # quarantine. Do not expose it in the current catalogue.
                continue
            except (ValueError, LookupError):
                # This candidate was identified as belonging to the active
                # scope. It changed or could not be interpreted while reading;
                # an empty portfolio would be misleading.
                raise OSError("A private receipt could not be interpreted.") from None
            receipt = {"received_at": None, "reason": None, **receipt}
            if latest is None:
                latest = receipt
            if receipt["status"] in {"accepted", "included"}:
                current = receipt
                break
        return latest, current

    def _check_unmatched_observations(self, matched):
        """Refuse to hide a relevant observation whose reservation is missing.

        The private directory can be shared by different laboratory identities
        and elections. A record demonstrably belonging elsewhere remains in
        quarantine; an unreadable or unclassifiable record cannot establish
        that it is unrelated and must not produce an apparently complete list.
        """
        scope = network_scope_id(self._relay_endpoint)
        if scope is None:
            return  # No bound receipt can be attributed to this origin.
        patterns = {
            "network_scope_id": (r"[a-f0-9]{64}", scope),
            "voter": (LAB_EMAIL, self.email),
            "organizer": (LAB_EMAIL, self.organizer),
            "election_id": (r"[a-f0-9]{32}", self.definition.id),
            "revision": (r"[a-f0-9]{64}", self.revision),
            "context_digest": (r"[a-f0-9]{64}", self.context_digest),
        }

        def belongs_elsewhere(value):
            if not isinstance(value, dict):
                return False
            return any(isinstance(value.get(key), str) and re.fullmatch(pattern, value[key])
                       and value[key] != expected for key, (pattern, expected) in patterns.items())

        def quarantined_reservation(request_id):
            try:
                record = read_reservation(self.outbound, request_id)
            except (OSError, ValueError):
                return False
            return isinstance(record, dict) and "network_scope_id" in record and belongs_elsewhere(record)

        with os.scandir(self.private) as entries:
            for entry in entries:
                match = re.fullmatch(r"\.receipt-observation-([a-f0-9]{32})\.json", entry.name)
                if match is None or match[1] in matched:
                    continue
                request_id = match[1]
                with reservation_lock(self.private, request_id):
                    try:
                        stored = read_receipt_observation(self.private, request_id)
                    except (OSError, ValueError):
                        # An independently readable v2 reservation with a
                        # different binding is already in quarantine; damage
                        # to its observation must not block this identity.
                        if quarantined_reservation(request_id):
                            continue
                        raise OSError("A private receipt observation could not be read.") from None
                    if not isinstance(stored, dict):
                        if quarantined_reservation(request_id):
                            continue
                        raise OSError("A private receipt observation could not be classified.")
                    # A well-formed different binding is sufficient to keep an
                    # unrelated record in quarantine, even if other fields are
                    # damaged. Otherwise each binding must match and be valid.
                    if belongs_elsewhere(stored):
                        continue
                    if any(not isinstance(stored.get(key), str) or not re.fullmatch(pattern, stored[key])
                           or stored[key] != expected for key, (pattern, expected) in patterns.items()):
                        raise OSError("A private receipt observation could not be classified.")
                    raise OSError("A previously observed receipt is missing its private reservation.")

    def _local_submissions(self, *, include_legacy=True, include_bound=True):
        try:
            names = reservation_names(self.outbound)
        except (OSError, ValueError):
            raise OSError("The private reservation directory could not be read.") from None
        for name in names:
            path = self.outbound / name
            try:
                record = read_reservation(self.outbound, path.stem)
            except ValueError:
                # This filename is a private reservation, but without valid
                # JSON its scope cannot be established. Do not claim that the
                # participation list is complete.
                raise OSError("A private receipt could not be interpreted.") from None
            if not isinstance(record, dict):
                raise OSError("A private receipt could not be interpreted.")

            # Identify and skip quarantined records *before* interpreting the
            # envelope. They need not block the current identity and scope.
            bound = "network_scope_id" in record
            if bound:
                if not include_bound:
                    continue
                if (record.get("network_scope_id"), record.get("voter"), record.get("election_id"),
                    record.get("revision"), record.get("context_digest")) != (
                    network_scope_id(self._relay_endpoint), self.email, self.definition.id,
                    self.revision, self.context_digest,
                ):
                    continue
            elif not include_legacy:
                continue

            sequence = record.get("sequence")
            if type(sequence) is not int or not 1 <= sequence <= MAX_SEQUENCE:
                raise OSError("A private receipt could not be interpreted.")
            envelope = record.get("envelope")
            if "delivery_state" in record and (
                not isinstance(record["delivery_state"], str)
                or record["delivery_state"] not in {"held", "send_authorized"}
                or not bound or not isinstance(envelope, dict)
            ):
                raise OSError("A private receipt has an invalid delivery state.")
            if envelope is None or record.get("delivery_state") == "held":
                # A slot can become a submission while this scan is running.
                # Recheck it under its own lock before treating it as empty.
                # The generator releases the lock before yielding any item.
                with reservation_lock(self.private, path.stem):
                    try:
                        locked = read_reservation(self.outbound, path.stem)
                    except ValueError:
                        raise OSError("A private receipt could not be interpreted.") from None
                    if locked != record:
                        raise OSError("A private receipt changed during inspection.")
                    if record.get("delivery_state") == "held":
                        try:
                            held = parse_ballot(json.dumps(envelope, ensure_ascii=True, sort_keys=True).encode("ascii"))
                        except (TypeError, ValueError, RecursionError):
                            raise OSError("A locally held envelope could not be interpreted.") from None
                        if (held.request_id, held.sequence, held.election_id, held.revision, held.context_digest) != (
                            path.stem, sequence, self.definition.id, self.revision, self.context_digest,
                        ):
                            raise OSError("A locally held envelope does not match its reservation.")
                    # If a receipt was previously observed, a missing envelope
                    # is not evidence of a genuinely unused prepared slot.
                    if bound:
                        try:
                            observation = read_receipt_observation(self.private, path.stem)
                        except ValueError:
                            raise OSError("The private receipt observation could not be read.") from None
                        if observation is not None:
                            raise OSError("A private receipt is missing its local envelope.")
                    remote = self.mailbox.receipt(self.organizer, path.stem, strict=True)
                    if remote is not None:
                        try:
                            observed = LedgerReceipt.model_validate(remote)
                        except ValidationError:
                            raise OSError("A private receipt could not be interpreted.") from None
                        if (observed.request_id, observed.election_id, observed.revision) == (
                            path.stem, self.definition.id, self.revision,
                        ):
                            raise OSError("A private receipt is missing its local envelope.")
                        if bound:
                            raise OSError("The synchronized receipt does not match its local submission.")
                # A v2 reservation identifies its election and voter even before
                # the envelope is saved. Include it in duplicate detection, but
                # never present a prepared slot as a participation. A v1 slot
                # lacks that binding and cannot be safely classified here.
                if bound:
                    yield sequence, path.stem, False, bound
                continue
            if not isinstance(envelope, dict):
                raise OSError("A private receipt could not be interpreted.")
            actual = tuple(envelope.get(name) for name in ("election_id", "revision", "context_digest"))
            expected = (self.definition.id, self.revision, self.context_digest)
            if actual != expected:
                if not bound and all(isinstance(value, str) for value in actual):
                    continue  # An identifiable legacy ballot for another election.
                raise OSError("A private receipt could not be interpreted.")
            # Validate every relevant envelope before selecting a latest
            # receipt. Otherwise an accepted newer request could hide a
            # mismatched or malformed older one when summary stops early.
            try:
                parsed = parse_ballot(json.dumps(envelope, ensure_ascii=True, sort_keys=True).encode("ascii"))
            except (TypeError, ValueError, RecursionError):
                raise OSError("A private receipt could not be interpreted.") from None
            if (parsed.request_id, parsed.sequence, parsed.election_id, parsed.revision, parsed.context_digest) != (
                path.stem, sequence, self.definition.id, self.revision, self.context_digest,
            ):
                raise OSError("A private receipt could not be interpreted.")
            if bound:
                # An accepted newer request must not hide a damaged older
                # observation or an older envelope that no longer matches the
                # digest previously observed with it. This checks the local
                # observation only; it does not present it as a fresh receipt.
                with reservation_lock(self.private, path.stem):
                    try:
                        locked = read_reservation(self.outbound, path.stem)
                    except ValueError:
                        raise OSError("A private receipt could not be interpreted.") from None
                    if locked != record:
                        raise OSError("A private receipt changed during inspection.")
                    self._receipt_observation(path.stem, record["network_scope_id"], sequence, ballot_digest(parsed))
                    if "delivery_state" not in record:
                        # An older v2 record may have been queued or held. It
                        # cannot authorize replay or be called queued without
                        # fresh evidence; an existing valid receipt remains
                        # readable for historical compatibility.
                        self._receipt_locked(path.stem, scope=record["network_scope_id"])
            yield sequence, path.stem, True, bound

    def verify(self, context):
        ballot = context.envelope
        proof = {"binding": ballot_binding(ballot, context.authenticated_sender),
                 "ciphertext_b64": ballot.ciphertext_b64, "proof_b64": ballot.proof_b64}
        command = "verify-transport"
        if self.random_custody:
            proof["context"] = json.loads(self.public_context)
            if len(self.definition.options) != 3:
                proof["option_count"] = len(self.definition.options)
            command = "verify-transport-context"
        payload = json.dumps(proof).encode("ascii")
        try:
            result = subprocess.run([self.verifier, command], input=payload, timeout=45,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
        except (OSError, subprocess.TimeoutExpired):
            raise VerificationUnavailable("The native proof verifier is unavailable.") from None
        if result.returncode not in {0, 2}:
            raise VerificationUnavailable("The native proof verifier returned an unexpected status.")
        return result.returncode == 0

    def receive_pending(self):
        if self.scoped:
            self.election()
        else:
            self.require_parent()
        self._publication_tick()
        if self.witness is not None:
            self.observe_pending()
            return
        self._resume_outbox()
        if self.ledger is None:
            return
        complete = True
        for sender, request_id, _ in self.mailbox.requests():
            if not LAB_EMAIL.fullmatch(sender) or sender in self.witnesses:
                continue
            value = self.mailbox.read_request(sender, request_id)
            if value is None or value.get("request_id") != request_id or value.get("election_id") != self.definition.id:
                continue
            try:
                payload = json.dumps(value).encode("utf-8")
                self.ledger.record_arrival(payload, authenticated_sender=sender)
            except (OSError, LedgerBusy):
                # Continue processing other requests, but tell the local
                # monitor that this observed operation did not complete.
                complete = False
                continue
            except (ValueError, LookupError):
                # Malformed, conflicting, and ineligible requests are not
                # evidence of a transient processing failure.
                continue
            try:
                self._publish_receipt(sender, request_id, original_payload=payload)
            except (OSError, ValueError, LookupError, LedgerBusy):
                complete = False
                continue
        # Retry transient failures, but do not let a permanently unavailable
        # verifier for the first two rows starve all later arrivals. Prevent
        # overlapping local pollers from racing the scheduling cursor.
        if not self._verification_lock.acquire(blocking=False):
            return complete
        try:
            through, page = self.ledger.pending_verification_page(
                self.definition.id, authenticated_organizer=self.email, limit=2,
                after=self._verification_cursor, through=self._verification_through,
            )
            self._verification_through = through
            if not page and self._verification_cursor:
                self._verification_cursor = 0
                self._verification_through = None
                through, page = self.ledger.pending_verification_page(
                    self.definition.id, authenticated_organizer=self.email, limit=2,
                )
            if not page:
                # No pending work at the start of a sweep: capture a fresh
                # high-water mark next time rather than freezing an empty one.
                self._verification_through = None
            else:
                self._verification_through = through
            for row_id, sender, request_id in page:
                # Advance even if the verifier is unavailable. The next wrap
                # retries the still-pending row; this is not an acknowledgement.
                self._verification_cursor = row_id
                try:
                    self.ledger.verify_arrival(self.definition.id, request_id, authenticated_sender=sender)
                    self._publish_receipt(sender, request_id)
                except (OSError, ValueError, LookupError, VerificationUnavailable, LedgerBusy):
                    complete = False
                    continue
        finally:
            self._verification_lock.release()
        if self._receipt_outbox_enabled:
            if self._drain_receipt_publications() is False:
                complete = False
        return complete

    def _drain_receipt_publications(self):
        """Retry a bounded sweep of locally unpublished ledger generations."""
        if not self._receipt_publication_schedule_lock.acquire(blocking=False):
            return
        complete = True
        try:
            through, page = self.ledger.pending_publication_page(
                self.definition.id, authenticated_organizer=self.email, limit=2,
                after=self._receipt_publication_cursor, through=self._receipt_publication_through,
            )
            if not page and self._receipt_publication_cursor:
                self._receipt_publication_cursor = 0
                through, page = self.ledger.pending_publication_page(
                    self.definition.id, authenticated_organizer=self.email, limit=2,
                )
            self._receipt_publication_through = through if page else None
            for row_id, sender, request_id in page:
                self._receipt_publication_cursor = row_id
                try:
                    self._publish_receipt(sender, request_id)
                except (OSError, ValueError, LookupError, LedgerBusy):
                    complete = False
                    continue
        finally:
            self._receipt_publication_schedule_lock.release()
        return complete

    def _publish_receipt(self, sender, request_id, *, original_payload=None):
        if not self._receipt_outbox_enabled:
            committed = self.ledger.receipt_commitment(
                self.definition.id, request_id, authenticated_organizer=self.email, sender=sender,
                original_payload=original_payload,
            )
            self._write_receipt_files(sender, request_id, committed)
            return
        # All cooperating processes serialize publication (including direct
        # retries), so an older local snapshot cannot overwrite a newer one.
        lock_dir = self.private / "receipt-publication-lock"
        lock_dir.mkdir(mode=0o700, exist_ok=True)
        with reservation_lock(lock_dir, "0" * 32, timeout=0):
            committed, generation = self.ledger.publication_snapshot(
                self.definition.id, request_id, authenticated_organizer=self.email, sender=sender,
                original_payload=original_payload,
            )
            if self.witnesses and committed.context_digest is None:
                # Some legacy rejected rows lack context and their envelope.
                # Keep work pending; never fabricate witness evidence.
                raise OSError("Receipt publication requires its original context")
            evidence = self._write_receipt_files(sender, request_id, committed)
            self.mailbox.sync_receipt_publication(sender, request_id, evidence=bool(evidence))
            # A newer ledger transition may have committed while files were
            # written. A failed compare-and-set leaves it queued for retry.
            self.ledger.publication_done(self.definition.id, request_id,
                authenticated_organizer=self.email, sender=sender, generation=generation)

    def _write_receipt_files(self, sender, request_id, committed):
        receipt = committed.receipt
        self.election()
        self.mailbox.reply(sender, request_id, receipt.model_dump())
        evidence = self.witnesses and (receipt.revision, committed.context_digest) == (self.revision, self.context_digest)
        if evidence:
            from .hierarchy_checkpoint import ReceiptEvidence

            binding = request_binding(self.context_digest, self.definition.id, self.revision, request_id, sender, receipt.sequence)
            proof = ReceiptEvidence(voter=sender, context_digest=self.context_digest, binding=binding,
                                    envelope_digest=committed.envelope_digest, receipt=receipt)
            self.election()
            self.mailbox.attest(sender, request_id, proof.model_dump())
        return bool(evidence)

    def _publish_checkpoint(self, manifest: CloseManifest):
        self.require_parent()
        path = self._owned_directory(self.checkpoint_parts)
        policy = {"terminal": True, "rules": [{"pattern": LAB_CHECKPOINT_FILE, "access": {"read": list(self.witnesses)}}]}
        if read_synced_object(self.root, self.checkpoint_parts, "syft.pub.yaml") != policy:
            write_json(path / "syft.pub.yaml", policy, private=True)
        record = manifest.model_dump()
        if read_synced_object(self.root, self.checkpoint_parts, LAB_CHECKPOINT_FILE) != record:
            write_json(path / LAB_CHECKPOINT_FILE, record, private=True)

    def observe_pending(self):
        from .hierarchy_checkpoint import ReceiptEvidence

        for voter, request_id, record in self.mailbox.witnessed_requests(self.organizer):
            if (LAB_EMAIL.fullmatch(voter) and voter not in self.witnesses and record.get("request_id") == request_id
                    and record.get("election_id") == self.definition.id):
                try:
                    payload = json.dumps(record).encode("utf-8")
                    envelope = parse_ballot(payload)
                except ValueError:
                    continue
                if (envelope.revision, envelope.context_digest) != (self.revision, self.context_digest):
                    continue
                self.witness.observe_ballot(payload, authenticated_sender=voter)
        for voter, request_id, record in self.mailbox.witnessed_evidence(self.organizer):
            try:
                evidence = ReceiptEvidence.model_validate(record)
            except ValidationError:
                continue
            if evidence.voter == voter and evidence.receipt.request_id == request_id:
                self.witness.observe_receipt(evidence, authenticated_organizer=self.organizer)
        if record := read_synced_object(self.root, self.checkpoint_parts, LAB_CHECKPOINT_FILE):
            self.witness.pin_manifest(CloseManifest.model_validate(record), authenticated_organizer=self.organizer)

    def _observed_closing_requests(self):
        # Inspect every locally observed request rather than relying on the
        # normal mailbox iterator, which deliberately tolerates read errors.
        # This inventory is not a snapshot of the SyftBox synchronizer or a
        # trustworthy arrival time.
        owners = lambda owner: LAB_EMAIL.fullmatch(owner) is not None and owner not in self.witnesses
        for sender, request_id, record in self.mailbox.closing_requests(include_owner=owners):
            try:
                payload = json.dumps(record, ensure_ascii=True, allow_nan=False).encode("ascii")
                envelope = parse_ballot(payload)
            except (ValueError, TypeError, RecursionError):
                raise LedgerConflict("A locally observed ballot request cannot be reconciled") from None
            if envelope.request_id != request_id:
                raise LedgerConflict("A locally observed ballot request cannot be reconciled")
            yield sender, request_id, envelope.election_id, ballot_digest(envelope)

    def freeze(self):
        self.require_parent()
        if self.ledger is None:
            raise LabRoleDenied("Only the synthetic organizer can freeze the lab election.")
        manifest = self.ledger.close(self.definition.id, authenticated_organizer=self.email,
                                     local_requests=self._observed_closing_requests)
        self._publish_closure(manifest)
        return {"manifest": manifest.model_dump(), "status": "frozen" if manifest.quorum_met else "withheld"}

    def _publish_closure(self, manifest: CloseManifest):
        if self.witnesses:
            self._publish_checkpoint(manifest)
        if self.scoped and not manifest.quorum_met:
            notice = LabWithheldClosure(schema_version=1, election_id=self.definition.id, state="withheld").model_dump()
            path = self._owned_directory(self.public_parts) / LAB_WITHHELD_FILE
            self.election()
            if not publish_json_once(path, notice) and read_synced_object(self.root, self.public_parts, LAB_WITHHELD_FILE) != notice:
                raise LedgerConflict("A different withheld closure notice already exists.")

    def withheld_closure(self, now: datetime) -> bool:
        """Read the organizer's authenticated lab notice after the enrolled cutoff."""
        if not self.scoped or now < instant(self.definition.closes_at):
            return False
        self.election()
        record = read_synced_object(self.root, self.public_parts, LAB_WITHHELD_FILE)
        if record is None:
            return False
        try:
            notice = LabWithheldClosure.model_validate(record)
        except ValidationError:
            return False
        if notice.election_id != self.definition.id:
            return False
        if self.ledger is not None:
            manifest = self.ledger.read_manifest(self.definition.id, authenticated_organizer=self.email)
            return manifest is not None and not manifest.quorum_met
        return True

    def _verify_result(self, artifact):
        if self.custodian_policy is None:
            raise LookupError("This election has no enrolled public verification policy.")
        return verify_public_result(artifact, self.definition, self.custodian_policy, self.public_context, self.verifier)

    def result_artifact(self):
        self.election()
        record = read_synced_object(self.root, self.public_parts, LAB_RESULT_FILE)
        if record is None:
            raise LookupError("A certified result is not available in this replica.")
        artifact = CertifiedBudgetResult.model_validate(record)
        digest = sha256(json.dumps(record, sort_keys=True, separators=(",", ":"), allow_nan=False).encode("utf-8")).digest()
        with self.result_lock:
            if digest != self._verified_result:
                self._verify_result(artifact)
                self._verified_result = digest
        return artifact

    def publish_result(self, artifact):
        if self.ledger is None:
            raise LabRoleDenied("Only the synthetic organizer can publish the lab result.")
        if self.custodian_policy is None:
            raise LedgerConflict("An enrolled custody policy is required before voting begins.")
        self.election()
        frozen = self.ledger.read_manifest(self.definition.id, authenticated_organizer=self.email)
        if frozen is None or frozen != artifact.certificate.authorization.manifest:
            raise LedgerConflict("The certificate does not match the organizer's frozen election.")
        if not frozen.quorum_met:
            raise LedgerConflict("The closed election did not reach its publication quorum.")
        self._verify_result(artifact)
        self.require_parent()
        path = self._owned_directory(self.public_parts) / LAB_RESULT_FILE
        record = artifact.model_dump(mode="json")
        if not publish_json_once(path, record) and read_synced_object(self.root, self.public_parts, LAB_RESULT_FILE) != record:
            raise LedgerConflict("A different certified result already exists.")
        return artifact


def hierarchy_lab_routes(lab, local_mutation):
    def private_response(response: Response):
        response.headers["Cache-Control"] = "no-store"

    router = APIRouter(prefix="/api/hierarchy/lab", dependencies=[Depends(local_mutation), Depends(private_response)])
    if isinstance(lab, HierarchyNetworkLab):
        router.include_router(_election_routes(lambda: lab))
    else:
        def default():
            return lab.select(lab.default_election_id)

        def selected(election_id: Identifier):
            return lab.select(election_id)

        router.include_router(_election_routes(default))
        router.include_router(_election_routes(selected), prefix="/elections/{election_id}")
    return router


def _election_routes(select):
    router = APIRouter()

    @router.get("/election")
    def election(lab=Depends(select)):
        return lab.election()

    @router.post("/prepare", status_code=201)
    def prepare(lab=Depends(select)):
        try:
            return lab.prepare()
        except LabPublicationPending as error:
            raise HTTPException(503, str(error)) from None
        except LabRoleDenied as error:
            raise HTTPException(403, str(error)) from None
        except SequenceBusy:
            raise HTTPException(503, "The local reservation is busy. Retry shortly.", headers={"Retry-After": "1"}) from None
        except OSError:
            raise HTTPException(503, "The local encrypted submission slot could not be saved.") from None

    @router.post("/v2/prepare", status_code=201)
    def prepare_v2(lab=Depends(select), x_voting_network_scope: str | None = Header(default=None)):
        try:
            lab._require_scope(x_voting_network_scope)
            return lab.prepare(scope=x_voting_network_scope)
        except LabScopeMismatch as error:
            raise HTTPException(409, str(error)) from None
        except LabPublicationPending as error:
            raise HTTPException(503, str(error)) from None
        except LabRoleDenied as error:
            raise HTTPException(403, str(error)) from None
        except SequenceBusy:
            raise HTTPException(503, "The local reservation is busy. Retry shortly.", headers={"Retry-After": "1"}) from None
        except OSError:
            raise HTTPException(503, "The local encrypted submission slot could not be saved.") from None

    @router.post("/ballots", status_code=202)
    def submit(ballot: EncryptedSubmission, lab=Depends(select)):
        try:
            return lab.submit(ballot)
        except LabPublicationPending as error:
            raise HTTPException(503, str(error)) from None
        except LedgerConflict as error:
            raise HTTPException(409, str(error)) from None
        except LabScopeMismatch as error:
            raise HTTPException(409, str(error)) from None
        except LabRoleDenied as error:
            raise HTTPException(403, str(error)) from None
        except SequenceBusy:
            raise HTTPException(503, "The local reservation is busy. Retry shortly.", headers={"Retry-After": "1"}) from None
        except OSError:
            raise HTTPException(503, "The encrypted request could not be written to the local mailbox. Retry it unchanged.") from None

    @router.post("/v2/ballots", status_code=202)
    def submit_v2(ballot: EncryptedSubmission, lab=Depends(select),
                  x_voting_network_scope: str | None = Header(default=None)):
        try:
            lab._require_scope(x_voting_network_scope)
            return lab.submit(ballot, scope=x_voting_network_scope)
        except (LabScopeMismatch, LedgerConflict) as error:
            raise HTTPException(409, str(error)) from None
        except LabPublicationPending as error:
            raise HTTPException(503, str(error)) from None
        except LabRoleDenied as error:
            raise HTTPException(403, str(error)) from None
        except SequenceBusy:
            raise HTTPException(503, "The local reservation is busy. Retry shortly.", headers={"Retry-After": "1"}) from None
        except OSError:
            raise HTTPException(503, "The encrypted request could not be written to the local mailbox. Retry it unchanged.") from None

    @router.post("/v2/hold")
    def hold_v2(ballot: EncryptedSubmission, lab=Depends(select),
                x_voting_network_scope: str | None = Header(default=None)):
        """Persist an encrypted synthetic ballot without authorizing delivery."""
        no_store = {"Cache-Control": "no-store"}
        try:
            lab._require_scope(x_voting_network_scope)
            return lab.hold_locally(ballot, scope=x_voting_network_scope)
        except (LabScopeMismatch, LedgerConflict):
            raise HTTPException(409, "The local encrypted ballot conflicts with its reservation.", headers=no_store) from None
        except LabPublicationPending:
            raise HTTPException(503, "The local publication is not ready. Retry shortly.", headers=no_store) from None
        except LookupError:
            raise HTTPException(404, "The local submission is unavailable.", headers=no_store) from None
        except LabRoleDenied:
            raise HTTPException(403, "This laboratory role cannot hold a ballot.", headers=no_store) from None
        except SequenceBusy:
            raise HTTPException(503, "The local reservation is busy. Retry shortly.",
                                headers=no_store | {"Retry-After": "1"}) from None
        except OSError:
            raise HTTPException(503, "The encrypted ballot could not be saved locally. Retry it unchanged.",
                                headers=no_store) from None

    @router.get("/ballots/{request_id}")
    def receipt(request_id: Identifier, lab=Depends(select)):
        try:
            return lab.receipt(request_id)
        except LabScopeMismatch as error:
            raise HTTPException(409, str(error)) from None
        except SequenceBusy:
            raise HTTPException(503, "The local reservation is busy. Retry shortly.", headers={"Retry-After": "1"}) from None
        except OSError:
            raise HTTPException(503, "The private ballot could not be synchronized. Retry shortly.") from None

    @router.get("/v2/ballots/{request_id}")
    def receipt_v2(request_id: Identifier, lab=Depends(select),
                   x_voting_network_scope: str | None = Header(default=None)):
        try:
            lab._require_scope(x_voting_network_scope)
            return lab.receipt(request_id, scope=x_voting_network_scope)
        except LabScopeMismatch as error:
            raise HTTPException(409, str(error)) from None
        except SequenceBusy:
            raise HTTPException(503, "The local reservation is busy. Retry shortly.", headers={"Retry-After": "1"}) from None
        except OSError:
            raise HTTPException(503, "The private ballot could not be synchronized. Retry shortly.") from None

    @router.post("/freeze")
    def freeze(lab=Depends(select)):
        try:
            return lab.freeze()
        except LedgerConflict as error:
            raise HTTPException(409, str(error)) from None
        except LedgerBusy:
            raise HTTPException(503, "The private receipt register is busy.") from None
        except LabRoleDenied as error:
            raise HTTPException(403, str(error)) from None
        except OSError:
            raise HTTPException(503, "The local request scan or checkpoint is unavailable. Retry the same close.") from None

    @router.get("/result")
    def result(lab=Depends(select)):
        try:
            return lab.result_artifact()
        except ValueError:
            raise HTTPException(422, "The replicated tally proof did not verify.") from None

    @router.post("/result", status_code=201)
    def publish_result(artifact: CertifiedBudgetResult, lab=Depends(select)):
        try:
            return lab.publish_result(artifact)
        except LabRoleDenied as error:
            raise HTTPException(403, str(error)) from None
        except LedgerConflict as error:
            raise HTTPException(409, str(error)) from None
        except ValueError:
            raise HTTPException(422, "The certificate or tally proof was refused.") from None
        except OSError:
            raise HTTPException(503, "The immutable result could not be stored.") from None

    return router
