"""Canonical contracts. All authoritative validation lives in Python."""

from datetime import datetime
from typing import Annotated, Literal
from uuid import uuid4

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, model_validator

Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=500)]
Identifier = Annotated[str, StringConstraints(pattern=r"^[a-f0-9]{32}$")]
Revision = Annotated[str, StringConstraints(strict=True, pattern=r"^[a-f0-9]{64}$")]
DatasiteIdentity = Annotated[str, StringConstraints(min_length=3, max_length=254, pattern=r"^[^/\\]+@[^/\\]+$")]
PublicKey = Annotated[str, StringConstraints(strict=True, min_length=100, max_length=1300, pattern=r"^[0-9]+$")]
BallotIdentifier = Annotated[Identifier, Field(strict=True)]
BallotSequence = Annotated[int, Field(strict=True, ge=1, le=2**53 - 1)]
BallotChoice = Annotated[str, StringConstraints(strict=True, pattern=r"^(?:[a-f0-9]{32}|score)$")]
Ciphertext = Annotated[str, StringConstraints(strict=True, min_length=1, max_length=2500, pattern=r"^[0-9]+$")]
BallotCiphertexts = Annotated[dict[BallotChoice, Ciphertext], Field(strict=True, min_length=1, max_length=200)]
BallotReceiptStatus = Literal["received", "counted", "not_counted", "rejected", "superseded"]
BallotReceiptReason = Literal[
    "stale_revision", "invalid_ballot", "conflict", "closed", "missing_election", "superseded", "below_threshold"
]


class Contract(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class BudgetNode(Contract):
    id: Identifier = Field(default_factory=lambda: uuid4().hex)
    name: Text
    # Optional presentation metadata retained when importing older budget trees.
    # Allocation semantics continue to be defined only by the tree and ballot.
    color: Annotated[str | None, StringConstraints(pattern=r"^#[0-9a-fA-F]{6}$")] = None
    children: list["BudgetNode"] = Field(default_factory=list, max_length=50)


class ElectionDraft(Contract):
    kind: Literal["rating", "budget"] = "rating"
    question: Text
    description: str = Field(default="", max_length=3000)
    lower_label: Text = "Strongly disagree"
    upper_label: Text = "Strongly agree"
    budget: BudgetNode | None = None
    total_budget: float = Field(default=100000.0, gt=0, le=1e12)
    currency: Annotated[str, StringConstraints(pattern=r"^[A-Z]{3}$")] = "USD"

    @model_validator(mode="after")
    def validate_tree(self):
        if self.kind == "rating":
            if self.budget is not None:
                raise ValueError("A rating election cannot contain a budget tree")
            return self
        if self.budget is None or not self.budget.children:
            raise ValueError("A budget needs at least one project")
        seen = set()

        def visit(node, depth):
            if depth > 6 or len(seen) >= 200:
                raise ValueError("Budget supports at most 200 nodes and 6 levels")
            if node.id in seen:
                raise ValueError("Budget node IDs must be unique")
            seen.add(node.id)
            for child in node.children:
                visit(child, depth + 1)

        visit(self.budget, 0)
        return self


class Vote(Contract):
    score: int | None = Field(default=None, ge=0, le=100, strict=True)
    allocations: dict[Identifier, Annotated[float, Field(strict=True, ge=0, le=100)]] | None = Field(
        default=None, max_length=199,
    )


class BallotRequest(Contract):
    """An encrypted submission whose sender is derived from its authenticated datasite."""

    request_id: BallotIdentifier
    election_id: BallotIdentifier
    revision: Revision
    public_key: PublicKey
    sequence: BallotSequence
    ciphertexts: BallotCiphertexts


class BallotReceipt(Contract):
    """A private acknowledgement that carries only the submitting voter's status."""

    request_id: BallotIdentifier
    election_id: BallotIdentifier
    revision: Revision
    sequence: BallotSequence
    status: BallotReceiptStatus
    reason: BallotReceiptReason | None = None


class RatingResult(Contract):
    average: float = Field(ge=0, le=100)


class BudgetResult(Contract):
    percentages: dict[Identifier, float]
    amounts: dict[Identifier, float]


ElectionResult = RatingResult | BudgetResult


class PublishedResult(Contract):
    """The aggregate released once when a closed election meets the threshold."""

    id: Identifier
    creator: DatasiteIdentity
    revision: Revision
    closed_at: datetime
    votes_counted: int = Field(strict=True, ge=3, le=1000000)
    result: ElectionResult


class PublishedElection(Contract):
    id: Identifier
    creator: DatasiteIdentity
    definition: ElectionDraft
    revision: Revision
    created_at: datetime
    closed_at: datetime | None
    status: Literal["open", "closed"]
    public_key: PublicKey
    result: ElectionResult | None
    votes_counted: int = Field(ge=0, le=1000000)
    result_status: Literal["published", "withheld"] | None = None

    @model_validator(mode="after")
    def valid_result(self):
        if (self.status == "closed") != (self.closed_at is not None):
            raise ValueError("The closure timestamp must match the election state")
        if self.result_status is not None and self.status != "closed":
            raise ValueError("Only closed elections may have a result status")
        if self.result_status == "withheld" and self.result is not None:
            raise ValueError("A withheld election cannot have a public result")
        if self.result is None:
            return self
        if self.status != "closed" or self.votes_counted < 3:
            raise ValueError("Results are only released after closure with three participants")
        if self.definition.kind == "rating":
            if not isinstance(self.result, RatingResult):
                raise ValueError("Invalid rating result")
        else:
            if not isinstance(self.result, BudgetResult):
                raise ValueError("Invalid budget result")
            def leaves(node):
                return {node.id} if not node.children else set().union(*(leaves(c) for c in node.children))
            ids = leaves(self.definition.budget)
            if set(self.result.percentages) != ids or set(self.result.amounts) != ids:
                raise ValueError("Result project IDs differ from definition")
            if any(not 0 <= value <= 100 for value in self.result.percentages.values()):
                raise ValueError("Invalid result percentages")
            if abs(sum(self.result.percentages.values()) - 100) > .001:
                raise ValueError("Result percentages must total 100")
        return self


class ElectionBackup(Contract):
    """Owner-only export containing the decryption material for recovery."""

    id: Identifier
    creator: DatasiteIdentity
    definition: ElectionDraft
    revision: Revision
    created_at: datetime
    closed_at: datetime | None
    status: Literal["open", "closed"]
    public_key: PublicKey
    private_key: dict[str, str]
    result: ElectionResult | None
    votes_counted: int = Field(ge=0, le=1000000)

    @model_validator(mode="after")
    def matches_public_contract(self):
        public = self.model_dump(exclude={"private_key"})
        PublishedElection.model_validate(public)
        if set(self.private_key) != {"p", "q"} or any(not value.isdigit() for value in self.private_key.values()):
            raise ValueError("Backup private key is invalid")
        return self


def allocation_vector(tree: BudgetNode, allocations: dict[str, float]) -> dict[str, float]:
    """Validate percentages of each parent and derive absolute leaf percentages.

    IDs, rather than project names, prevent collisions between equally named nodes.
    Siblings sum to 100; their ordering never changes allocation semantics.
    """
    expected = set()
    result = {}

    def visit(node, weight):
        if not node.children:
            result[node.id] = weight
            return
        values = []
        for child in node.children:
            expected.add(child.id)
            value = allocations.get(child.id)
            if isinstance(value, bool) or not isinstance(value, (int, float)) or not 0 <= value <= 100:
                raise ValueError("Every project needs a finite percentage between 0 and 100")
            values.append(value)
        if abs(sum(values) - 100) > 0.000001:
            raise ValueError(f"Allocations within {node.name} must sum to 100%")
        for child, value in zip(node.children, values):
            visit(child, weight * value / 100)

    visit(tree, 100)
    if set(allocations) != expected:
        raise ValueError("Allocations must match the election's project IDs exactly")
    return result
