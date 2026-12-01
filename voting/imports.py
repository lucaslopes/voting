"""Import definitions without importing private keys, votes, or old outcomes."""

from .models import BudgetNode, ElectionDraft


def _safe_color(value):
    if isinstance(value, str) and len(value) == 7 and value.startswith("#"):
        try:
            int(value[1:], 16)
            return value
        except ValueError:
            pass
    return None


def _legacy_budget(raw: dict):
    """Convert the former sequential-percentage tree to explicit shares."""
    count = 0
    suggestions = {}

    def convert(item, depth=0):
        nonlocal count
        count += 1
        if depth > 6 or count > 200 or not isinstance(item, dict):
            raise ValueError("Budget exceeds 200 nodes or 6 levels, or contains an invalid node")
        children = item.get("children", item.get("slices", []))
        if not isinstance(children, list):
            raise ValueError("Budget children must be a list")
        converted = [convert(child, depth + 1) for child in children]
        kwargs = {"name": item.get("name", "Imported project"), "children": [child[0] for child in converted]}
        color = _safe_color(item.get("color"))
        if color:
            kwargs["color"] = color
        node = BudgetNode(**kwargs)
        for _, child_suggestions in converted:
            suggestions.update(child_suggestions)
        if not node.children:
            return node, {}

        has_percentages = any(isinstance(child, dict) and isinstance(child.get("percentage"), (int, float))
                              for child in children)
        values = []
        remainder = 100.0
        if has_percentages:
            for child in children:
                raw_value = child.get("percentage") if isinstance(child, dict) else None
                value = float(raw_value) if isinstance(raw_value, (int, float)) and not isinstance(raw_value, bool) else 0.0
                if not 0 <= value <= 100:
                    raise ValueError("Legacy budget percentages must be between 0 and 100")
                share = remainder * value / 100.0
                values.append(share)
                remainder -= share
        else:
            values = [100.0 / len(node.children)] * len(node.children)
            remainder = 0.0
        if remainder > 0.000001:
            extra = BudgetNode(name="Unallocated remainder", color="#d9d9d9")
            node.children.append(extra)
            values.append(remainder)
        elif values:
            values[-1] += remainder
        for child, value in zip(node.children, values):
            suggestions[child.id] = round(value, 8)
        return node, suggestions

    return convert(raw)


def import_bundle(data: dict) -> dict:
    """Return a draft plus migration warnings and optional allocation suggestions."""
    if not isinstance(data, dict):
        raise ValueError("Import a JSON object")
    warnings = ["Previous votes, private keys, and published outcomes are never imported."]
    if "definition" in data:
        draft = ElectionDraft.model_validate(data["definition"])
        return {"definition": draft.model_dump(mode="json"), "suggested_allocations": {}, "warnings": warnings}
    if "kind" in data:
        draft = ElectionDraft.model_validate(data)
        return {"definition": draft.model_dump(mode="json"), "suggested_allocations": {}, "warnings": warnings}
    if "question" in data:
        draft = ElectionDraft(
            question=data["question"],
            description="Imported definition; voting starts fresh.",
            lower_label=data.get("lowerValue", data.get("leftistValue", "Strongly disagree")),
            upper_label=data.get("upperValue", data.get("rightistValue", "Strongly agree")),
        )
        warnings.append("This is a fresh rating decision; the old election's ballots and results were discarded.")
        return {"definition": draft.model_dump(mode="json"), "suggested_allocations": {}, "warnings": warnings}

    budget, suggestions = _legacy_budget(data)
    draft = ElectionDraft(
        kind="budget",
        question=f"Allocate {budget.name}",
        budget=budget,
        description="Imported project structure. Review the suggested allocations before publishing.",
    )
    warnings.append("Old sequential percentages were converted into suggested sibling shares; review them before saving.")
    return {"definition": draft.model_dump(mode="json"), "suggested_allocations": suggestions, "warnings": warnings}


def import_definition(data: dict) -> ElectionDraft:
    """Compatibility wrapper used by the original import endpoint and tests."""
    return ElectionDraft.model_validate(import_bundle(data)["definition"])
