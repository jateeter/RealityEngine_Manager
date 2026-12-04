# The Universe view

RealityEngine_Manager#393. **Universe**, the first button in the view switcher, shows the whole universe at once: every instance the instance registry holds, voters and followers, side by side, and the universe's shared services. It is read only, so nothing here drives an engine.

## What it shows

- **Engine cards.** There is one card per instance, with:
  - its status and role;
  - the RE's step and Lamport clock;
  - its machine count, with its largest categories;
  - its active and just-matched events;
  - the PE's step, how many input-space cells are set out of its dimension, and its sources.

  A tick on a card puts that engine in the comparison below. Every running engine is ticked until you choose. A stopped instance is listed but cannot be ticked.
- **Corpus.** Each compared engine's machine corpus as loaded, one row per machine name. An instance can give the same corpus machine its own id, so rows match by name.
  - The row shows the machine's input and output regions.
  - Under each engine it shows ✓ with that machine's active events, and ★ when some were just matched.
  - A machine that one engine lacks, or holds at another region, is marked in amber, and you can show only those rows.
  - In a deployment, engines commonly carry different corpora, so a difference is shown, never judged.
- **Input space.** Each PE's assembled input space as a strip.
  - A lit bar is a set cell, binned to the strip's width; its height is the value.
  - The PE's source regions are drawn beneath it, dim when the source is inactive.
  - With two or more engines compared, amber marks the cells where their values differ.
  - Hovering names the cells, how many are set and the sources there.
- **Reality events.** Each RE's just-matched events, its active events by machine, and its latest ISRE history entries.
- **localAI.** The localAI panel (`docs/LOCALAI_PANEL.md`), which moved here from the Perception view because localAI is per universe, not per engine.

The cards refresh every 5 s, as do the input space and reality events while their tab is open. Untick **live** to hold the picture still.

## Routes

The Visualizer backend's routes are in `visualizer/backend/src/universe/`. Each reads the engines' own routes over lane TLS.

| Route | Reads |
|---|---|
| `GET /api/universe` | Per instance: `GET /api/machines`, `/api/engine/active` and `/api/engine/clock` on the RE, and `GET /api/state` on the PE. An instance whose status is not `running` is not called. A failed read is named in `errors`, and the rest is still shown. |
| `GET /api/universe/:id/machines` | The RE's `/api/machines` and `/api/engine/active`. Returns each machine's regions, sequences, and active and just-matched events. |
| `GET /api/universe/:id/perception` | The PE's `/api/state`, as its set cells (at most 20,000; `set` is always the exact count) and its sources. The RE's `/api/engine/active` and the last 25 entries of `/api/engine/isre-history`. |

## Tests

- Backend: `src/__tests__/universe.test.ts`.
- Frontend: `src/universe/__tests__/UniverseView.test.tsx` and the `ViewNav` test.
- Live: `e2e/universe-view.spec.ts`, which checks the summary and the input space against each engine's own routes and walks the three tabs.
