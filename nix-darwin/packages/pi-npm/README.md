# pi npm packages

The npm packages that pi loads as extensions, built as one derivation
(`default.nix`) from `package.json` and `package-lock.json`. The derivation is
`packages.<system>.pi-npm-packages`; package `<name>` is at
`<derivation>/node_modules/<name>`. `programs.pi-extensions.packages.fromNix`
(`parts/pi.nix`) switches the pi aspect from installing them at activation to
these store paths.

- `package.json` pins every package to an exact version. `package-lock.json`
  pins the whole tree, with a hash per tarball; `importNpmLock` fetches from it,
  so no hash lives in Nix.
- `.npmrc` sets `legacy-peer-deps`. The packages declare conflicting ranges of
  pi's SDK as peers; pi provides the SDK, npm must not install it. The
  derivation links the SDK packages from the pi package that the pi aspect builds
  with Node into `node_modules/@earendil-works` (pi-subagents imports them from
  disk).
- `@narumitw/pi-caffeinate` is built on macOS only. A container has neither
  macOS caffeinate nor systemd-inhibit or D-Bus, so Linux builds prune it and
  the dependencies only it needs.
- Install scripts: only `pi-rtk-optimizer` (a postinstall that acts only inside
  `~/.pi/agent/extensions`) and `tree-sitter-bash` (`node-gyp-build`, which uses
  the prebuilt binary for the platform) have one; both are in `allowScripts`.
  `@ast-grep/lang-bash` (from `@xynogen/pix-optimizer`) has a postinstall too,
  but it builds a parser only when no prebuild exists; the package ships one for
  macOS and Linux on arm64, so it is not in `allowScripts`. `esbuild`,
  `protobufjs` and `@google/genai`, which the activation step
  `piExtensions` also allows, are not in this tree; they belong to pi's own
  package.

## Bump the pins

1. Edit the versions in `package.json`. `npm view <name> version` shows the
   latest of one package.
2. Regenerate the lockfile (network access to the npm registry):

   ```sh
   cd nix-darwin/packages/pi-npm
   nix shell nixpkgs#nodejs -c npm install --package-lock-only --ignore-scripts
   ```

3. Stage the changed files (flakes ignore untracked files), then build and test
   from `nix-darwin/`:

   ```sh
   nix build .#packages.aarch64-darwin.pi-npm-packages
   nix build .#checks.aarch64-darwin.pi-npm-imports   # imports every extension entry point
   nix eval .#packages.aarch64-linux.pi-npm-packages.drvPath
   nix eval .#checks.aarch64-linux.pi-sandbox.drvPath
   ```

   `pi-npm-imports` runs node over each package's entry point; pi is not run.
   The Linux build needs an aarch64-linux builder; on a Mac it is evaluated only.
4. A new package: add it to `package.json` and to `npmSpecs` in `parts/pi.nix`
   (the Mac installs from that list), and to `check-imports.mjs` through
   `package.json`, which it reads. If `npm install-scripts ls` lists it, review
   the script and add the name to `allowScripts`. If it ships a prebuilt native
   binary, check the ELF for the Linux platform (`readelf -d`).
5. A bump of the pi package (the `llm-agents` flake input) needs no change here:
   the SDK is linked from whatever pi the aspect builds.

The Macs keep installing the latest versions from npm at every switch, so a
bump here moves only consumers that set `packages.fromNix`.
