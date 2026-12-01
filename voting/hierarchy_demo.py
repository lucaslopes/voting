"""Synthetic budgets visible only in the isolated demonstration workspace."""

from .hierarchy import BudgetDefinition, BudgetDescriptor, BudgetTally, ParentAllocation, build_result, definition_revision, result_digest


def demo_records():
    """Create a published chain, a retained branch and an independent open ballot."""
    organizer = "demo@example.org"
    chain = (
        ("Orçamento da cidade", "Espaços públicos", "Cultura e educação", "Transporte"),
        ("Espaços públicos", "Parques", "Praças"),
        ("Parques", "Parque do Rio", "Parque da Colina"),
        ("Parque do Rio", "Áreas de lazer", "Trilhas"),
        ("Áreas de lazer", "Área infantil", "Quadras"),
        ("Área infantil", "Brinquedos", "Jardim"),
    )

    def record(number, labels, amount, opens, closes, previous=None, index=0, state="published", kinds=None):
        parent = None
        if previous:
            parent = ParentAllocation(
                election_id=previous.definition.id, option_id=previous.definition.options[index].id,
                revision=previous.revision, result_digest=result_digest(previous.result),
            )
        kinds = kinds or ("final", "final")
        definition = BudgetDefinition.model_validate({
            "id": f"{number:032x}", "organizer": organizer, "title": labels[0],
            "context": "Orçamento fictício para conhecer como cada fatia vira uma nova decisão.",
            "topic": "Planejamento urbano", "region": "Brasil", "locale": "pt-BR", "currency": "BRL",
            "amount_minor": amount, "opens_at": opens, "closes_at": closes, "parent": parent,
            "eligibility": {"mode": "network", "description": "Datasites da rede de demonstração."},
            "options": [
                {"id": f"{number * 100 + index + 1000:032x}", "title": label, "kind": kinds[index]}
                for index, label in enumerate(labels[1:])
            ],
        })
        result = None
        if state == "published":
            weights = (30_000, 15_000, 5_000) if len(definition.options) == 3 else (30_000, 20_000)
            tally = BudgetTally(vote_count=5, sums_bp=dict(zip(definition.option_ids, weights, strict=True)),
                                manifest_digest=f"{number:064x}")
            result = build_result(definition, tally, closed_at=closes)
        return BudgetDescriptor(definition=definition, revision=definition_revision(definition), state=state,
                                closed_at=closes if state in {"published", "withheld"} else None, result=result)

    previous, amount = None, 12_000_000
    for index, labels in enumerate(chain):
        kinds = ("subbudget" if index < len(chain) - 1 else "final", "subbudget" if index == 1 else "final")
        if index == 0:
            kinds += ("subbudget",)
        sample = record(
            index + 1, labels, amount, f"2024-04-{2 * index + 1:02}T00:00:00Z",
            f"2024-04-{2 * index + 2:02}T00:00:00Z", previous=previous, kinds=kinds,
        )
        yield index + 1, sample
        if index == 1:
            yield 3, record(
                20, ("Praças", "Paisagismo", "Iluminação"), sample.result.amounts_minor[sample.definition.option_ids[1]],
                "2024-04-05T00:00:00Z", "2024-04-06T00:00:00Z", previous=sample, index=1, state="withheld",
            )
        previous = sample
        amount = sample.result.amounts_minor[sample.definition.option_ids[0]]
    yield 1, record(
        21, ("Verba da biblioteca", "Acervo", "Atividades"), 1_000_503,
        "2024-05-01T00:00:00Z", "2030-05-02T00:00:00Z", state="open",
    )
