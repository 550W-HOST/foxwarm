# Agent Skill Creator (Foxwarm bundled adaptation)

This bundled skill adapts the upstream [Agent Skill Creator](https://github.com/FrancyJGLisboa/agent-skill-creator) project for Foxwarm.

## Attribution

- Upstream project: `https://github.com/FrancyJGLisboa/agent-skill-creator`
- Upstream commit vendored/adapted: `f8ebbf6fe9262b716b02790fcd75f9922c3c048b`
- Upstream version: `6.0.0`
- License: MIT; see `LICENSE`.

The Foxwarm `SKILL.md` entry point was rewritten to fit Foxwarm's SKILL.md-first loader and tool terminology. Companion references and helper scripts are adapted from upstream and kept as explicit files linked from `SKILL.md`.

## Foxwarm notes

- Load the skill with `ctl skill load agent-skill-creator` to read the Foxwarm entry point.
- Read `references/` files explicitly when deeper upstream methodology is needed.
- Helper scripts live under `scripts/` and should be run by path from this skill directory.
- Do not assume upstream platform installer behavior is the right action for a Foxwarm deployment; prefer generating Foxwarm-compatible skills under the user's chosen workspace.

## Included upstream materials

The tracked contents of this skill directory are the bundled materials. They
currently include:

- Core reference docs under `references/`.
- Helper scripts under `scripts/`.
- Artifact templates and examples referenced by the methodology.
- The upstream README, changelog, license, and citation.

Upstream development plans, contributor and launch materials, demo assets,
and repository automation are kept upstream. Use the pinned commit above to
find the complete upstream tree.
