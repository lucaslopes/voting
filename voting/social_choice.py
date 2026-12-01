"""Schulze strongest-path election over complete weak-order score ballots."""


def schulze(candidates, ballots):
    names = sorted(candidates)
    pairwise = {a: {b: sum(row[a] > row[b] for row in ballots) for b in names} for a in names}
    paths = {a: {b: (pairwise[a][b] if a != b and pairwise[a][b] > pairwise[b][a] else 0)
                 for b in names} for a in names}
    for middle in names:
        for source in names:
            if source == middle:
                continue
            for target in names:
                if target not in (source, middle):
                    paths[source][target] = max(paths[source][target], min(paths[source][middle], paths[middle][target]))
    winners = [a for a in names if all(a == b or paths[a][b] >= paths[b][a] for b in names)]
    return {"winner": winners[0], "ties": winners, "pairwise": pairwise, "strongest_paths": paths,
            "tie_break": "Lexicographic allocation ID among Schulze co-winners"}
