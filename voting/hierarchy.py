"""Versioned domain contracts for independent elections in a budget tree."""

import hashlib
import json
from collections import deque
from collections.abc import Iterable, Mapping
from datetime import datetime, timezone
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator

from .hierarchy_currencies import CURRENCY_MINOR_DIGITS
from .mailbox import valid_email
from .models import Identifier, Revision


BASIS_POINTS = 10_000
MAX_MINOR_AMOUNT = 2**53 - 1  # Exact in browser and app clients.
MAX_OPTIONS = 10_000
MAX_VOTERS = 1_000_000

SchemaVersion = Annotated[int, Field(ge=1, le=1)]
ShortText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=200)]
Description = Annotated[str, StringConstraints(strip_whitespace=True, max_length=3_000)]
Currency = Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")]
Locale = Annotated[str, StringConstraints(pattern=r"^[a-zA-Z]{2,8}(?:-[0-9a-zA-Z]{1,8})*$", max_length=35)]
UtcInstant = Annotated[str, StringConstraints(pattern=r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$")]
MinorAmount = Annotated[int, Field(ge=0, le=MAX_MINOR_AMOUNT)]
PointSum = Annotated[int, Field(ge=0, le=MAX_VOTERS * BASIS_POINTS)]
PointSums = Annotated[dict[Identifier, PointSum], Field(min_length=1, max_length=MAX_OPTIONS)]
BudgetState = Literal["draft", "scheduled", "open", "closing", "closed", "published", "withheld", "cancelled"]


class HierarchyContract(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True, allow_inf_nan=False)


def instant(value: str) -> datetime:
    """Parse a validated wire timestamp for comparisons and deadlines."""
    return datetime.fromisoformat(value.removesuffix("Z") + "+00:00")


def canonical_instant(value: str) -> str:
    return instant(value).isoformat().replace("+00:00", "Z")


class BudgetLimits(HierarchyContract):
    """Operational limits for each deployment, independent of the wire format."""

    max_depth: int = Field(default=12, ge=1)
    max_nodes: int = Field(default=10_000, ge=2)
    max_options: int = Field(default=MAX_OPTIONS, ge=1, le=MAX_OPTIONS)


class BudgetEligibility(HierarchyContract):
    """Public policy description. Invite rosters belong in private storage."""

    mode: Literal["network", "invite"] = "network"
    description: Description = ""


class BudgetOption(HierarchyContract):
    id: Identifier
    title: ShortText
    description: Description = ""
    kind: Literal["final", "subbudget"] = "final"


class ParentAllocation(HierarchyContract):
    election_id: Identifier
    option_id: Identifier
    revision: Revision
    result_digest: Revision


class BudgetDefinition(HierarchyContract):
    schema_version: SchemaVersion = 1
    id: Identifier
    organizer: str
    title: ShortText
    context: str = Field(default="", max_length=12_000)
    topic: str = Field(default="", max_length=100)
    region: str = Field(default="", max_length=120)
    locale: Locale = "pt-BR"
    currency: Currency
    amount_minor: MinorAmount
    opens_at: UtcInstant
    closes_at: UtcInstant
    quorum: int = Field(default=3, ge=3, le=MAX_VOTERS)
    eligibility: BudgetEligibility = Field(default_factory=BudgetEligibility)
    # JSON arrays are accepted, but validated options cannot be mutated in place.
    options: tuple[BudgetOption, ...] = Field(strict=False, min_length=1, max_length=MAX_OPTIONS)
    parent: ParentAllocation | None = None

    @field_validator("organizer")
    @classmethod
    def canonical_identity(cls, organizer: str) -> str:
        if not valid_email(organizer):
            raise ValueError("Organizer must be a canonical authenticated SyftBox identity")
        return organizer

    @field_validator("opens_at", "closes_at")
    @classmethod
    def normalized_time(cls, value: str) -> str:
        return canonical_instant(value)

    @model_validator(mode="after")
    def valid_definition(self):
        if self.currency not in CURRENCY_MINOR_DIGITS:
            raise ValueError("Currency must be an ISO 4217 code with a defined minor unit")
        if self.parent is None and self.amount_minor == 0:
            raise ValueError("A root budget must have a positive amount")
        if instant(self.opens_at) >= instant(self.closes_at):
            raise ValueError("Opening time must precede the submission deadline")
        if self.id in self.option_ids or len(set(self.option_ids)) != len(self.options):
            raise ValueError("Option IDs must be unique and different from the election ID")
        if self.parent is not None and self.parent.election_id == self.id:
            raise ValueError("An election cannot be its own parent")
        return self

    @property
    def minor_digits(self) -> int:
        return CURRENCY_MINOR_DIGITS[self.currency]

    @property
    def option_ids(self) -> tuple[str, ...]:
        return tuple(option.id for option in self.options)

    def allows_received_at(self, received_at: datetime) -> bool:
        """Check the trusted receipt time from the organizer's service."""
        if received_at.tzinfo is None or received_at.utcoffset() is None:
            raise ValueError("Receipt time must be timezone-aware")
        observed = received_at.astimezone(timezone.utc)
        return instant(self.opens_at) <= observed < instant(self.closes_at)


def _contract_digest(domain: str, model: HierarchyContract) -> str:
    # Distinct prefixes prevent the same bytes authorizing a different artifact.
    payload = json.dumps(model.model_dump(mode="json"), allow_nan=False, ensure_ascii=False,
                         sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(f"syftbox-voting:{domain}:v1\n".encode() + payload).hexdigest()


def definition_revision(definition: BudgetDefinition) -> str:
    return _contract_digest("budget-definition", definition)


class BudgetTally(HierarchyContract):
    """Output expected from verified aggregate decryption, after a frozen close."""

    vote_count: int = Field(ge=1, le=MAX_VOTERS)
    sums_bp: PointSums
    manifest_digest: Revision

    @model_validator(mode="after")
    def complete_distributions(self):
        if sum(self.sums_bp.values()) != self.vote_count * BASIS_POINTS:
            raise ValueError("Aggregate allocations must total 100% per counted voter")
        return self


class BudgetResult(BudgetTally):
    schema_version: SchemaVersion = 1
    election_id: Identifier
    revision: Revision
    closed_at: UtcInstant
    amounts_minor: dict[Identifier, MinorAmount] = Field(min_length=1, max_length=MAX_OPTIONS)

    @field_validator("closed_at")
    @classmethod
    def normalized_time(cls, value: str) -> str:
        return canonical_instant(value)

    @model_validator(mode="after")
    def matching_options(self):
        if self.sums_bp.keys() != self.amounts_minor.keys():
            raise ValueError("Result amounts and point sums must cover the same options")
        return self


def result_digest(result: BudgetResult) -> str:
    return _contract_digest("budget-result", result)


def validate_allocations(definition: BudgetDefinition, allocations: Mapping[str, int]) -> None:
    """Validate a voter's complete sibling distribution before encryption."""
    if set(allocations) != set(definition.option_ids):
        raise ValueError("Allocation IDs must match the options of this election")
    if any(type(points) is not int or not 0 <= points <= BASIS_POINTS for points in allocations.values()):
        raise ValueError("Each allocation must be an integer from 0 through 10,000 basis points")
    if sum(allocations.values()) != BASIS_POINTS:
        raise ValueError("Allocations must total exactly 10,000 basis points")


def allocate_minor_units(amount: int, weights: Mapping[str, int]) -> dict[str, int]:
    """Split integer money by largest remainders, breaking ties by stable ID."""
    if type(amount) is not int or not 0 <= amount <= MAX_MINOR_AMOUNT:
        raise ValueError("Budget amount must be a supported nonnegative integer")
    if not weights or any(type(weight) is not int or weight < 0 for weight in weights.values()):
        raise ValueError("Weights must be nonnegative integers")
    total_weight = sum(weights.values())
    if total_weight == 0:
        raise ValueError("At least one allocation weight must be positive")
    amounts, remainders = {}, []
    for choice, weight in weights.items():
        amounts[choice], remainder = divmod(amount * weight, total_weight)
        remainders.append((-remainder, choice))
    missing = amount - sum(amounts.values())
    if missing:
        for _, choice in sorted(remainders)[:missing]:
            amounts[choice] += 1
    return amounts


def build_result(definition: BudgetDefinition, tally: BudgetTally, *, closed_at: str) -> BudgetResult:
    """Produce display values from verified point sums; never opens ciphertexts."""
    if tally.vote_count < definition.quorum:
        raise ValueError("Result withheld until the publication quorum is met")
    if set(tally.sums_bp) != set(definition.option_ids):
        raise ValueError("Aggregate options must match the election definition")
    result = BudgetResult(
        election_id=definition.id, revision=definition_revision(definition), closed_at=closed_at,
        manifest_digest=tally.manifest_digest, vote_count=tally.vote_count, sums_bp=tally.sums_bp,
        amounts_minor=allocate_minor_units(definition.amount_minor, tally.sums_bp),
    )
    if instant(result.closed_at) < instant(definition.closes_at):
        raise ValueError("Final closure cannot precede the submission deadline")
    return result


class BudgetDescriptor(HierarchyContract):
    schema_version: SchemaVersion = 1
    definition: BudgetDefinition
    revision: Revision
    state: BudgetState
    closed_at: UtcInstant | None = None
    result: BudgetResult | None = None

    @field_validator("closed_at")
    @classmethod
    def normalized_time(cls, value: str | None) -> str | None:
        return None if value is None else canonical_instant(value)

    @model_validator(mode="after")
    def valid_projection(self):
        if self.revision != definition_revision(self.definition):
            raise ValueError("Revision must commit to the exact definition")
        if (self.closed_at is not None) != (self.state in {"closed", "published", "withheld"}):
            raise ValueError("Closure timestamp must match the election state")
        if self.closed_at is not None and instant(self.closed_at) < instant(self.definition.closes_at):
            raise ValueError("Final closure cannot precede the submission deadline")
        if (self.result is not None) != (self.state == "published"):
            raise ValueError("Only a published election can carry a result")
        if self.result is not None:
            expected = build_result(self.definition, self.result, closed_at=self.closed_at)
            if self.result != expected:
                raise ValueError("Result must match the election, revision, closure and allocation rule")
        return self


def validate_child(parent: BudgetDescriptor, child: BudgetDefinition) -> None:
    """Bind an independent child election to one published parent allocation."""
    reference = child.parent
    if reference is None or reference.election_id != parent.definition.id:
        raise ValueError("Child must reference this parent election")
    if parent.state != "published" or parent.result is None:
        raise ValueError("Parent must publish its final result before subdivision")
    if reference.revision != parent.revision or reference.result_digest != result_digest(parent.result):
        raise ValueError("Child must reference the exact published parent result")
    if not any(option.id == reference.option_id and option.kind == "subbudget"
               for option in parent.definition.options):
        raise ValueError("Child must subdivide an option reserved for a subbudget")
    if child.amount_minor != parent.result.amounts_minor[reference.option_id]:
        raise ValueError("Child amount must equal its parent's allocation in minor units")
    if (child.organizer, child.currency, child.eligibility) != (
        parent.definition.organizer, parent.definition.currency, parent.definition.eligibility,
    ) or child.quorum < parent.definition.quorum:
        raise ValueError("Child must inherit the organizer, currency and eligibility without reducing quorum")
    if instant(child.opens_at) < instant(parent.result.closed_at):
        raise ValueError("Child cannot open before the parent result closes")


class BudgetOptionView(HierarchyContract):
    option_id: Identifier
    amount_minor: MinorAmount | None
    child_election_id: Identifier | None = None
    allocation_state: Literal["unresolved", "final", "reserved", "subdivision"]


class BudgetLevelView(HierarchyContract):
    election_id: Identifier
    depth: int
    options: list[BudgetOptionView]


class BudgetView(HierarchyContract):
    root_id: Identifier
    currency: Currency
    minor_digits: int
    amount_minor: MinorAmount
    resolved_minor: MinorAmount
    reserved_minor: MinorAmount
    levels: list[BudgetLevelView]


def build_budget_view(
    descriptors: Iterable[BudgetDescriptor], root_id: str, limits: BudgetLimits | None = None,
) -> BudgetView:
    """Project one authorized tree without reallocating unresolved amounts.

    Callers pass descriptors for this tree only, fetched and authorized separately.
    An inaccessible or not yet synchronized child may be omitted from the view.
    """
    limits = limits or BudgetLimits()
    elections = {}
    children = {}
    node_count = 1  # Child elections subdivide existing options without adding a node.
    for record in descriptors:
        definition = record.definition
        if len(definition.options) > limits.max_options:
            raise ValueError("Election exceeds the configured option limit")
        node_count += len(definition.options)
        if node_count > limits.max_nodes:
            raise ValueError("Budget tree exceeds the configured node limit")
        if definition.id in elections:
            raise ValueError("Election IDs must be unique in a budget tree")
        elections[definition.id] = record
        if definition.parent is not None:
            key = definition.parent.election_id, definition.parent.option_id
            if key in children:
                raise ValueError("An option can fund only one child election")
            children[key] = record

    root = elections.get(root_id)
    if root is None or root.definition.parent is not None:
        raise ValueError("Budget view requires its root election")

    levels = []
    considered_elections = set()
    considered_ids = set(elections)
    resolved = 0
    reserved = 0
    pending = deque([(root, 1)])
    while pending:
        record, depth = pending.popleft()
        definition = record.definition
        if depth > limits.max_depth:
            raise ValueError("Budget tree exceeds the configured depth")
        if definition.id in considered_elections:
            raise ValueError("A budget tree cannot contain a cycle")
        considered_elections.add(definition.id)
        if record.result is None:
            reserved += definition.amount_minor

        options = []
        for option in definition.options:
            if option.id in considered_ids:
                raise ValueError("Budget option and election IDs must be unique in the tree")
            considered_ids.add(option.id)
            child = children.get((definition.id, option.id))
            amount = record.result.amounts_minor[option.id] if record.result is not None else None
            child_id = None
            if child is not None:
                validate_child(record, child.definition)
                pending.append((child, depth + 1))
                child_id = child.definition.id
                allocation_state = "subdivision" if child.result is not None else "reserved"
            elif amount is None:
                allocation_state = "unresolved"
            elif option.kind == "final":
                resolved += amount
                allocation_state = "final"
            else:
                reserved += amount
                allocation_state = "reserved"
            options.append(BudgetOptionView(option_id=option.id, amount_minor=amount,
                                            child_election_id=child_id, allocation_state=allocation_state))
        levels.append(BudgetLevelView(election_id=definition.id, depth=depth, options=options))

    if len(considered_elections) != len(elections):
        raise ValueError("Budget tree contains disconnected or invalid parent references")
    if resolved + reserved != root.definition.amount_minor:
        raise ValueError("Resolved and reserved funds must conserve the root amount")
    return BudgetView(root_id=root_id, currency=root.definition.currency,
                      minor_digits=root.definition.minor_digits, amount_minor=root.definition.amount_minor,
                      resolved_minor=resolved, reserved_minor=reserved, levels=levels)
