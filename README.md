# awesome-os/cap-updater

Atomic A/B OCI-CAS capability updater and lifecycle hooks service (`io.github.awesome-os.cap-updater`) for Awesome-OS.

## Features

- **SemVer-Triplet Lockfile Diffing (`diffCapabilitiesLock`)**: Compares capability lockfiles across `abi`, `signature`, and `impl` triplet components to classify `abi-breaking`, `signature-change`, and `impl-only` updates alongside added and removed capabilities.
- **Atomic A/B Generation Planning (`planAtomicGeneration`)**: Plans slot-toggled (`A` ↔ `B`) OCI-CAS generation transactions with `blobsToFetch`, `preHooks`, `postHooks`, and `rollbackTarget`.
- **Lifecycle Hooks (`runTransactionHooks`)**: Executes pre- and post-transaction capability hooks sequentially with fail-fast abort on required hook failures.
- **Atomic Rollback (`executeRollback`)**: Restores a previous generation pointer cleanly without mutating generation history.
- **Zero External Dependencies**: Pure native Node.js `.mts` TypeScript (`erasableSyntaxOnly`).

## Usage

```bash
npm run build:prebuilt
npm test
```

## License

Apache-2.0 — Copyright 2027 AwesomeOs contributors.
