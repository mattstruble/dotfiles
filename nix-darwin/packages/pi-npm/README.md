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

## Local patches

Four patches change `@dreki-gg/pi-lsp` (all under `patches/`). The fix stays in
dotfiles (no fork, no upstream change). `default.nix` applies all in
`postInstall` with `patch --fuzz=0 -p1`, which fails the build when a file no
longer matches exactly. They are separate files because they touch different
files for different reasons, so a pin bump can drop or regenerate one alone.

- `dreki-pi-lsp-workspace-configuration.patch` changes `extensions/lsp/client.ts`.
  The package answers every server request with `null`; `ty` asks for
  `workspace/configuration` and then waits for an array until the 30 s request
  timeout, so every LSP call hangs. The patch answers that request with one
  `null` per requested item.
- `dreki-pi-lsp-no-project-config.patch` changes `extensions/lsp/config.ts`,
  `extensions/lsp/effects/command.ts`, `extensions/lsp/index.ts` and the
  package `README.md`. The package merged the repo-controlled
  `<cwd>/.pi/lsp.json` (servers, `command`, `env`, `lsp: false`) over the global
  config at session start, then checked each command with
  `execSync("which <command>")` through a shell and, when that failed, with
  `execSync("npx --yes <command> --version")`, launching the server through
  `npx`. A worktree with a `.pi/lsp.json` could run arbitrary shell or a registry
  package outside the permission system, in every child. The patch reads only
  `~/.pi/agent/extensions/lsp/config.json`, checks with
  `execFileSync("which", [command])` (no shell) and has no `npx` fallback. A
  command not on PATH makes the server unavailable: lsp does not work, nothing
  runs. The doc comment, the `/lsp` "no servers" hint and the package README name
  only the global config and say a project `.pi/lsp.json` is ignored on purpose.
- `dreki-pi-lsp-source-lines.patch` changes `extensions/lsp/formatting.ts`,
  `extensions/lsp/tools.ts` and `extensions/lsp/tools/programs.ts`. The package returned bare `path:line:col`
  locations, so a model needed a follow-up read per hit (15.2 reads per rename
  against 3.2 with context lines). Definition, references, implementation,
  call hierarchy and workspace symbol results now append the trimmed source
  line (`path:line:col  <code>`), read from disk, at most 160 characters and
  only for the locations already listed; an unreadable file keeps the bare
  location. The read is gated: `lsp` `execute` takes the session id from the
  context pi passes it and looks up a function `(absolutePath) => boolean` in
  a process-wide map on `globalThis` (`Symbol.for("dotfiles:lsp-source-read-check")`,
  session id to function), which the `lsp-access` extension registers with the
  `path_read` and `external_directory_read` verdict `read` gets and removes at
  `session_shutdown`. A location gets its line only when the function exists
  and allows the path; with none registered no line is attached, and a denied
  file is never read. The same patch rewords `promptGuidelines`: the old line told models
  to use `rg` because it is "faster and needs no server"; the new one names
  lsp for the definition, references, callers and type of a known symbol and
  `rg` for text, comments, config and file discovery. One patch, because the
  two changes share one purpose (models pick lsp and need no follow-up read)
  and one reason to regenerate. The `pi-lsp-ty` check asserts both, and the
  three read-check cases (none, allowing, denying).
- `dreki-pi-lsp-retry-content-modified.patch` changes `extensions/lsp/protocol.ts`.
  `ty` answers requests with JSON-RPC error -32801 (ContentModified) while it
  still loads the project, so the first `hover` and `findReferences` after
  start failed twice before the third succeeded; the package retried only empty
  results. `LspConnection.sendRequest` now keeps the error `code` and retries a
  request answered -32801 or -32802 (ServerCancelled) twice, after 300 ms and
  after 1 s; other errors surface at once. It covers every operation. The
  `pi-lsp-retry` check runs the client against a fake stdio server that answers
  -32801 and -32802 twice then a result, and -32603 which is not retried.

One patch changes `@quintinshaw/pi-dynamic-workflows` (3.17.0):

- `dynamic-workflows-allowlist-tools.patch` changes `dist/agent.js` (`src/` is
  not loaded). A workflow child got `createCodingTools` (read, bash, edit,
  write) and the allowlist filtered only those, so `grep`, `find` and `ls` in an
  agent file's `tools:` line were never created; the exclusion of core and
  extension tools off the list ran only with `builtin:codemode`, so pi's own
  `edit`/`write` and extension tools such as `lsp` reached every child,
  reviewers and auditors included. The patch creates pi's `grep`, `find` and
  `ls` (bound to the child's cwd) when the allowlist names them, and with an
  allowlist excludes every core and extension tool off the list (system tools,
  such as the store tools and `structured_output`, stay). An agent without a
  `tools:` line and `disallowedTools` behave as before. The `pi-workflows-tools`
  check drives the real `WorkflowAgent` with a fake session factory and fake
  extension tools `lsp` and `other`, and fails without the patch.
- The Macs list `~/.pi/agent/vendor/pi-dynamic-workflows` in `npmSpecs` the same
  way as pi-lsp below; `npm:@quintinshaw/pi-dynamic-workflows` is in
  `retiredSpecs`.

- Every session loads the patched copy. The Macs list the stable path
  `~/.pi/agent/vendor/pi-lsp` in `npmSpecs` (`parts/pi.nix`), a `home.file` link
  to `<derivation>/node_modules/@dreki-gg/pi-lsp`, so `settings.json` does not
  change with the store path. `~/.pi/agent/vendor/node_modules` links to the
  derivation's `node_modules` so the package's dependencies resolve (the loader
  does not follow the link). `npm:@dreki-gg/pi-lsp` is in `retiredSpecs`, so a
  switch drops the registry entry. With `packages.fromNix` the settings entry is
  the store path.
- `checks.<system>.pi-lsp-ty` loads the patched client with jiti and runs
  `ty server` on a two-file project; hover on a cross-module call must return the
  function signature within 10 s. It fails without the workspace-configuration
  patch.
- `checks.<system>.pi-lsp-no-shell` loads the patched `config.ts` with jiti, with
  `HOME` set to a temp dir holding the global config and a fake `npx` first on
  PATH. A project `.pi/lsp.json` with `sh -c` and `x;touch` commands, an override
  of a global server and `lsp: false` must change nothing and create no marker; a
  global server off PATH must resolve to unavailable without running the fake
  `npx`; `ty` on PATH must still resolve. It fails without the no-project-config
  patch.

After a pin bump of `@dreki-gg/pi-lsp`, the build fails with a rejected hunk
when upstream changed a patched file (for `client.ts`, `createConnection()`):

1. Unpack the new version: `npm pack @dreki-gg/pi-lsp@<version>`.
2. In its `extensions/lsp/client.ts`, make `conn.setServerRequestHandler` answer
   `workspace/configuration` with `items.map(() => null)` and everything else
   with `null`. If upstream already does, delete the patch and its name in the
   `for` loop in `default.nix`. For the no-project-config patch, check the
   same two properties in `config.ts` and `effects/command.ts` (global config
   only; no shell, no `npx`).
3. Regenerate the patch (`diff -u` with `a/` and `b/` prefixes, paths relative to
   the package root), replace the file in `patches/`, and run the
   `pi-npm-packages` build, `pi-lsp-ty`, `pi-lsp-no-shell` and `pi-npm-imports`
   (see below).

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
   nix build .#checks.aarch64-darwin.pi-lsp-ty         # the pi-lsp patch still fixes ty
   nix build .#checks.aarch64-darwin.pi-lsp-no-shell   # pi-lsp ignores project config, runs no shell/npx
   nix build .#checks.aarch64-darwin.pi-workflows-tools # a workflow child gets exactly its listed tools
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
