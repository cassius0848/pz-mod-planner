"""Offline reference harness for small Project Zomboid mod-planning examples.

Run: python pz-priority-harness.py
Fixtures are synthetic. This checks planner decisions, not game compatibility.
"""

from dataclasses import dataclass
from itertools import combinations


@dataclass(frozen=True)
class Mod:
    name: str
    tier: int = 0  # 3 high, 2 medium, 1 low, 0 unranked
    needs: tuple[str, ...] = ()
    clashes: tuple[str, ...] = ()
    features: tuple[str, ...] = ()
    builds: tuple[int, ...] = (42,)


def load_order(chosen, catalog):
    pending = list(chosen)
    ordered = []
    while pending:
        ready = next((name for name in pending
                      if set(catalog[name].needs).issubset(ordered)), None)
        if ready is None:
            return None
        ordered.append(ready)
        pending.remove(ready)
    return tuple(ordered)


def reference(mods, *, build=42, required=(), banned=(), features=(), active=()):
    """Exhaustive oracle for small fixtures, suitable for checking future solvers."""
    if len(mods) > 14:
        raise ValueError("Reference solver supports at most 14 fixture mods")
    catalog = {mod.name: mod for mod in mods}
    if len(catalog) != len(mods):
        raise ValueError("Fixture mod names must be unique")
    eligible = [m.name for m in mods if build in m.builds and m.name not in banned]
    best_score = None
    best_order = None
    for size in range(len(eligible) + 1):
        for chosen in combinations(eligible, size):
            names = set(chosen)
            if not names.issuperset(required):
                continue
            if any(names.intersection(catalog[m].clashes) for m in chosen):
                continue
            provided = {f for m in chosen for f in catalog[m].features}
            if not provided.issuperset(features):
                continue
            order = load_order(chosen, catalog)
            if order is None:
                continue
            counts = tuple(sum(catalog[m].tier == t for m in chosen)
                           for t in (3, 2, 1))
            score = (*counts, -len(names.symmetric_difference(active)))
            if best_score is None or score > best_score:
                best_score, best_order = score, order
    return best_order


def demo():
    core = Mod("Core")
    cars = Mod("Cars", needs=("Core",), features=("vehicles",))
    def pack(a, b):
        return [cars, Mod("A", a, ("Core",), ("B",), ("guns",)),
                Mod("B", b, ("Core",), features=("guns",)), core]

    wants = {"features": ("guns", "vehicles")}
    cases = [
        ("prefer A", pack(3, 1), wants, {"Core", "Cars", "A"}),
        ("prefer B", pack(1, 3), wants, {"Core", "Cars", "B"}),
        ("forced rivals", pack(3, 1), {**wants, "required": ("A", "B")}, None),
        ("ban prerequisite", pack(3, 1), {**wants, "banned": ("Core",)}, None),
        ("keep current on tie", pack(2, 2), {**wants, "active": ("B", "Cars", "Core")},
         {"Core", "Cars", "B"}),
        ("one high beats two low", [Mod("H", 3, clashes=("L1", "L2")), Mod("L1", 1),
                                     Mod("L2", 1)], {}, {"H"}),
        ("wrong game build", [Mod("Old", 3, features=("guns",), builds=(41,))],
         {"features": ("guns",)}, None),
        ("dependency cycle", [Mod("A", needs=("B",)), Mod("B", needs=("A",))],
         {"required": ("A",)}, None),
    ]
    for label, mods, rules, expected in cases:
        result = reference(mods, **rules)
        actual = set(result) if result is not None else None
        if actual != expected:
            raise AssertionError(f"{label}: expected {expected}, got {result}")
        if result is not None:
            for mod in mods:
                if mod.name in result and any(result.index(dep) >= result.index(mod.name)
                                              for dep in mod.needs):
                    raise AssertionError(f"{label}: invalid order for {mod.name}")
        print(f"PASS {label}: " + ("infeasible" if result is None else " -> ".join(result)))


if __name__ == "__main__":
    demo()
