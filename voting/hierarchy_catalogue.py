"""Local catalogue and organizer drafts for the multinível protocol."""

import hashlib
import ipaddress
import json
import os
import re
import sqlite3
import stat
from contextlib import contextmanager
from datetime import datetime, timezone
from heapq import merge
from itertools import islice
from pathlib import Path
from threading import Lock
from typing import Annotated, Literal
from urllib.parse import urlsplit
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, ValidationError, model_validator

from .hierarchy import (
    BudgetDefinition,
    BudgetDescriptor,
    BudgetLimits,
    ParentAllocation,
    allocate_minor_units,
    definition_revision,
    instant,
    result_digest,
    validate_child,
)
from .hierarchy_currencies import CURRENCY_MINOR_DIGITS
from .mailbox import valid_email


Id = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{32}$")]
OptionKind = Literal["final", "subbudget"]
Scope = Literal["all", "discover", "open", "mine", "drafts"]
Visibility = Literal["public", "invite"]
Deadline = Literal["", "week", "month"]

_DRAFT_CREATION_TABLE = """CREATE TABLE draft_creation_attempts_v1 (
            owner TEXT NOT NULL, scope TEXT NOT NULL, attempt TEXT NOT NULL,
            state TEXT NOT NULL CHECK(state IN ('committed','cancelled')),
            payload_digest TEXT, draft_id TEXT,
            PRIMARY KEY(owner,scope,attempt),
            CHECK((state='committed' AND payload_digest IS NOT NULL AND draft_id IS NOT NULL)
               OR (state='cancelled' AND payload_digest IS NULL AND draft_id IS NULL))
        )"""


def network_scope_id(endpoint: str, *, demo: bool = False) -> str | None:
    """Identify an unambiguous HTTP(S) relay origin without exposing its URL.

    A digest does not conceal a guessable hostname. Credentials, URL paths,
    queries, fragments, non-ASCII hosts and other ambiguous forms have no
    scope; callers must not infer a replacement from the display label.
    """
    if (type(endpoint) is not str or type(demo) is not bool or not 0 < len(endpoint) <= 2048
            or any(not 33 <= ord(character) <= 126 for character in endpoint)
            or "?" in endpoint or "#" in endpoint):
        return None
    try:
        parsed = urlsplit(endpoint)
        if (parsed.scheme not in {"http", "https"} or not parsed.netloc or "@" in parsed.netloc
                or parsed.username is not None or parsed.password is not None
                or parsed.path not in {"", "/"} or not parsed.hostname
                or parsed.netloc.endswith(":") or "%" in parsed.hostname):
            return None
        host = parsed.hostname
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            # A failed numeric IP parse must not become an ambiguous DNS name.
            if all(character in "0123456789." for character in host):
                return None
            # A trailing DNS root marker can change resolver search behavior;
            # do not silently equate it with a relative hostname.
            if host.endswith("."):
                return None
            labels = host.split(".")
            if (len(host) > 253 or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", label)
                                       for label in labels)):
                return None
        else:
            host = f"[{address.compressed}]" if address.version == 6 else address.compressed
        port = parsed.port if parsed.port is not None else (443 if parsed.scheme == "https" else 80)
        if not 1 <= port <= 65535:
            return None
    except ValueError:
        return None
    authority = f"{parsed.scheme}://{host}:{port}"
    environment = "demo" if demo else "live"
    return hashlib.sha256(f"syftbox-voting:network-scope:v1\n{environment}\n{authority}".encode("ascii")).hexdigest()


class DraftOption(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)

    id: Id | None = None
    label: str = Field(min_length=1, max_length=200)
    description: str = Field(default="", max_length=3000)
    kind: OptionKind = "final"


class HierarchyDraft(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, str_strip_whitespace=True)

    title: str = Field(min_length=1, max_length=200)
    context: str = Field(default="", max_length=12000)
    topic: str = Field(default="", max_length=100)
    region: str = Field(default="", max_length=120)
    locale: str = Field(default="pt-BR", max_length=35)
    currency: str | None = Field(default=None, pattern=r"^[A-Z]{3}$")
    amount_minor: str | None = Field(default=None, pattern=r"^[1-9][0-9]{0,15}$")
    opens_at: str = Field(max_length=35)
    closes_at: str = Field(max_length=35)
    minimum_voters: int | None = Field(default=None, ge=3)
    visibility: Visibility | None = None
    eligibility_description: str = Field(default="", max_length=1000)
    invitees: list[str] = Field(default_factory=list, max_length=10_000)
    options: list[DraftOption] = Field(min_length=2, max_length=10_000)
    parent_id: Id | None = None
    parent_option_id: Id | None = None

    @model_validator(mode="after")
    def validate_parent_fields(self):
        if (self.parent_id is None) != (self.parent_option_id is None):
            raise ValueError("Choose an election and an option for the subbudget.")
        if self.parent_id is None and (self.amount_minor is None or self.currency is None):
            raise ValueError("Enter the amount and currency for the root budget.")
        if self.invitees and (self.parent_id is not None or self.visibility != "invite"):
            raise ValueError("Only an invite-only root budget can set an invitation list.")
        if any(not valid_email(email) for email in self.invitees) or len(self.invitees) != len(set(self.invitees)):
            raise ValueError("Invitees must be distinct canonical SyftBox identities.")
        return self


class DraftConflict(ValueError):
    pass


class HierarchyCatalogue:
    """Project local drafts and the authenticated replica into the installed app."""

    def __init__(self, private: Path, email: str, network: str, *, demo: bool = False, limits: BudgetLimits | None = None,
                 lab=None, lab_registry=None, lab_assets_available=False, federation=None, network_scope: str | None = None,
                 allow_legacy_receipts: bool = False):
        if not valid_email(email):
            raise ValueError("Invalid SyftBox identity for the budget catalogue.")
        self.path = private / ("hierarchy-demo-catalogue.sqlite3" if demo else "hierarchy-catalogue.sqlite3")
        self.email = email
        self.network = network
        if network_scope is not None and (type(network_scope) is not str or not re.fullmatch(r"[0-9a-f]{64}", network_scope)):
            raise ValueError("Invalid network scope identifier.")
        if type(allow_legacy_receipts) is not bool:
            raise ValueError("Invalid legacy receipt compatibility setting.")
        self.network_scope = network_scope
        self.allow_legacy_receipts = allow_legacy_receipts
        self.demo = demo
        self.limits = limits or BudgetLimits()
        self.lab = lab
        self.lab_registry = lab_registry
        self.lab_assets_available = lab_assets_available
        self.federation = federation
        if federation is not None and (demo or federation.viewer != email):
            raise ValueError("Federated catalogue belongs to a different local identity or environment.")
        self._lab_lock = Lock()
        self._last_lab_observation = None
        descriptor = os.open(self.path, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        try:
            metadata = os.fstat(descriptor)
            if not stat.S_ISREG(metadata.st_mode) or metadata.st_nlink != 1 or metadata.st_uid != os.getuid():
                raise ValueError("Invalid private budget catalogue file.")
            os.fchmod(descriptor, 0o600)
        finally:
            os.close(descriptor)
        with self.connect() as db:
            db.executescript("""
                BEGIN IMMEDIATE;
                CREATE TABLE IF NOT EXISTS elections (
                    id TEXT PRIMARY KEY, organizer TEXT NOT NULL, state TEXT NOT NULL,
                    parent_id TEXT, parent_option_id TEXT, depth INTEGER NOT NULL, option_count INTEGER NOT NULL,
                    locale TEXT NOT NULL, region TEXT NOT NULL, topic TEXT NOT NULL, closes_at TEXT NOT NULL,
                    search TEXT NOT NULL, source TEXT NOT NULL, descriptor TEXT NOT NULL,
                    UNIQUE(parent_id, parent_option_id)
                );
                CREATE INDEX IF NOT EXISTS hierarchy_status ON elections(state, id);
                CREATE INDEX IF NOT EXISTS hierarchy_owner ON elections(organizer, state, id);
                CREATE INDEX IF NOT EXISTS hierarchy_parent ON elections(parent_id, parent_option_id);
                CREATE INDEX IF NOT EXISTS hierarchy_source_owner ON elections(source, organizer, id);
                CREATE TABLE IF NOT EXISTS draft_invitees (
                    election_id TEXT NOT NULL REFERENCES elections(id) ON DELETE CASCADE,
                    email TEXT NOT NULL,
                    PRIMARY KEY (election_id, email)
                );
                CREATE VIRTUAL TABLE IF NOT EXISTS election_search USING fts5(
                    search, content='elections', tokenize='unicode61 remove_diacritics 2', prefix='2 3'
                );
                CREATE TRIGGER IF NOT EXISTS hierarchy_search_insert AFTER INSERT ON elections BEGIN
                    INSERT INTO election_search(rowid, search) VALUES(new.rowid, new.search);
                END;
                CREATE TRIGGER IF NOT EXISTS hierarchy_search_delete AFTER DELETE ON elections BEGIN
                    INSERT INTO election_search(election_search, rowid, search) VALUES('delete', old.rowid, old.search);
                END;
                CREATE TRIGGER IF NOT EXISTS hierarchy_search_update AFTER UPDATE OF search ON elections BEGIN
                    INSERT INTO election_search(election_search, rowid, search) VALUES('delete', old.rowid, old.search);
                    INSERT INTO election_search(rowid, search) VALUES(new.rowid, new.search);
                END;
            """)
            if db.execute("PRAGMA user_version").fetchone()[0] == 0:
                db.execute("INSERT INTO election_search(election_search) VALUES('rebuild')")
                db.execute("PRAGMA user_version=1")
            if "federated_root" not in {column["name"] for column in db.execute("PRAGMA table_info(elections)")}:
                db.execute("ALTER TABLE elections ADD COLUMN federated_root TEXT")
            db.execute("CREATE INDEX IF NOT EXISTS hierarchy_federated_root ON elections(federated_root) WHERE federated_root IS NOT NULL")
        if self.demo:
            from .hierarchy_demo import demo_records

            with self.connect(write=True) as db:
                for depth, record in demo_records():
                    self._insert(db, record, depth, "synthetic", ignore_existing=True)

    @contextmanager
    def connect(self, *, write=False, durable=False):
        db = sqlite3.connect(self.path)
        db.row_factory = sqlite3.Row
        try:
            db.execute("PRAGMA foreign_keys=ON")
            if durable:
                db.execute("PRAGMA synchronous=FULL")
            with db:
                db.execute("BEGIN IMMEDIATE" if write else "BEGIN")
                yield db
        finally:
            db.close()

    def capabilities(self):
        return {
            "vote_enabled": bool(self.lab_assets_available and (self.lab_registry is not None
                                 or (self.lab is not None and self.email not in self.lab.witnesses))),
            "lab_enabled": self.lab is not None or self.lab_registry is not None,
            "lab_publication_enabled": self.lab_registry is not None and self.lab_registry.approvals is not None,
            "drafts_enabled": True,
            "demo_enabled": self.demo,
            "federation_enabled": self.federation is not None,
            "network": self.network,
            "network_scope_id": self.network_scope,
            "reason": "private_tally_unavailable",
            "currencies": CURRENCY_MINOR_DIGITS,
            "limits": {"depth": self.limits.max_depth, "nodes": self.limits.max_nodes,
                       "options": min(self.limits.max_options, self.limits.max_nodes - 1)},
        }

    def _visible_clause(self):
        return "((source = 'draft' AND organizer = ?) OR (source = 'synthetic' AND ?) OR (source = 'lab' AND ?))", (
            self.email, self.demo, self.lab is not None or self.lab_registry is not None,
        )

    def _active_labs(self):
        if self.lab_registry is not None:
            return self.lab_registry.visible_labs()
        return (self.lab,) if self.lab is not None else ()

    def _select_lab(self, election_id):
        if self.lab_registry is not None:
            return self.lab_registry.select(election_id)
        if self.lab is None or self.lab.definition.id != election_id:
            raise LookupError("Budget election not found.")
        return self.lab

    @staticmethod
    def _observe_lab(lab, now):
        try:
            lab.election()
        except LookupError:
            return None
        definition = lab.definition
        state = "scheduled" if now < instant(definition.opens_at) else "open" if now < instant(definition.closes_at) else "closing"
        closed_at = result = None
        try:
            result = lab.result_artifact().result
        except (LookupError, ValueError):
            try:
                if lab.withheld_closure(now):
                    # Withholding discloses the outcome and the known cutoff.
                    # The organizer's actual freeze timestamp stays private.
                    state, closed_at = "withheld", definition.closes_at
            except LookupError:
                return None
        else:
            state = "published"
            closed_at = result.closed_at
        return BudgetDescriptor(definition=definition, revision=lab.revision, state=state, closed_at=closed_at, result=result)

    def _refresh_lab(self):
        if self.lab is None and self.lab_registry is None:
            return
        with self._lab_lock:
            now = datetime.now(timezone.utc)
            marks = {record.definition.id: record for lab in self._active_labs()
                     if (record := self._observe_lab(lab, now)) is not None}
            depths = {}
            for election_id, record in marks.items():
                depth, child, parent = 1, record.definition, record.definition.parent
                while parent is not None and depth < self.limits.max_depth:
                    ancestor = marks.get(parent.election_id)
                    if ancestor is None:
                        break
                    try:
                        validate_child(ancestor, child)
                    except ValueError:
                        break
                    child, parent = ancestor.definition, ancestor.definition.parent
                    depth += 1
                if parent is None:
                    depths[election_id] = depth
            marks = {election_id: record for election_id, record in marks.items() if election_id in depths}
            with self.connect(write=True) as db:
                cached = {row["id"]: self._descriptor(row) for row in db.execute("SELECT id, descriptor FROM elections WHERE source='lab'")}
                for election_id, record in cached.items():
                    if marks.get(election_id) != record:
                        db.execute("DELETE FROM elections WHERE source='lab' AND id=?", (election_id,))
                for election_id, record in marks.items():
                    if cached.get(election_id) != record:
                        if self.lab_registry is not None:
                            draft = db.execute("SELECT descriptor FROM elections WHERE id=? AND source='draft' AND organizer=?",
                                               (election_id, record.definition.organizer)).fetchone()
                            if draft is not None and self._descriptor(draft).definition == record.definition:
                                db.execute("DELETE FROM elections WHERE id=? AND source='draft'", (election_id,))
                        try:
                            self._insert(db, record, depths[election_id], "lab")
                        except sqlite3.IntegrityError:
                            raise ValueError("The lab identifier or parent allocation conflicts with a local election.") from None
            if not marks or cached != marks or self._last_lab_observation is None:
                self._last_lab_observation = now.isoformat() if marks else None

    def _get(self, db, election_id):
        clause, values = self._visible_clause()
        row = db.execute(f"SELECT * FROM elections WHERE {clause} AND id = ?", (*values, election_id)).fetchone()
        if row is None:
            raise LookupError("Budget election not found.")
        return row

    @staticmethod
    def _insert(db, record, depth, source, *, ignore_existing=False, parent_route=None, federated_root=None):
        definition = record.definition
        parent = definition.parent
        conflict = "OR IGNORE" if ignore_existing else ""
        db.execute(f"""
            INSERT {conflict} INTO elections (
                id, organizer, state, parent_id, parent_option_id, depth, option_count,
                locale, region, topic, closes_at, search, source, descriptor, federated_root
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        """, (
            definition.id, definition.organizer, record.state,
            (parent_route or parent.election_id) if parent else None, parent.option_id if parent else None, depth, len(definition.options),
            definition.locale.casefold(), definition.region.casefold(), definition.topic.casefold(),
            definition.closes_at,
            "\n".join((definition.title, definition.context, definition.region, definition.topic)).casefold(),
            source, record.model_dump_json(), federated_root,
        ))

    @staticmethod
    def _descriptor(row):
        return BudgetDescriptor.model_validate_json(row["descriptor"])

    @staticmethod
    def _draft_invitees(db, election_id):
        return [row[0] for row in db.execute("SELECT email FROM draft_invitees WHERE election_id = ? ORDER BY email",
                                             (election_id,))]

    @staticmethod
    def _draft_revision(record, invitees):
        revision = "\n".join(("syftbox-voting:budget-draft:v1", record.revision, *invitees))
        return hashlib.sha256(revision.encode("ascii")).hexdigest()

    @staticmethod
    def _card(record, *, route_id, parent_id, depth, synthetic):
        definition = record.definition
        return {
            "id": route_id,
            "title": definition.title,
            "summary": definition.context[:300],
            "organizer": definition.organizer,
            "currency": definition.currency,
            "amount_minor": str(definition.amount_minor),
            "minor_digits": definition.minor_digits,
            "locale": definition.locale,
            "region": definition.region,
            "topic": definition.topic,
            "status": record.state,
            "closes_at": definition.closes_at,
            "parent_id": parent_id,
            "depth": depth,
            "visibility": "public" if definition.eligibility.mode == "network" else "invite",
            "my_status": None,
            "synthetic": synthetic,
        }

    def _local_card(self, row, record):
        return self._card(record, route_id=row["id"], parent_id=row["parent_id"], depth=row["depth"],
                          synthetic=row["source"] in {"synthetic", "lab"})

    def _federated_card(self, entry):
        record = entry.descriptor
        definition = record.definition
        route = self.federation.route_id
        card = self._card(record, route_id=route(definition.organizer, definition.id),
                          parent_id=route(definition.organizer, definition.parent.election_id) if definition.parent else None,
                          depth=entry.depth, synthetic=False)
        return card | {"election_id": definition.id}

    def _federated_crumb(self, entry):
        definition = entry.descriptor.definition
        return {"id": self.federation.route_id(definition.organizer, definition.id), "title": definition.title}

    def _federated_detail(self, route_id):
        if self.federation is None:
            raise LookupError("Budget election not found.")
        return self.federation.workspace_detail(route_id)

    def _detail(self, db, row):
        record = self._descriptor(row)
        definition = record.definition
        can_edit = row["source"] == "draft" and row["organizer"] == self.email
        is_lab = row["source"] == "lab"
        lab = self._select_lab(row["id"]) if is_lab else None
        my_receipt, current_receipt = lab.receipt_summary(
            include_legacy=self.allow_legacy_receipts, include_bound=self.network_scope is not None,
            expected_scope=self.network_scope,
        ) if lab is not None else (None, None)
        invitees = self._draft_invitees(db, definition.id) if can_edit else []
        child_rows = db.execute(
            "SELECT id, parent_option_id, state, source, organizer FROM elections WHERE parent_id = ?", (definition.id,)
        )
        children = {
            child["parent_option_id"]: child for child in child_rows
            if ((self.demo and child["source"] == "synthetic")
                or (self.lab_registry is not None and child["source"] == "lab")
                or (child["source"] == "draft" and child["organizer"] == self.email))
        }
        ancestors = []
        parent_id = row["parent_id"]
        while parent_id is not None and len(ancestors) < self.limits.max_depth:
            try:
                parent_row = self._get(db, parent_id)
            except LookupError:
                parent_entry, _, parent_ancestors = self._federated_detail(parent_id)
                ancestors.extend(self._federated_crumb(entry) for entry in (parent_entry, *reversed(parent_ancestors)))
                break
            parent = self._descriptor(parent_row).definition
            ancestors.append({"id": parent.id, "title": parent.title})
            parent_id = parent_row["parent_id"]
        publication_pending = lab.owner_publication_pending if lab is not None else False
        detail = self._detail_projection(
            record, self._local_card(row, record), children, list(reversed(ancestors)),
            can_edit=can_edit, invitees=invitees, is_lab=is_lab, my_receipt=my_receipt, current_receipt=current_receipt,
            eligible=record.state == "open" and (row["source"] == "synthetic" or (
                lab is not None and self.lab_assets_available and self.email not in lab.witnesses
                and not publication_pending)),
            allow_child_draft=definition.organizer == self.email and row["depth"] < self.limits.max_depth,
            result_verified=is_lab and record.result is not None,
        )
        if lab is not None:
            detail["lab_context_digest"] = lab.context_digest
        if lab is not None and lab.scoped:
            if (record.state in {"scheduled", "open"} and definition.organizer == self.email
                    and self.lab_registry.owner_activated(definition.id)):
                # Activation confirms an owner-authorized local projection. The
                # SyftBox relay and other readers acknowledge it separately.
                detail["publication_status"] = "local_pending" if publication_pending else "witness_observed"
        if can_edit and self.lab_registry is not None and self.lab_registry.approvals is not None:
            detail["can_publish_lab"] = definition.eligibility.mode == "network"
        return detail

    def _detail_projection(self, record, card, children, ancestors, *, can_edit=False, invitees=(), is_lab=False,
                           my_receipt=None, current_receipt=None, eligible=False, allow_child_draft=False, result_verified=False):
        definition = record.definition
        result = record.result
        display_points = allocate_minor_units(10_000, result.sums_bp) if result else {}
        return {
            **card,
            "revision": self._draft_revision(record, invitees) if can_edit else record.revision,
            "parent_option_id": definition.parent.option_id if definition.parent else None,
            "context": definition.context,
            "opens_at": definition.opens_at,
            "minimum_voters": definition.quorum,
            "eligibility": definition.eligibility.description,
            "eligible": eligible,
            "lab_enabled": is_lab,
            "lab_scoped": is_lab and self.lab_registry is not None,
            "result_verified": result_verified,
            "options": [{
                "id": option.id,
                "label": option.title,
                "description": option.description,
                "kind": option.kind,
                "minor_amount": str(result.amounts_minor[option.id]) if result else None,
                "basis_points": display_points.get(option.id),
                "child_id": children[option.id]["id"] if option.id in children else None,
                "child_status": children[option.id]["state"] if option.id in children else None,
                "can_create_child": (record.state == "published" and allow_child_draft
                                     and option.kind == "subbudget" and option.id not in children),
            } for option in definition.options],
            "ancestors": ancestors,
            "my_receipt": my_receipt,
            "my_current_receipt": current_receipt,
            "my_status": my_receipt["status"] if my_receipt else None,
            "can_edit": can_edit,
            **({"invitees": invitees} if can_edit else {}),
        }

    def list(self, *, cursor=None, limit=24, q="", scope: Scope = "all", status="", locale="", region="", topic="",
             deadline: Deadline = ""):
        if scope == "mine":
            return self.participations()
        self._refresh_lab()
        visible, values = self._visible_clause()
        filters = [visible, "id > ?"]
        args = [*values, cursor or ""]
        if scope in {"drafts", "open"}:
            filters.append("state = ?")
            args.append("draft" if scope == "drafts" else "open")
        if scope == "discover":
            filters.append("state != 'draft'")
        if q.strip():
            terms = re.findall(r"[^\W_]+", q.casefold())
            if terms:
                filters.append("rowid IN (SELECT rowid FROM election_search WHERE election_search MATCH ?)")
                args.append(" AND ".join(f'"{term}"*' for term in terms))
            else:
                filters.append("0")
        if deadline:
            filters.append("julianday(closes_at) BETWEEN julianday('now') AND julianday('now', ?)")
            args.append("+7 days" if deadline == "week" else "+30 days")
        for column, value in (("state", status), ("locale", locale), ("region", region), ("topic", topic)):
            if value.strip():
                filters.append(f"{column} = ?")
                args.append(value.strip().casefold())
        with self.connect() as db:
            rows = db.execute(
                f"SELECT * FROM elections WHERE {' AND '.join(filters)} ORDER BY id LIMIT ?", (*args, limit + 1)
            ).fetchall()
        items = [self._local_card(row, self._descriptor(row)) for row in rows]
        last_sync = self._last_lab_observation
        if (self.federation is not None and scope != "drafts" and status != "draft"
                and (scope != "open" or status in {"", "open"})):
            entries = self.federation.workspace_page(after=cursor or "", limit=limit + 1, q=q,
                                                     status="open" if scope == "open" else status,
                                                     locale=locale, region=region, topic=topic, deadline=deadline)
            items = list(islice(merge(items, map(self._federated_card, entries), key=lambda item: item["id"]), limit + 1))
            last_sync = max((entry.observed_at for entry in entries), default=last_sync)
            if self._last_lab_observation is not None:
                last_sync = max(last_sync, self._last_lab_observation)
        return {
            "items": items[:limit],
            "next_cursor": items[limit - 1]["id"] if len(items) > limit else None,
            "last_sync": last_sync,
            "network": self.network,
            "network_scope_id": self.network_scope,
        }

    def participations(self):
        self._refresh_lab()
        items = []
        with self.connect() as db:
            for lab in self._active_labs():
                receipt, current = lab.receipt_summary(
                    include_legacy=self.allow_legacy_receipts, include_bound=self.network_scope is not None,
                    expected_scope=self.network_scope,
                )
                if receipt is None:
                    continue
                try:
                    row = self._get(db, lab.definition.id)
                except LookupError:
                    pass
                else:
                    items.append(self._local_card(row, self._descriptor(row)) | {
                        "my_status": receipt["status"], "my_receipt": receipt, "my_current_receipt": current,
                    })
        items.sort(key=lambda item: item["id"])
        return {"items": items, "next_cursor": None, "last_sync": self._last_lab_observation,
                "network": self.network, "network_scope_id": self.network_scope}

    def detail(self, election_id):
        if self.lab_registry is not None or (self.lab is not None and election_id == self.lab.definition.id):
            self._refresh_lab()
        with self.connect() as db:
            try:
                row = self._get(db, election_id)
            except LookupError:
                if self.federation is None:
                    raise
            else:
                return self._detail(db, row)
        entry, children, ancestors = self._federated_detail(election_id)
        definition = entry.descriptor.definition
        child_links = {child.descriptor.definition.parent.option_id: self._federated_crumb(child) | {
            "state": child.descriptor.state,
        } for child in children}
        if definition.organizer == self.email:
            with self.connect() as db:
                local_drafts = db.execute("""SELECT id, state, parent_option_id FROM elections
                                            WHERE parent_id=? AND organizer=? AND source='draft'""", (election_id, self.email))
                for child in local_drafts:
                    child_links.setdefault(child["parent_option_id"], child)
        return self._detail_projection(
            entry.descriptor, self._federated_card(entry), child_links,
            [self._federated_crumb(parent) for parent in ancestors],
            allow_child_draft=definition.organizer == self.email and entry.depth < self.limits.max_depth,
            result_verified=entry.descriptor.result is not None,
        )

    def save(self, draft: HierarchyDraft, election_id=None, expected_revision=None):
        self._refresh_lab()
        with self.connect(write=True) as db:
            definition = self._save_draft(db, draft, election_id, expected_revision)
            return self._detail(db, self._get(db, definition.id))

    def _save_draft(self, db, draft, election_id=None, expected_revision=None):
        """Create or update a draft inside the caller's existing transaction."""
        previous = self._get(db, election_id) if election_id else None
        if previous is not None:
            if previous["source"] != "draft" or previous["organizer"] != self.email:
                raise PermissionError("Only the organizer can edit this draft.")
            if self.lab_registry is not None and self.lab_registry.owner_activated(election_id):
                raise DraftConflict("This synthetic draft has already been authorized for publication.")
            invites = self._draft_invitees(db, election_id)
            if self._draft_revision(self._descriptor(previous), invites) != expected_revision:
                raise DraftConflict("This draft changed. Open the latest version to edit it.")
        definition, depth, federated_root = self._definition(db, draft, previous)
        record = BudgetDescriptor(definition=definition, revision=definition_revision(definition), state="draft")
        if previous:
            db.execute("DELETE FROM elections WHERE id = ?", (election_id,))
        try:
            self._insert(db, record, depth, "draft", parent_route=draft.parent_id, federated_root=federated_root)
            db.executemany("INSERT INTO draft_invitees VALUES (?, ?)", ((definition.id, email) for email in draft.invitees))
        except sqlite3.IntegrityError:
            raise DraftConflict("This option already has a subbudget.") from None
        return definition

    def _creation_scope(self, requested_scope):
        # Scope is established by the local app, never by the request body.
        # This digest distinguishes configured origins; it does not authenticate
        # the network or protect against database rollback.
        if (self.network_scope is None or type(requested_scope) is not str
                or requested_scope != self.network_scope):
            raise DraftConflict("The configured network scope is unavailable or changed.")
        return self.network_scope

    @staticmethod
    def _creation_table(db):
        # Deliberately no FK to elections: editing currently replaces an
        # election row, and a deleted draft must never permit key reuse.
        # Provision and marker are committed atomically with the first attempt.
        # A missing or altered journal after provisioning cannot be silently
        # interpreted as a fresh database. A full backup rollback is different:
        # it can restore both marker and table and remains undetectable here.
        version = db.execute("PRAGMA user_version").fetchone()[0]
        table = db.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name=?",
                           ("draft_creation_attempts_v1",)).fetchone()
        if version == 1 and table is None:
            db.execute(_DRAFT_CREATION_TABLE)
            db.execute("PRAGMA user_version=2")
        elif version != 2 or table is None or table[0] != _DRAFT_CREATION_TABLE:
            raise RuntimeError("Draft creation journal is unavailable or incompatible.")
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name=? LIMIT 1",
                      ("draft_creation_attempts_v1",)).fetchone():
            raise RuntimeError("Draft creation journal is unavailable or incompatible.")

    @staticmethod
    def _creation_key(attempt):
        if type(attempt) is not str or not re.fullmatch(r"[0-9a-f]{32}", attempt):
            raise ValueError("Invalid draft creation attempt.")
        return attempt

    @staticmethod
    def _creation_digest(draft):
        # The journal stores only a digest, not draft text or invitees. This
        # is not encryption and the journal remains private local metadata.
        encoded = json.dumps(draft.model_dump(mode="json"), ensure_ascii=True,
                             sort_keys=True, separators=(",", ":"), allow_nan=False).encode("ascii")
        return hashlib.sha256(b"syftbox-voting:draft-create:v1\n" + encoded).hexdigest()

    def create_draft_idempotent(self, draft: HierarchyDraft, *, attempt: str, scope: str):
        """Atomically create once for this owner/scope/key, or return its ID.

        Keys require client-generated CSPRNG entropy. No automatic expiration,
        rollback detection, or cross-device recovery is provided.
        """
        scope = self._creation_scope(scope)
        attempt = self._creation_key(attempt)
        digest = self._creation_digest(draft)
        self._refresh_lab()
        with self.connect(write=True, durable=True) as db:
            self._creation_table(db)
            row = db.execute("""SELECT state,payload_digest,draft_id FROM draft_creation_attempts_v1
                                WHERE owner=? AND scope=? AND attempt=?""", (self.email, scope, attempt)).fetchone()
            if row is not None:
                if row["state"] != "committed" or row["payload_digest"] != digest:
                    raise DraftConflict("This draft creation attempt cannot be reused.")
                return {"schema_version": 1, "state": "committed", "draft_id": row["draft_id"]}
            definition = self._save_draft(db, draft)
            db.execute("""INSERT INTO draft_creation_attempts_v1
                          (owner,scope,attempt,state,payload_digest,draft_id) VALUES (?,?,?,'committed',?,?)""",
                       (self.email, scope, attempt, digest, definition.id))
            return {"schema_version": 1, "state": "committed", "draft_id": definition.id}

    def resolve_draft_creation(self, *, attempt: str, scope: str):
        """Resolve or fence a missing attempt against a delayed create request."""
        scope = self._creation_scope(scope)
        attempt = self._creation_key(attempt)
        with self.connect(write=True, durable=True) as db:
            self._creation_table(db)
            row = db.execute("""SELECT state,draft_id FROM draft_creation_attempts_v1
                                WHERE owner=? AND scope=? AND attempt=?""", (self.email, scope, attempt)).fetchone()
            if row is None:
                db.execute("""INSERT INTO draft_creation_attempts_v1 (owner,scope,attempt,state)
                              VALUES (?,?,?,'cancelled')""", (self.email, scope, attempt))
                return {"schema_version": 1, "state": "cancelled", "draft_id": None}
            return {"schema_version": 1, "state": row["state"], "draft_id": row["draft_id"]}

    def publish_lab(self, election_id, expected_revision):
        registry = self.lab_registry
        if registry is None or registry.approvals is None:
            raise LookupError("Laboratory draft publication is unavailable.")
        self._refresh_lab()
        with self.connect(write=True) as db:
            row = self._get(db, election_id)
            if row["organizer"] != self.email or (
                row["source"] != "draft" and not (row["source"] == "lab" and registry.owner_activated(election_id))
            ):
                raise PermissionError("Only the owner of the authorized synthetic draft can publish it.")
            record = self._descriptor(row)
            invites = self._draft_invitees(db, election_id) if row["source"] == "draft" else ()
            if self._draft_revision(record, invites) != expected_revision:
                raise DraftConflict("This draft changed. Open the latest version to publish it.")
            if record.definition.eligibility.mode != "network" or invites:
                raise DraftConflict("Only public synthetic drafts can be published through this laboratory.")
            try:
                registry.activate_draft(record.definition)
            except ValidationError:
                raise DraftConflict("The enrolled laboratory configuration could not be validated.") from None
            except (LookupError, ValueError) as error:
                raise DraftConflict(str(error)) from None
        try:
            registry.publish_activated(election_id)
        except LookupError as error:
            raise DraftConflict(str(error)) from None
        return self.detail(election_id)

    def _definition(self, db, draft, previous):
        parent = None
        parent_record = None
        federated_root = None
        amount = int(draft.amount_minor) if draft.amount_minor is not None else None
        currency = draft.currency
        quorum = draft.minimum_voters if draft.minimum_voters is not None else 3
        visibility = draft.visibility or "public"
        description = draft.eligibility_description
        depth = 1
        if previous and (previous["parent_id"], previous["parent_option_id"]) != (draft.parent_id, draft.parent_option_id):
            raise ValueError("The parent option of a draft cannot be changed.")
        if draft.parent_id is not None:
            try:
                parent_row = self._get(db, draft.parent_id)
            except LookupError:
                parent_entry, children, ancestors = self._federated_detail(draft.parent_id)
                parent_record, parent_depth = parent_entry.descriptor, parent_entry.depth
                if any(child.descriptor.definition.parent.option_id == draft.parent_option_id for child in children):
                    raise DraftConflict("This option already has a published subbudget.")
                federated_root = self._federated_crumb(ancestors[0])["id"] if ancestors else draft.parent_id
            else:
                parent_record, parent_depth = self._descriptor(parent_row), parent_row["depth"]
            parent_def = parent_record.definition
            if parent_def.organizer != self.email or parent_record.result is None:
                raise PermissionError("A subbudget requires a published parent allocation by this organizer.")
            if db.execute("SELECT 1 FROM elections WHERE parent_id=? AND parent_option_id=? AND id!=?",
                          (draft.parent_id, draft.parent_option_id, previous["id"] if previous else "")).fetchone():
                raise DraftConflict("This option already has a subbudget.")
            amount = parent_record.result.amounts_minor.get(draft.parent_option_id)
            if amount is None:
                raise ValueError("This option has no published funds to divide.")
            currency = parent_def.currency
            quorum = parent_def.quorum
            visibility = "public" if parent_def.eligibility.mode == "network" else "invite"
            description = parent_def.eligibility.description
            if ((draft.amount_minor is not None and int(draft.amount_minor) != amount)
                or (draft.currency is not None and draft.currency != currency)
                or (draft.minimum_voters is not None and draft.minimum_voters != quorum)
                or (draft.visibility is not None and draft.visibility != visibility)):
                raise ValueError("A subbudget inherits the approved amount and rules of its parent.")
            parent = ParentAllocation(election_id=parent_def.id, option_id=draft.parent_option_id,
                                      revision=parent_record.revision, result_digest=result_digest(parent_record.result))
            depth = parent_depth + 1
        if depth > self.limits.max_depth or len(draft.options) > min(self.limits.max_options, self.limits.max_nodes - 1):
            raise ValueError("This draft exceeds the configured budget size.")
        if federated_root is not None:
            count = self.federation.workspace_tree_size(federated_root)
            count += db.execute("SELECT COALESCE(sum(option_count), 0) FROM elections WHERE federated_root=? AND id!=?",
                                (federated_root, previous["id"] if previous else "")).fetchone()[0]
            if count + len(draft.options) > self.limits.max_nodes:
                raise ValueError("This tree exceeds the configured budget size.")
        elif parent_record is not None:
            root = parent_row
            while root["parent_id"] is not None:
                root = self._get(db, root["parent_id"])
            count = db.execute("""
                WITH RECURSIVE tree(id, option_count) AS (
                    SELECT id, option_count FROM elections WHERE id = :root
                    UNION ALL
                    SELECT election.id, election.option_count FROM elections election
                    JOIN tree ON election.parent_id = tree.id
                )
                SELECT 1 + sum(option_count) FROM tree WHERE id != :current
            """, {"root": root["id"], "current": previous["id"] if previous else ""}).fetchone()[0]
            if count + len(draft.options) > self.limits.max_nodes:
                raise ValueError("This tree exceeds the configured budget size.")
        previous_ids = set(self._descriptor(previous).definition.option_ids) if previous else set()
        if any(option.id is not None and option.id not in previous_ids for option in draft.options):
            raise ValueError("Unknown option ID in this draft.")
        definition = BudgetDefinition.model_validate({
            "id": previous["id"] if previous else uuid4().hex,
            "organizer": self.email, "title": draft.title, "context": draft.context, "topic": draft.topic,
            "region": draft.region, "locale": draft.locale, "currency": currency, "amount_minor": amount,
            "opens_at": draft.opens_at, "closes_at": draft.closes_at, "quorum": quorum,
            "eligibility": {"mode": "network" if visibility == "public" else "invite", "description": description},
            "options": [{"id": option.id or uuid4().hex, "title": option.label,
                         "description": option.description, "kind": option.kind} for option in draft.options],
            "parent": parent,
        })
        if parent_record is not None:
            validate_child(parent_record, definition)
        return definition, depth, federated_root
