# Contributing to Amalgative Server

Amalgative Server is licensed under the **Apache License 2.0**. By submitting a pull request, you agree that your contributions are licensed under Apache-2.0 (see [LICENSE](LICENSE) and [NOTICE](NOTICE)).

## Prerequisites

- **Node.js `>=22.6`** (Node 24 LTS recommended)
- No native build toolchain is required (`node:sqlite` and `node:crypto` are built in)

## Local Setup & Checks

```bash
npm install
npm run typecheck
npm test
```

If you have sibling checkouts (`Amalgative Redline`, `Amalgative Draft`, `Amalgative Sequence`) beside this folder, `packages/protocol/test/vendorDrift.test.ts` automatically verifies protocol alignment across all clients.

### Admin Console & Release Snapshot Checks

If Playwright is installed outside the repo (e.g. `npm i playwright --prefix ~/.cache/pw`):

```bash
PW_MODULES=~/.cache/pw/node_modules node tools/admin-probe.mjs --prove
```

Before opening a PR that adds top-level files or touches environment/snapshot rules, run the clean-room snapshot verifier:

```bash
node tools/publicSnapshot.mjs HEAD
```

Register any new top-level files in [tools/publicSnapshot.json](tools/publicSnapshot.json). Never commit real credentials, local `/home/...` paths, license gates, or AI attribution trailers.
