"""Budget editor arithmetic: sibling redistribution and derived display values."""
from decimal import Decimal, ROUND_HALF_UP

from pydantic import Field, model_validator
from .models import Contract, BudgetNode, ElectionDraft, Identifier, allocation_vector


class BudgetLayout(Contract):
    tree: BudgetNode
    allocations: dict[Identifier, float] = Field(default_factory=dict)
    total: float = Field(default=100000, gt=0, le=1e12)
    target: Identifier | None = None
    value: float | None = Field(default=None, ge=0, le=100)

    @model_validator(mode="after")
    def valid(self):
        ElectionDraft(kind="budget", question="Editor", budget=self.tree)
        if (self.target is None) != (self.value is None):
            raise ValueError("Supply both a target and a value")
        return self


class ResultLayout(Contract):
    tree: BudgetNode
    percentages: dict[Identifier, float]
    amounts: dict[Identifier, float] | None = None
    total: float = Field(default=100000, gt=0, le=1e12)


def result_layout(request: ResultLayout):
    """Rebuild parent shares from aggregate leaves without changing the tally."""
    ElectionDraft(kind="budget", question="Results", budget=request.tree)
    budget = Decimal(str(request.total))
    rounded_budget = budget.quantize(Decimal(".01"), rounding=ROUND_HALF_UP)
    absolute = {}
    leaves = set()

    def collect(node):
        if node.children:
            children = [collect(child) for child in node.children]
            share = sum(child_share for child_share, _ in children)
            amount = sum(child_amount for _, child_amount in children)
        else:
            leaves.add(node.id)
            share = request.percentages.get(node.id, -1)
            if not 0 <= share <= 100:
                raise ValueError("Every result leaf needs a percentage between 0 and 100")
            if request.amounts is None:
                amount = Decimal(str(share)) * budget / 100
            else:
                amount = Decimal(str(request.amounts.get(node.id, -1)))
                if not 0 <= amount <= rounded_budget or amount != amount.quantize(Decimal(".01")):
                    raise ValueError("Every result leaf needs a nonnegative amount in whole cents")
        absolute[node.id] = {"percent": share, "amount": float(amount)}
        return share, amount

    total, total_amount = collect(request.tree)
    if set(request.percentages) != leaves or abs(total - 100) > .001:
        raise ValueError("Result leaves must match the tree and total 100%")
    if request.amounts is not None:
        if set(request.amounts) != leaves or total_amount != rounded_budget:
            raise ValueError("Result amounts must match the tree and sum to the total budget")
    allocations = {}

    def relative(node):
        parent_share = absolute[node.id]["percent"]
        for child in node.children:
            # Zero-funded branches have no implied preference distribution.
            allocations[child.id] = absolute[child.id]["percent"] / parent_share * 100 if parent_share else 0
            relative(child)

    relative(request.tree)
    return {"allocations": allocations, "absolute": absolute}


def distribute(units, weights):
    """Largest remainders keep exactly 10,000 basis points at every branch."""
    total = sum(weights)
    quotas = [units * (weight / total if total else 1 / len(weights)) for weight in weights]
    rounded = [int(q) for q in quotas]
    for index in sorted(range(len(weights)), key=lambda i: (-(quotas[i] - rounded[i]), i))[:units-sum(rounded)]:
        rounded[index] += 1
    return rounded


def layout(request: BudgetLayout):
    values = dict(request.allocations)
    parents = {}
    nodes = {}

    def collect(node):
        nodes[node.id] = node
        for child in node.children:
            parents[child.id] = node
            collect(child)
        if node.children and not request.allocations:
            for child, amount in zip(node.children, distribute(10000, [1] * len(node.children))):
                values[child.id] = amount / 100

    collect(request.tree)
    allocation_vector(request.tree, values)
    if request.target:
        if request.target not in parents:
            raise ValueError("Choose a project below the root")
        siblings = parents[request.target].children
        others = [child for child in siblings if child.id != request.target]
        target_units = round(request.value * 100) if others else 10000
        values[request.target] = target_units / 100
        if others:
            for child, units in zip(others, distribute(10000-target_units, [values[c.id] for c in others])):
                values[child.id] = units / 100
    allocation_vector(request.tree, values)
    absolute = {}

    def derive(node, share):
        absolute[node.id] = {"percent": share, "amount": share * request.total / 100}
        for child in node.children:
            derive(child, share * values[child.id] / 100)

    derive(request.tree, 100)
    return {"allocations": values, "absolute": absolute}
