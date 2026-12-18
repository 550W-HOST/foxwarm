# Working on Foxwarm

**Read the relevant [Code Index](docs/code-index/overview.md) entry before searching or editing source.** It explains which behavior is intentional, why it matters, and where to find the implementation and tests.

If you know a feature, symbol, or filename, search the index first. For example:

```sh
git grep -il 'ChatComposer.tsx' -- docs/code-index/
```

Start with the narrowest matching entry: `behaviors/` for what users and Agents observe, `threads/` for end-to-end flows, `modules/` for subsystem boundaries, or `units/` for specific files and symbols. If you're new to the area, start with the overview.

Follow the relevant links, then trace the actual callers and tests. If the implementation conflicts with a documented decision, flag the discrepancy before changing the contract.

When behavior, ownership, or entry points change, update the affected index entries and run `npm run quality:code-index`. See the [development guide](docs/development.md) and [testing guide](docs/testing.md) for build and test commands.
