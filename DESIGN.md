# DESIGN.md — Mod Dependency & Conflict Neural Visualizer

The primary screen is the mod list and recommended load order. All canvas and telemetry specifications below apply only to the optional relationship viewer.

## 1. Visual Aesthetic & Tone

Minimalist Sci-Fi Telemetry / Organic Neural Spine, inspired by formal proof graphs and terminal HUDs. Approximately 80% full-bleed interactive canvas and 20% monospace HUD. Use one-pixel divisions. Avoid bulky rounded cards, heavy drop shadows, purple/pink glassmorphism and boxed graph nodes.

## 2. Dark Telemetry Mode

| Token | Value | Use |
|---|---|---|
| Void | `#050608` | Canvas background |
| HUD | `#0A0C10`, `#1E242E` | Surfaces and 1px borders |
| Active spine | `#FFFFFF`, `#6366F1`, `#38BDF8` | White core and additive indigo/cyan halo |
| Compatible links | `#38BDF8`, 15–35% | 0.5–1px curves |
| Conflicts and probes | `#FF3B5C`, `#F59E0B` | Declared conflicts, file collisions and probe joints |
| Dormant | `#2A3241`, 20% | Unloaded mods |
| Type | `#E2E8F0`, `#64748B` | Primary text and metadata |

Optional Swiss hard-science light mode uses `#F4F4F2`, `#111111` at 20–80%, and `#E11D48`. The initial implementation targets dark mode.

## 3. Typography

Use JetBrains Mono, Fira Code or IBM Plex Mono throughout. Set uppercase micro-headers at 10–11px with 0.08em tracking and numeric readouts at 18–24px. Use native HTML for crisp HUD text, file paths, counters and graph labels.

## 4. Graph Language

Render mods as glowing points or thin concentric rings, radius 2–5px by degree. Use smooth quadratic curves with subtle directional pulses for compatible relations. Use dashed tension arcs for conflicts with a midpoint file-count badge such as `[3 FILES]`. Run thin leader lines to alternating graph margins for important mod names. Resolve overlapping labels in screen space.

## 5. Layout

```
36px    breadcrumb / totals / active spine / valid combos / conflicts
        full-bleed Canvas stage        | 280px collapsible inspector
        probe labels / X-ray / pan and zoom
120px   dependency log | mod matrix | loadout coverage
```

Clicking a mod or conflict edge opens the right drawer. Display exact scanned paths in a diff-style list and show evidence-appropriate OVERRIDE, LOCKED and COMPATIBLE badges. Adapt the layout to small screens while keeping controls reachable.

## 6. Interaction & Focus

Keep ambient glow low. Hovering or selecting a mod draws a 1px frame around its label, dims unrelated nodes to 8% and emphasizes direct relations. Conflict X-ray isolates conflict clusters and removes compatible paths. Provide smooth pan, zoom and reset with keyboard equivalents and reduced-motion support.

## Rendering and evidence

Use HTML5 Canvas 2D with `globalCompositeOperation = 'lighter'` for the graph, with plain HTML and compiled Tailwind CSS for HUD and labels. Non-interactive overlays pass pointer events through to the canvas. The white spine represents the order of a feasible solver result. Cyan links represent recorded dependency or ordering evidence. File overlap is a potential override. Count actual observed feasible combinations, and label rule coverage separately from in-game compatibility.


## Reference composition

Use the central organic vertical trunk, thin lateral branches and margin labels from the supplied proof-graph reference. The other references inform the fine probe outline, localized highlighting, dot matrix and compact terminal telemetry. Keep the dark telemetry color system. Use scanned or explicitly fictional sample data for every visible relation.
