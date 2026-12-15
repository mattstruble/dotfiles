# Home-manager modules

The dotfiles flake exports the pi coding agent as a home-manager module, `homeModules.pi`. The Macs import it from their shared `home.nix`. A NixOS or home-manager flake that is not the Macs (a homelab configuration, an agent sandbox image) imports the same module and sets the options below, with no edits to dotfiles and no `extraSpecialArgs`. This document is the runbook for that consumer, followed by the rules for reviewing agent work that comes back to the Macs.

The module is a dendritic aspect, `flake.modules.homeManager.pi`, defined in `nix-darwin/parts/pi.nix`. It closes over the flake's own inputs, so it takes no `inputs`, host name or user name argument. `homeModules.pi` is an alias of the same module (`nix-darwin/parts/home-modules.nix`).

## Add the flake input

The flake lives in the `nix-darwin/` subdirectory of the repository, so the URL carries `dir=`:

```nix
dotfiles = {
  url = "github:mattstruble/dotfiles?dir=nix-darwin";
  inputs.nixpkgs.follows = "nixpkgs";
  inputs.home-manager.follows = "home-manager";
  # Only if the consumer has sops-nix:
  # inputs.sops-nix.follows = "sops-nix";
};
```

The URL changes if `flake.nix` moves to the repository root: drop `?dir=nix-darwin` then. Leave `llm-agents` without a `follows`: its binary cache (cache.numtide.com) holds builds for the nixpkgs revision that llm-agents pins, and following the consumer's nixpkgs would make pi build from source.

The `follows` for `nixpkgs` and `home-manager` give the module the consumer's package set and one copy of home-manager. The `sops-nix` follows only keeps a second copy of sops-nix out of the consumer's lock file; the module never imports sops-nix and evaluation never fetches it.

The flake declares the systems `aarch64-darwin` and `aarch64-linux`. `packages.<system>.pi-source`, `packages.<system>.pi-npm-packages` and the checks exist for those two only. The evaluation below ran on `aarch64-linux`.

### Inputs a consumer fetches

Nix fetches a flake input when evaluation first touches it. A consumer that imports `homeModules.pi`, sets `programs.dotfiles.path` to `pi-source` and forces `home.activationPackage.drvPath` (the sandbox example below, measured with a scratch consumer flake on a cold store, nothing built) fetches:

| Input | Why |
| --- | --- |
| the consumer's `nixpkgs` and `home-manager` | the module system and the package set |
| `dotfiles` | the module and `pi-source` |
| `ai-agents` | the `programs.ai-agents` module that the pi aspect imports |
| `beads` | bd |
| `llm-agents`, with its own `nixpkgs`, `flake-parts`, `treefmt-nix`, `bun2nix` and `systems` | pi; its nixpkgs is a second copy because llm-agents has no `follows` |
| `skills-mattstruble` | the skills the module installs |
| `ponytail` | linked into `~/.local/share/ponytail` |
| `flake-parts`, `import-tree` | dotfiles' own flake structure |

Evaluating the `llm-agents` package set also fetches one upstream source (autolith) that llm-agents itself references. The inputs `darwin`, `determinate`, `agent-sandbox`, `obsidian-extensions`, `zen-browser`, `sops-nix`, `rtk` and `ebook-mcp` stay in the lock file but were not fetched. A command that copies every input (`nix flake archive`, `nix flake prefetch-inputs`) fetches them too, so a consumer that needs to stay offline after the first fetch should not run one of those against this input.

## Consumer requirements

| Requirement | Detail |
| --- | --- |
| nixpkgs | `nixpkgs-unstable`. The module takes `pkgs.rtk`, `pkgs.mcp-nixos`, the language servers and `ast-grep` from the consumer's nixpkgs. |
| home-manager | master. |
| unfree packages | `config.allowUnfree = true` on the `pkgs` that `homeManagerConfiguration` receives. |
| `home.stateVersion`, `home.username`, `home.homeDirectory` | Set by the consumer; the module sets none of them. |
| sops-nix | Optional. The module reads no secrets and never imports sops-nix. Credentials are file paths or environment-variable names that the consumer provides by any means. |
| fetching | Without git submodules. Host directories under `hosts/` are submodules that the module does not use; a GitHub fetch or `git+file` without `?submodules=1` omits them. |
| `programs.ai-agents` | Imported by the module. A consumer must not import `ai-agents.homeManagerModules.default` as well. |

## What the module contains

The module sets up the pi agent for one user: pi settings, the extension links, pi packages, skills and skill profiles, subagents, workflows, the MCP servers for pi, the beads client (the `~/.local/bin/bd` wrapper and `bd_store`), the memory and knowledge-base client configs, the decider and skill-router configs, rtk, and the activation steps that merge settings and install the permission policy.

It leaves out the Mac services (the beads server launchd agent, kev-server, the wiki sync, the memory-eval jobs), the Podman `agent-sandbox` wrapper (a nested sandbox does not work inside a pod), Rex (`modules/rex.nix`, its own module), and opencode. It does not start a beads Dolt server: the consumer's entrypoint runs `dolt sql-server` with `config.services.beads-dolt.serverArgs`, and activation only creates the data directory and writes the port file.

The module needs pi's runtime tools on `PATH`. [Runtime tools](#runtime-tools) lists who provides each one.

It registers no model provider. The consumer writes `~/.pi/agent/models.json` (`home.file`) and may set `programs.ai-agents.pi.modelMap` for the role models of subagents.

## Options a consumer sets

Every option below is declared in `nix-darwin/parts/pi.nix` unless the table says otherwise. The defaults keep the Mac behavior, so a composition with no settings evaluates (`checks.aarch64-linux.pi-defaults`). The sandbox column is the value in the reference composition below; hosts such as `memory-gateway.invalid` are placeholders that the consumer replaces.

Credentials are never values. Options hold a file path, an environment-variable name, or a literal placeholder that a proxy replaces.

| Option | Default | Sandbox value |
| --- | --- | --- |
| `programs.dotfiles.path` (`modules/dotfiles-path.nix`) | `~/dotfiles` | `packages.<system>.pi-source` |
| `programs.pi-extensions.packages.fromNix` | `false` | `true` |
| `programs.pi-extensions.runtimeTools.enable` | `false` | `true` |
| `programs.pi-extensions.decider.enable` | `true` | `false` |
| `programs.pi-extensions.memory.enable` | `false` (no `client.json`) | `true` |
| `programs.pi-extensions.memory.gatewayUrl` | `http://127.0.0.1:8010` | a placeholder URL |
| `programs.pi-extensions.memory.tokenEnv`, `tokenFile` | `null` | `tokenEnv = "MEMORY_GATEWAY_TOKEN"` |
| `programs.pi-extensions.memory.mode`, `injectArm`, `entityAware` | `inject`, `graphiti`, `true` | defaults |
| `programs.pi-extensions.memory.startBudget`, `topupBudget`, `sessionBudget` | `1000`, `500`, `4000` | defaults |
| `programs.pi-extensions.knowledge-base.wikiPath` | `$HOME/llm-wiki` | `/home/sandbox/llm-wiki-snapshot` |
| `programs.pi-extensions.knowledge-base.autoPush` | `true` | `false` |
| `programs.pi-extensions.mcp.proxyUrl` | `null` | `http://mcp-proxy.invalid/mcp` |
| `programs.pi-extensions.mcp.credentialPlaceholder` | `null` | `placeholder-replaced-by-proxy` |
| `programs.pi-extensions.mcp.rexCommunity.enable` | `true` | `false` |
| `programs.pi-extensions.web-search.searxngBaseUrl` | `null` | `http://searxng.invalid:8080` |
| `programs.pi-extensions.web-search.extractorBaseUrl`, `extractorKind` | `null`, `firecrawl` | `http://extractor.invalid:3002`, default |
| `programs.pi-extensions.web-search.allowHttpBaseUrls` | `false` | `true` |
| `programs.pi-extensions.permission-policy.extraRules` | `[ ]` | one `external_directory_write` rule |
| `programs.pi-extensions.decider.settings`, `skill-router.settings`, `session-name.settings`, `web-search.settings` | the checked-in files under `pi/.pi/agent/` | defaults |
| `programs.pi-extensions.caBundleFile` | the `cacert` bundle | default; used only by `pi update --extensions` |
| `programs.pi-extensions.childExtensions` | the extensions that subagent and workflow children load | default |
| `services.beads-dolt.port`, `dataDir` (`modules/beads-dolt.nix`) | `3308`, `~/.local/share/beads-dolt` | `port = 3309` |
| `programs.ai-agents.pi.config.retry` | unset | `maxRetries = 15`, `baseDelayMs = 2000`, `maxAgentDelayMs = 60000` |
| `~/.pi/agent/models.json` (`home.file`) | not written | a provider at a placeholder proxy URL with a placeholder key |

How the options act, where it is not obvious from the name:

- `decider.enable = false` writes `enabled: false` into `decider.json`. skill-router then uses its rule fallback at once, without a per-turn timeout, and `session-name.json` drops `decider/default` from `renameModels`. kev-server needs MLX (Apple silicon only), so a consumer without a decision server turns the decider off.
- `mcp.proxyUrl` rewrites every MCP server that has a `url` to `<proxyUrl>/<server name>`, so the proxy decides which servers a session gets, and replaces its headers with `Authorization: Bearer <credentialPlaceholder>`. Servers that run through `npx` or `uvx` are left out because they fetch code at run time. The `nixos` server runs from the `mcp-nixos` package. Stdio servers that run a store binary stay, since they cannot go through an HTTP proxy.
- `memory.tokenEnv` and `tokenFile` write only the variable name or path into `~/.config/memory-gateway/client.json`. A bearer token over plain http is acceptable only on loopback; use an https URL for any other gateway address.
- `knowledge-base.wikiPath` is the wiki directory for `knowledge-base.ts` and `memory.ts`. With a value other than `$HOME/llm-wiki`, the aspect also renders `~/.pi/agent/SYSTEM.md` into the store with `<wikiPath>/INDEX.md` in place of `~/llm-wiki/INDEX.md` (the default keeps the out-of-store link to `pi/.pi/agent/SYSTEM.md`), and it appends an `allow` rule for `<wikiPath>/**` to `external_directory_write` ahead of the `extraRules`. With `memory.mode = "inject"` the knowledge-base extension injects no index, so the system prompt is the agent's only route to the wiki. `memory-eval.nix` takes `wiki_source` from the same option. The value must be absolute or start with `~/`, use only letters, digits and `._+@:,-`, contain no `.` or `..` segment or repeated slash, and not be `/` (the default passes for any home directory, since it never becomes a rule), because `/` or a glob such as `/*` would turn the rule into one that allows every external write; evaluation rejects anything else.
- `permission-policy.extraRules` appends rules to the checked-in policy. The last matching rule wins, so each extra rule goes after the checked-in rules of its section. Each activation resets `~/.pi/agent/extensions/pi-permission-system/config.json` to the checked-in policy plus the extra rules, so in-session `/permission-system` toggles do not survive a switch.
- `packages.fromNix` is described in [pi npm packages](#pi-npm-packages).
- Only zsh sessions get `BEADS_SKIP_IDENTITY_CHECK=1` (through `programs.zsh.sessionVariables`). A consumer with another shell exports it itself.

Other `programs.ai-agents.*` options, `programs.pi-mcp.servers` and `programs.pi-subagents` stay available for anything not listed. `programs.pi-extensions.mcp.rendered` is read-only: it shows the `mcpServers` object that `mcp.json` carries with the routing applied.

## Sandbox reference composition

This flake is the composition that `checks.aarch64-linux.pi-sandbox` forces (`nix-darwin/parts/pi-checks.nix`), written as a consumer. It imports only `homeModules.pi`, passes no `extraSpecialArgs`, and sets no sops options. Replace the user name, the `.invalid` hosts and the proxy values with the consumer's.

```nix
{
  description = "Consumer of the dotfiles pi module";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    dotfiles = {
      url = "github:mattstruble/dotfiles?dir=nix-darwin";
      inputs.nixpkgs.follows = "nixpkgs";
      inputs.home-manager.follows = "home-manager";
    };
  };

  outputs =
    { nixpkgs, home-manager, dotfiles, ... }:
    let
      system = "aarch64-linux";
      pkgs = import nixpkgs {
        inherit system;
        config.allowUnfree = true;
      };
    in
    {
      homeConfigurations.sandbox = home-manager.lib.homeManagerConfiguration {
        inherit pkgs;
        modules = [
          dotfiles.homeModules.pi
          (
            { ... }:
            {
              home.username = "sandbox";
              home.homeDirectory = "/home/sandbox";
              home.stateVersion = "25.05";

              # The pi and commands trees as a store path: no secrets.yaml files
              # and nothing else from the repository reach the image.
              programs.dotfiles.path = "${dotfiles.packages.${system}.pi-source}";

              # Model proxy: a placeholder base URL and a literal placeholder
              # key that the proxy replaces.
              home.file.".pi/agent/models.json".text = builtins.toJSON {
                providers.proxy = {
                  baseUrl = "http://model-proxy.invalid/v1";
                  api = "openai-completions";
                  apiKey = "placeholder-replaced-by-proxy";
                  models = [ { id = "placeholder-model"; } ];
                };
              };

              # The pod's beads server listens on another port; the bd wrapper
              # passes it on.
              services.beads-dolt.port = 3309;

              # No registry access: the pi npm packages come from the Nix derivation.
              programs.pi-extensions.packages.fromNix = true;

              programs.ai-agents.pi.config.retry = {
                maxRetries = 15;
                baseDelayMs = 2000;
                maxAgentDelayMs = 60000;
              };

              # Memory gateway: the token comes from an environment variable of the pod.
              programs.pi-extensions.memory = {
                enable = true;
                gatewayUrl = "http://memory-gateway.invalid:8010";
                tokenEnv = "MEMORY_GATEWAY_TOKEN";
              };

              # The wiki is a read-only snapshot with no git remote.
              programs.pi-extensions.knowledge-base = {
                wikiPath = "/home/sandbox/llm-wiki-snapshot";
                autoPush = false;
              };

              # Every MCP server goes through one proxy, which replaces the
              # placeholder by the session's credential. The Rex community
              # server is off.
              programs.pi-extensions.mcp = {
                proxyUrl = "http://mcp-proxy.invalid/mcp";
                credentialPlaceholder = "placeholder-replaced-by-proxy";
                rexCommunity.enable = false;
              };

              # The pod has no other source for the tools that pi runs.
              programs.pi-extensions.runtimeTools.enable = true;

              # Subagents write to the workspace of the pod.
              programs.pi-extensions.permission-policy.extraRules = [
                {
                  section = "external_directory_write";
                  pattern = "/home/sandbox/workspace/**";
                  action = "allow";
                }
              ];

              # No decision server in the pod.
              programs.pi-extensions.decider.enable = false;

              # In-cluster search and extraction services (plain http).
              programs.pi-extensions.web-search = {
                searxngBaseUrl = "http://searxng.invalid:8080";
                extractorBaseUrl = "http://extractor.invalid:3002";
                allowHttpBaseUrls = true;
              };
            }
          )
        ];
      };
    };
}
```

To confirm that the consumer evaluates without building anything, force the activation package's derivation path:

```sh
nix eval .#homeConfigurations.sandbox.activationPackage.drvPath
```

## Overlays

The module needs no overlay. It builds pi (Node build of the `llm-agents` package), bd (the `beads` overlay applied to the consumer's nixpkgs) and Dolt (the pinned 2.6 derivation) from dotfiles' own inputs, so a consumer adds nothing to `nixpkgs.overlays` for it.

`overlays.default` and `overlays.dolt` stay exported for other uses. A consumer needs one only when its own configuration, outside this module, wants `pkgs.pi`, `pkgs.beads` or the pinned `pkgs.dolt` (a container image that lists them directly, for example). `overlays.dolt` is the one to take for Dolt alone: bd refuses Dolt servers older than 2.6.0 and nixpkgs lags.

## Activation in a pod

Home-manager activation runs at pod start, into a writable home volume. The generation's `activate` script links the files from the store (the out-of-store links point into `pi-source`, which is read-only), and then runs the steps that write real files:

- `~/.pi/agent/settings.json` is merged: the module's keys win on every start, keys that pi wrote at run time (such as per-model effort levels) survive on a persistent volume.
- The permission policy is copied and reset on every start, as described under the options.
- The beads step creates `services.beads-dolt.dataDir` and writes the server port file. The entrypoint starts the server.
- With `packages.fromNix` off, `pi install` and `pi update --extensions` run against the npm registry and can take up to 300 seconds.

The activation package's `activate` runs as the user whose home it manages, with `HOME` set to the volume.

## Check a change

From `nix-darwin/` in a dotfiles checkout (`git add` new files first: flakes ignore untracked files):

```sh
nix eval .#checks.aarch64-linux.pi-sandbox.drvPath
nix eval .#checks.aarch64-linux.pi-defaults.drvPath
```

Each check forces `home.activationPackage.drvPath` of a consumer composition and a set of assertions about it (out-of-store links inside `pi-source`, no credential-shaped strings, the MCP routing, the runtime tools, and others). Evaluation needs no Linux builder, so it runs on a Mac. Building a check (`nix build`, `nix flake check --all-systems`) needs an aarch64-linux builder. `pi-sandbox` is the sandbox composition above; `pi-defaults` has every default and proves that the Mac defaults evaluate on Linux.

A change must also leave the Macs as they were. `nix-darwin/scripts/closure-baseline` records the derivation paths of every Mac system and home configuration before the change and compares them after it:

```sh
nix-darwin/scripts/closure-baseline record
# make the change, git add new files
nix-darwin/scripts/closure-baseline compare
```

Accept a result only if every value is identical or reported as `source-path only`. `compare` needs `nix-diff`; `closure-baseline --help` explains the other outcomes.

## Update the input in a consumer

Update the dotfiles input, then evaluate again before building the image:

```sh
nix flake update dotfiles
nix eval .#homeConfigurations.<name>.activationPackage.drvPath
```

An update moves pi (the `llm-agents` pin inside dotfiles' lock), bd, the skills and the Nix-packaged pi packages together. Update `nixpkgs` and `home-manager` in the consumer when the module starts using an option that the consumer's revisions lack; the evaluation reports an unknown option or a missing package.

dotfiles pins the `beads` input to a revision. bd refuses to open a database whose schema is newer than its own, and bringing a store up to date is one-way. A dotfiles update that moves that revision needs `bd migrate schema` on every persistent beads store, after a backup of `services.beads-dolt.dataDir`.

## Runtime tools

The Macs get the tools that pi, its extensions and its packages run from
`nix-darwin/packages.nix` and Homebrew. A consumer without those sets
`programs.pi-extensions.runtimeTools.enable = true` (default false; the Macs'
`home.packages` do not change). Who provides what:

| Tool | Provider with the option on | Provider with it off |
| --- | --- | --- |
| pi (Node build), dolt (pinned 2.6) | pi module, from dotfiles' own inputs | consumer |
| bd | the wrapper at `~/.local/bin/bd`, which execs the bd built from dotfiles' beads input | consumer |
| nodejs, git, ripgrep, ast-grep, rtk | pi module, from the consumer's nixpkgs | consumer |
| nixd, bash-language-server, lua-language-server, yaml-language-server, ty, ruff, vtsls; basedpyright stays as a CLI tool, not an LSP server | pi module, from the consumer's nixpkgs | consumer |
| coreutils, a shell, curl and other base tools | consumer | consumer |

bd is not in `home.packages` with the option on: a raw bd in `~/.nix-profile/bin`
would skip the wrapper's store resolution and `BEADS_DOLT_PORT` export wherever
it precedes `~/.local/bin` in PATH. The module instead adds `~/.local/bin` to
`home.sessionPath`, which puts it first in PATH for shells that source
home-manager's session variables. A consumer that builds PATH another way (a
container `ENV`, a non-login shell) must put `~/.local/bin` first itself.

rtk differs from the Macs: they run Homebrew's 1.3.0, nixpkgs has 1.2.1.
`checks.aarch64-linux.pi-sandbox` asserts that each binary has a package that is
available on aarch64-linux, that no raw bd is in `home.packages`, and that
`~/.local/bin` is the first `home.sessionPath` entry.

## pi npm packages

By default the pi aspect installs its npm packages at activation (`pi install`,
then `pi update --extensions` on every switch). A consumer without registry
access sets `programs.pi-extensions.packages.fromNix = true`: the packages come
from one Nix derivation pinned by a lockfile (`packages.<system>.pi-npm-packages`),
nothing runs at activation, and the settings `packages` array holds store paths.
`@narumitw/pi-caffeinate` is built on macOS only, so Linux builds leave it out.
The Macs keep installing the latest versions from npm on every switch, so a pin
bump moves only consumers that set `fromNix`.

### Bump the pins

The full procedure is in `nix-darwin/packages/pi-npm/README.md`. In short:

1. Edit the versions in `nix-darwin/packages/pi-npm/package.json`.
2. Regenerate `package-lock.json` with `npm install --package-lock-only --ignore-scripts` (needs the npm registry).
3. `git add` the changed files, then build `packages.aarch64-darwin.pi-npm-packages` and the `pi-npm-imports` check, and evaluate `packages.aarch64-linux.pi-npm-packages.drvPath` and `checks.aarch64-linux.pi-sandbox.drvPath`.
4. A new package also goes into `npmSpecs` in `nix-darwin/parts/pi.nix`; a package with an install script needs its name in `allowScripts`.

A consumer picks the new pins up with the input update above.

## Project trust

pi loads project-level configuration from a repository's `.pi/` directory only for folders the user has trusted. The module sets `defaultProjectTrust = "always"` on the Macs and in sandboxes, so every folder is trusted without a prompt.

### Why not "ask"

Trust in pi is recorded per folder. With `ask`, a prompt appears the first time pi opens a folder and never again. An agent branch checked out in a repository that is already trusted gets no prompt, so `ask` would not cover the case it is meant for. It would add a prompt for every new folder without protecting the repositories that matter.

### Review rule

The check belongs at the point where agent work enters the user's machine, which is the consuming configuration's pull step. That step flags changes under `.pi/` and to `AGENTS.md`. `AGENTS.md` is in scope because pi loads it regardless of trust.

Before applying agent work, review every flagged change. Do the review preferably in a fresh clone, so that nothing from the branch is loaded by a pi session in your working repository before you have read it. Where a fresh clone is not practical, review the diff (`git diff` or `git show`) without opening pi in that checkout.
