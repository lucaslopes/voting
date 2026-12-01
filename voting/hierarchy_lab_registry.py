"""Route explicitly configured synthetic elections within one installed app."""

import json
import logging
import os
import sqlite3
import stat
from contextlib import closing
from datetime import datetime, timezone
from hashlib import sha256
from pathlib import Path
from threading import RLock
from typing import Annotated

from pydantic import Field, StringConstraints

from .hierarchy import (
    BudgetDefinition, BudgetDescriptor, BudgetLimits, HierarchyContract, SchemaVersion, definition_revision, instant, validate_child,
)
from .hierarchy_network import HierarchyNetworkLab, LabConfiguration, _read_config, read_lab_file
from .hierarchy_ledger import LedgerBusy
from .models import Identifier
from .sqlite_retry import normalize_sqlite_contention
from .storage import Store, unique_json_fields


ConfigPath = Annotated[str, StringConstraints(min_length=1, max_length=4096)]
LOG = logging.getLogger(__name__)


class LabRegistryManifest(HierarchyContract):
    schema_version: SchemaVersion = 1
    default_election_id: Identifier
    config_paths: tuple[ConfigPath, ...] = Field(strict=False, min_length=1, max_length=512)


class HierarchyLabRegistry:
    """Append-only allowlist. A child stays hidden until its parent result verifies."""

    def __init__(self, store: Store, manifest_path: Path, relay_endpoint: str, *, limits=None, approvals=None):
        self.store = store
        self.manifest_path = self._local_path(manifest_path)
        self.relay_endpoint = relay_endpoint
        self.limits = limits or BudgetLimits()
        self._labs = {}
        self._configured_paths = {}
        self._marker = None
        self._started = set()
        self._activated = set()
        self._lock = RLock()
        self.default_election_id = None
        self._enrollment_path = store.private / "hierarchy-lab-registry.sqlite3"
        self.approvals = self._approval_directory(approvals) if approvals is not None else None
        info = store.private.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Hierarchy registry enrollment must be kept in an owner-only directory.")
        with os.fdopen(os.open(self._enrollment_path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600), "rb") as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077 or info.st_nlink != 1):
                raise ValueError("Hierarchy registry enrollment must use a private regular file.")
        self.refresh()

    def _approval_directory(self, directory):
        path = self._local_path(directory)
        info = path.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise ValueError("Publication approvals require an owner-only directory.")
        return path.resolve()

    def _local_path(self, relative):
        path = Path(relative)
        try:
            valid = path.is_absolute() and not path.resolve().is_relative_to(self.store.datasites.resolve())
        except RuntimeError:
            valid = False
        if not valid:
            raise ValueError("Hierarchy lab configuration must use absolute private paths outside synchronized data.")
        return path

    def refresh(self):
        """Load new pinned fixtures without changing already registered elections."""
        with self._lock:
            content = read_lab_file(self.manifest_path)
            marker = sha256(content).digest()
            if marker == self._marker:
                with closing(sqlite3.connect(self._enrollment_path, timeout=15)) as db:
                    if db.execute("SELECT count(*) FROM activations").fetchone()[0] == len(self._activated):
                        return False
            self._apply(content, marker)
            return True

    def _apply(self, content, marker, *, approval=None):
        """Apply a private manifest and any durable owner activation together."""
        try:
            record = json.loads(content, object_pairs_hook=unique_json_fields)
        except RecursionError:
            raise ValueError("The hierarchy lab manifest is nested too deeply.") from None
        manifest = LabRegistryManifest.model_validate(record)
        paths = [self._local_path(path) for path in manifest.config_paths]
        if self.approvals is not None and any(path.resolve().is_relative_to(self.approvals) for path in paths):
            raise ValueError("The registry manifest cannot start fixtures staged for owner approval.")
        if self.default_election_id not in {None, manifest.default_election_id}:
            raise ValueError("The hierarchy lab manifest cannot replace the default election.")

        with closing(sqlite3.connect(self._enrollment_path, timeout=15)) as db, db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")
            db.execute("CREATE TABLE IF NOT EXISTS activations(election_id TEXT PRIMARY KEY, configuration TEXT NOT NULL)")
            if approval is not None:
                db.execute("INSERT INTO activations VALUES (?,?) ON CONFLICT(election_id) DO NOTHING",
                           (approval.definition.id, approval.model_dump_json()))
            approved = {}
            activated = set()
            for election_id, payload in db.execute("SELECT election_id, configuration FROM activations"):
                config = LabConfiguration.model_validate_json(payload)
                if config.definition.id != election_id or config.definition.organizer != self.store.email:
                    raise ValueError("A stored publication approval does not match this identity.")
                # A synthetic private path gives activations a stable registry key.
                # The exact approved fixture bytes live in this transaction.
                key = self.store.private.absolute() / "hierarchy-lab-activations" / f"{election_id}.json"
                approved[key] = config
                activated.add(election_id)
            if approval is not None and approval not in approved.values():
                raise ValueError("A different fixture for this draft is already activated.")
            paths.extend(approved)
            if len(paths) > 512 or len(set(paths)) != len(paths) or not self._configured_paths.keys() <= set(paths):
                raise ValueError("The hierarchy lab manifest must add each fixture path once and respect its size limit.")
            if approval is not None and approval.definition.parent is not None:
                self._require_parent(approval.definition)
            additions, new = self._enroll(db, manifest.default_election_id, paths, approved=approved)
        self._labs.update(additions)
        self._configured_paths.update({path: config.definition.id for path, config in new.items()})
        self._activated = activated
        self.default_election_id = manifest.default_election_id
        self._marker = marker

    def activate_draft(self, definition: BudgetDefinition) -> None:
        """Authorize a matching fixture checked before making it visible."""
        if self.approvals is None:
            raise LookupError("Laboratory draft publication is unavailable.")
        if definition.organizer != self.store.email:
            raise PermissionError("Only the owner can publish this synthetic draft.")
        with self._lock:
            self.refresh()
            if definition.id in self._activated:
                if self._labs[definition.id].definition != definition:
                    raise ValueError("The activated draft has a different definition.")
                return
            if not datetime.now(timezone.utc) < instant(definition.closes_at):
                raise ValueError("The synthetic draft has already reached its submission deadline.")
            try:
                directory = self._approval_directory(self.approvals)
                approved = _read_config(directory / f"{definition.id}.json")
            except (ValueError, OSError):
                raise LookupError("A private publication approval for this draft is unavailable.") from None
            if approved.definition != definition:
                raise ValueError("The approved fixture must match the exact draft definition.")
            if approved.verifier != self._labs[self.default_election_id].verifier:
                raise ValueError("The approved fixture must use the enrolled laboratory verifier.")
            if definition.parent is not None:
                self._require_parent(definition)
            content = read_lab_file(self.manifest_path)
            self._apply(content, sha256(content).digest(), approval=approved)

    def owner_activated(self, election_id: str) -> bool:
        with self._lock:
            # The catalogue holds its write transaction when checking before an
            # edit. Read the committed activation journal rather than this
            # process's cached registry so another app instance cannot publish
            # a draft while this one continues to allow edits to it.
            with closing(sqlite3.connect(self._enrollment_path, timeout=15)) as db:
                return db.execute("SELECT 1 FROM activations WHERE election_id=?", (election_id,)).fetchone() is not None

    def publish_activated(self, election_id: str) -> None:
        with self._lock:
            if election_id not in self._activated:
                raise LookupError("The synthetic draft has no owner activation.")
            lab = self._labs[election_id]
            lab.start()
            self._started.add(election_id)
            lab.election()

    def _enroll(self, db, default_election_id, paths, *, approved):
        db.execute("CREATE TABLE IF NOT EXISTS identity(viewer TEXT, relay TEXT, default_election_id TEXT)")
        db.execute("CREATE TABLE IF NOT EXISTS pins(path TEXT PRIMARY KEY, election_id TEXT UNIQUE, digest TEXT)")
        identity = self.store.email, self.relay_endpoint.rstrip("/"), default_election_id
        records = db.execute("SELECT viewer, relay, default_election_id FROM identity").fetchall()
        if not records:
            db.execute("INSERT INTO identity VALUES (?,?,?)", identity)
        elif records != [identity]:
            raise ValueError("The hierarchy registry belongs to a different identity, relay or default election.")
        pins = {Path(path): (election_id, digest) for path, election_id, digest in db.execute("SELECT path,election_id,digest FROM pins")}
        if not pins.keys() <= set(paths):
            raise ValueError("The hierarchy registry cannot remove a previously pinned fixture.")

        definitions = {election_id: lab.definition for election_id, lab in self._labs.items()}
        contexts = {lab.context_digest for lab in self._labs.values()}
        new = {}
        for path in paths:
            if path in self._configured_paths:
                continue
            config = approved[path] if path in approved else _read_config(path)
            definition = config.definition
            payload = json.dumps(config.model_dump(mode="json"), sort_keys=True, separators=(",", ":"), ensure_ascii=False)
            digest = sha256(payload.encode("utf-8")).hexdigest()
            if path in pins and pins[path] != (definition.id, digest):
                raise ValueError("The hierarchy registry cannot replace a previously pinned fixture.")
            context_digest = sha256(config.public_context.encode("utf-8")).hexdigest()
            if definition.id in definitions or context_digest in contexts:
                raise ValueError("Each registered election requires its own ID and cryptographic context.")
            contexts.add(context_digest)
            definitions[definition.id] = definition
            new[path] = config
            if path not in pins:
                db.execute("INSERT INTO pins VALUES (?,?,?)", (str(path), definition.id, digest))
        _validate_tree(definitions, default_election_id, self.limits)
        additions = {config.definition.id: HierarchyNetworkLab(self.store, path, self.relay_endpoint, scoped=True,
                     require_parent=self._require_parent, checked_config=config,
                     owner_publication_pending=path in approved, registry_path=self.manifest_path)
                     for path, config in new.items()}
        return additions, new

    def _require_parent(self, child):
        reference = child.parent
        # Registered lab entries are append-only and never replaced. Looking up
        # an existing parent needs no registry lock, including while a separate
        # publication transaction holds the SQLite writer slot.
        parent = self._labs.get(reference.election_id)
        if parent is None:
            raise LookupError("The parent budget is not available in this replica.")
        try:
            artifact = parent.result_artifact()
            descriptor = BudgetDescriptor(definition=parent.definition, revision=parent.revision,
                                          state="published", closed_at=artifact.result.closed_at, result=artifact.result)
            validate_child(descriptor, child)
        except (LookupError, OSError, ValueError):
            raise LookupError("The child budget needs a matching certified parent allocation.") from None

    def select(self, election_id):
        with self._lock:
            lab = self._labs.get(election_id)
        if lab is None:
            raise LookupError("The hierarchy laboratory election is unavailable.")
        lab.election()
        return lab

    def visible_labs(self):
        """Return only replicas with the matching owner descriptor and certified lineage."""
        with self._lock:
            ids = tuple(self._labs)
        visible = []
        for election_id in ids:
            try:
                visible.append(self.select(election_id))
            except LookupError:
                continue
        return tuple(visible)

    def start(self):
        self._run_ready(receive=False)

    def receive_pending(self):
        complete = True
        try:
            self.refresh()
        except (OSError, ValueError):
            # Keep the previously pinned registry if an atomic operator update
            # supplies malformed data. Explicit refresh reports the error.
            complete = False
        return self._run_ready(receive=True) and complete

    def close(self):
        with self._lock:
            labs = tuple(self._labs.values())
        for lab in labs:
            lab.close()

    def _run_ready(self, *, receive):
        with self._lock:
            labs = tuple(self._labs.values())
        complete = True
        for lab in labs:
            try:
                with normalize_sqlite_contention():
                    lab.require_parent()
                    with self._lock:
                        self._start(lab)
                    if receive:
                        # Labs report observed item-level failures without
                        # interrupting other elections in this scan.
                        if lab.receive_pending() is False:
                            complete = False
            except LookupError:
                continue
            except LedgerBusy:
                if not receive:
                    raise
                complete = False
                LOG.warning("A scoped hierarchy election scan can be retried.")
            except (OSError, ValueError):
                if not receive:
                    raise
                complete = False
                LOG.warning("A scoped hierarchy election scan could not finish.")
        return complete

    def _start(self, lab):
        if lab.definition.id not in self._started:
            lab.start()
            self._started.add(lab.definition.id)


def _validate_tree(definitions, default_id, limits):
    if default_id not in definitions or definitions[default_id].parent is not None:
        raise ValueError("The default hierarchy laboratory election must be a registered root.")
    child_slots = set()
    by_root = {}
    for definition in definitions.values():
        if len(definition.options) > limits.max_options:
            raise ValueError("An election exceeds the configured option limit.")
        parent = definition.parent
        if parent is not None:
            slot = parent.election_id, parent.option_id
            previous = definitions.get(parent.election_id)
            if slot in child_slots or previous is None:
                raise ValueError("Every child needs its own registered parent allocation.")
            child_slots.add(slot)
            if (parent.revision != definition_revision(previous)
                    or previous.organizer != definition.organizer or previous.currency != definition.currency
                    or previous.eligibility != definition.eligibility or definition.quorum < previous.quorum
                    or not any(option.id == parent.option_id and option.kind == "subbudget" for option in previous.options)):
                raise ValueError("A child must reference a parent option and inherit its rules.")

        seen = set()
        current = definition
        while current.parent is not None:
            if current.id in seen or len(seen) + 1 >= limits.max_depth:
                raise ValueError("The hierarchy registry exceeded its depth limit or contains a cycle.")
            seen.add(current.id)
            current = definitions.get(current.parent.election_id)
            if current is None:
                raise ValueError("The hierarchy registry contains an unknown ancestor.")
        by_root.setdefault(current.id, []).append(definition)
    for tree in by_root.values():
        options = [option.id for item in tree for option in item.options]
        if len(options) + 1 > limits.max_nodes:
            raise ValueError("A budget tree exceeds the configured node limit.")
        if len(set(options)) != len(options) or set(options) & {item.id for item in tree}:
            raise ValueError("Budget option and election IDs must be unique within a tree.")
