# The pi core as a dendritic home-manager aspect. Dotfiles' inputs come from the
# enclosing flake-parts module, so the aspect takes no `inputs`, hostname or
# userName module argument and a consumer needs no extraSpecialArgs.
{ inputs, ... }:
{
  flake.modules.homeManager.pi =
    {
      config,
      options,
      lib,
      pkgs,
      ...
    }:
    let
      home = config.home.homeDirectory;
      path = config.programs.dotfiles.path;
      mkLink = config.lib.file.mkOutOfStoreSymlink;
      # Same build as overlays.default (Node build), without needing the overlay.
      piPackage = inputs.llm-agents.packages.${pkgs.stdenv.hostPlatform.system}.pi.override {
        useBun = false;
      };
      # bd from the beads input, built against the consumer's nixpkgs as
      # overlays.default does for the Macs (same derivation there).
      beadsPackage = (pkgs.extend inputs.beads.overlays.default).beads;
      # The pinned Dolt (overlays.dolt applied to this one package); bd needs
      # Dolt 2.6.0 or later and nixpkgs lags.
      doltPackage = (pkgs.extend inputs.self.overlays.dolt).dolt;
      beadsDolt = config.services.beads-dolt;
      beadsDoltDefaults = options.services.beads-dolt;
      # The bd wrapper passes server settings to bd_store only when they differ
      # from the defaults, so a default composition keeps the wrapper text.
      beadsEnv =
        lib.optionalString (
          beadsDolt.port != beadsDoltDefaults.port.default
        ) "export BEADS_DOLT_PORT=${toString beadsDolt.port}\n"
        + lib.optionalString (
          beadsDolt.dataDir != beadsDoltDefaults.dataDir.default
        ) "export BEADS_SERVER_DATA=${lib.escapeShellArg beadsDolt.dataDir}\n";
      cfg = config.programs.pi-extensions;
      jsonFormat = pkgs.formats.json { };
      # Extension config files: the checked-in file is the option default, and
      # the module renders the (possibly overridden) value back to JSON.
      jsonSettings =
        file: description:
        lib.mkOption {
          type = jsonFormat.type;
          default = builtins.fromJSON (builtins.readFile file);
          inherit description;
        };
      fromNix = cfg.packages.fromNix;

      # decider.json: with the decider off, decider.ts reads `enabled: false`
      # and registers no model. On, the file is the settings value as is.
      deciderJson = cfg.decider.settings // lib.optionalAttrs (!cfg.decider.enable) { enabled = false; };
      # session-name.json: without decider/default, the rename classifier list
      # drops it, so no rename call goes to a model that is not registered.
      sessionNameJson =
        cfg.session-name.settings
        // lib.optionalAttrs (!cfg.decider.enable && cfg.session-name.settings ? renameModels) {
          renameModels = lib.filter (m: m != "decider/default") cfg.session-name.settings.renameModels;
        };
      # web-search.json: the endpoint options go on top of the settings value
      # when set, so unset options leave the file as it is.
      webSearch = cfg.web-search;
      webSearchJson =
        webSearch.settings
        // lib.optionalAttrs (webSearch.searxngBaseUrl != null) { searxngBaseUrl = webSearch.searxngBaseUrl; }
        // lib.optionalAttrs (webSearch.extractorBaseUrl != null) {
          ${if webSearch.extractorKind == "crawl4ai" then "crawl4aiBaseUrl" else "firecrawlBaseUrl"} =
            webSearch.extractorBaseUrl;
        }
        // lib.optionalAttrs webSearch.allowHttpBaseUrls { allowHttpBaseUrls = true; };

      # Spec list of the pi packages; `npm:<name>[@<version>]`, or a path in localSpecs.
      # pi-caffeinate is excluded off-Darwin: its inhibitor is macOS
      # caffeinate, matching the pi-npm package's withCaffeinate filter.
      npmSpecs = [
        "npm:@gotgenes/pi-permission-system"
      ] ++ lib.optionals pkgs.stdenv.hostPlatform.isDarwin [
        "npm:@narumitw/pi-caffeinate"
      ] ++ [
        "npm:@nicknisi/pi-session-name@0.4.1"
        lspVendor
        workflowsVendor
        "npm:pi-cache-optimizer"
        "npm:pi-rtk-optimizer"
        "npm:pi-subagents"
        "npm:@sting8k/pi-vcc"
        "npm:pi-vim"
        "npm:pi-web-access"
        "npm:@xynogen/pix-optimizer"
      ];
      # Packages dropped from npmSpecs. piInstallPackages only adds, so a switch removes these
      # from settings.json itself (home.activation.piRetiredPackages).
      retiredSpecs = [
        "npm:pi-effort"
        "npm:@dreki-gg/pi-lsp"
        "npm:@quintinshaw/pi-dynamic-workflows"
      ];
      # @dreki-gg/pi-lsp is loaded from the patched copy in piNpm (packages/pi-npm/README.md,
      # Local patches), never from the registry. On the Macs a home.file link at a stable path
      # points at it, so settings.json does not change with the store path.
      lspVendor = "${home}/.pi/agent/vendor/pi-lsp";
      # The same for @quintinshaw/pi-dynamic-workflows: the patched copy gives an agent with a
      # tools: line exactly those tools.
      workflowsVendor = "${home}/.pi/agent/vendor/pi-dynamic-workflows";
      # Specs that are paths: spec -> package name in piNpm.
      localSpecs.${lspVendor} = "@dreki-gg/pi-lsp";
      localSpecs.${workflowsVendor} = "@quintinshaw/pi-dynamic-workflows";
      specName = spec: localSpecs.${spec} or (builtins.head (builtins.match "npm:(@?[^@]+)(@.*)?" spec));

      # The packages as one derivation from a lockfile (packages/pi-npm).
      piNpm = pkgs.callPackage ../packages/pi-npm { pi = piPackage; };
      # Where each package's directory is: the derivation, or the npm tree that
      # pi install and pi update --extensions fill at activation.
      npmModules = if fromNix then "${piNpm}/node_modules" else "${home}/.pi/agent/npm/node_modules";

      # MCP servers. With mcp.proxyUrl set, mcp.json lists only servers a proxy
      # can front: those with a url (rewritten to the proxy) and local servers
      # that run from the store. Servers that fetch their code at run time
      # through npx or uvx are dropped.
      mcp = cfg.mcp;
      routed = mcp.proxyUrl != null;
      fetchLaunchers = [
        "npx"
        "uvx"
      ];
      launcherOf =
        s:
        s.sandbox.launcher or (
          if s ? command && lib.elem (baseNameOf s.command) fetchLaunchers then baseNameOf s.command else null
        );
      routedServers = lib.mapAttrs (
        name: s:
        let
          bare = removeAttrs s [
            "sandbox"
            "headers"
          ];
        in
        if s ? url then
          bare
          // {
            url = "${lib.removeSuffix "/" mcp.proxyUrl}/${name}";
          }
          // lib.optionalAttrs (mcp.credentialPlaceholder != null) {
            headers.Authorization = "Bearer ${mcp.credentialPlaceholder}";
          }
        else
          bare
      ) (lib.filterAttrs (_: s: !lib.elem (launcherOf s) fetchLaunchers) config.programs.pi-mcp.servers);

      # Permission policy: rules the consumer appends to the checked-in policy.
      policyFile = "${path}/pi/.pi/agent/extensions/pi-permission-system/config.json";
      # A wiki outside the default location needs the same write access as
      # ~/llm-wiki/** has in the checked-in policy. It goes first, so a
      # consumer's own rule for the same pattern wins.
      wikiPath = cfg.knowledge-base.wikiPath;
      wikiCustom = wikiPath != "${home}/llm-wiki";
      extraRules =
        lib.optional wikiCustom {
          section = "external_directory_write";
          pattern = "${lib.removeSuffix "/" wikiPath}/**";
          action = "allow";
        }
        ++ cfg.permission-policy.extraRules;
      # SYSTEM.md names the wiki index as ~/llm-wiki/INDEX.md. With another
      # wikiPath the prompt is rendered into the store with that path (the
      # default keeps the out-of-store link). With memory.mode = inject,
      # knowledge-base.ts injects no INDEX, so the prompt is the only route.
      systemPromptSource = "${inputs.self.sourceInfo.outPath}/pi/.pi/agent/SYSTEM.md";
      systemPromptDefaultIndex = "~/llm-wiki/INDEX.md";
      systemPromptText = builtins.readFile systemPromptSource;
      renderedSystemPrompt =
        assert lib.assertMsg (lib.hasInfix systemPromptDefaultIndex systemPromptText)
          "SYSTEM.md no longer names ${systemPromptDefaultIndex}; update the wikiPath rendering in parts/pi.nix";
        pkgs.writeText "SYSTEM.md" (
          builtins.replaceStrings [ systemPromptDefaultIndex ] [ "${lib.removeSuffix "/" wikiPath}/INDEX.md" ]
            systemPromptText
        );
      # Deletes an existing key before appending it, so an extra rule always
      # ends up after the checked-in rules of its section (jq keeps insertion
      # order), and a string section such as "edit": "allow" becomes {"*": ...}.
      policyFilter = ''
        reduce $extra[] as $r (.;
          .permission[$r.section] |= (
            (if type == "string" then {"*": .} else (. // {}) end)
            | del(.[$r.pattern]) + {($r.pattern): $r.action}
          )
        )
      '';
    in
    {
      imports = [
        inputs.ai-agents.homeManagerModules.default
        ../modules/beads-dolt.nix
        ../modules/dotfiles-path.nix
        ../modules/pi-mcp.nix
        ../modules/pi-subagents.nix
        ../modules/pi-profiles.nix
        ../modules/sol-pi.nix
        # rtk.nix needs the flake input, so it is a function of `inputs`.
        (import ../modules/rtk.nix inputs)
      ];

      options.programs.pi-extensions = {
        decider.enable = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = ''
            Register the decider/default decision model. Off (verifier-off), the
            generated decider.json carries `"enabled": false`, so decider.ts
            registers no model: skill-router then throws at once in its model
            lookup, before any per-turn timeout, and uses its rule fallback; the
            session-name config drops decider/default from renameModels (the
            heuristic autoName stays). A consumer with no decision server turns
            it off. On the Macs it stays on.
          '';
        };
        decider.settings = jsonSettings ../../pi/.pi/agent/decider.json "Contents of ~/.pi/agent/decider.json (registers decider/default); the default is pi/.pi/agent/decider.json.";
        skill-router.settings =
          let
            base = jsonSettings ../../pi/.pi/agent/skill-router.json "Contents of ~/.pi/agent/skill-router.json; the default is pi/.pi/agent/skill-router.json plus the roleTypes table below. Set mode to \"off\" to disable the router. roleTypes maps a child role to the skill types the router may inject into it (skills with no type always pass); roles absent from the table and the main session are unrestricted.";
            # The read-only reviewers and the epic auditor get no `process` skills.
            noProcess = [
              "design"
              "reference"
              "technique"
            ];
          in
          base
          // {
            default = base.default // {
              roleTypes = lib.genAttrs [
                "correctness-reviewer"
                "failure-path-reviewer"
                "readability-reviewer"
                "security-reviewer"
                "epic-auditor"
              ] (_: noProcess);
            };
          };
        session-name.settings = jsonSettings ../../pi/.pi/agent/session-name.json "Contents of ~/.pi/agent/configs/session-name.json (@nicknisi/pi-session-name); the default is pi/.pi/agent/session-name.json.";
        web-search.settings = jsonSettings ../../pi/.pi/agent/web-search.json "Contents of ~/.pi/agent/web-search.json (pi-web-access); the default is pi/.pi/agent/web-search.json. The searxngBaseUrl, extractorBaseUrl and allowHttpBaseUrls options below are added to it when set.";

        web-search.searxngBaseUrl = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          example = "http://searxng.invalid:8080";
          description = ''
            Base URL of a SearXNG instance (searxngBaseUrl in web-search.json).
            Null leaves the key out, so search falls back to Exa MCP and other
            hosted services.
          '';
        };

        web-search.extractorBaseUrl = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          example = "http://extractor.invalid:3002";
          description = ''
            Base URL of a web extractor that speaks the Firecrawl or the
            Crawl4AI API (see extractorKind). Null leaves the key out. Only the
            URL is written; an API key stays out of the config.
          '';
        };

        web-search.extractorKind = lib.mkOption {
          type = lib.types.enum [
            "firecrawl"
            "crawl4ai"
          ];
          default = "firecrawl";
          description = "API of the extractor at extractorBaseUrl: sets firecrawlBaseUrl or crawl4aiBaseUrl.";
        };

        web-search.allowHttpBaseUrls = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = ''
            Allow plain-http base URLs (allowHttpBaseUrls in web-search.json),
            needed for in-cluster services. False leaves the key out.
          '';
        };

        memory = {
          enable = lib.mkEnableOption "the memory extension's client config (~/.config/memory-gateway/client.json); without it no file is written and memory.ts stays off";

          gatewayUrl = lib.mkOption {
            type = lib.types.str;
            default = "http://127.0.0.1:8010";
            description = ''
              Base URL of the memory gateway. A bearer token (tokenEnv or
              tokenFile) over plain http is acceptable only on loopback; use an
              https URL for any other address.
            '';
          };

          mode = lib.mkOption {
            type = lib.types.enum [
              "off"
              "shadow"
              "inject"
            ];
            default = "inject";
            description = "memory.ts client mode: off, shadow (ingest and recall without injection) or inject.";
          };

          injectArm = lib.mkOption {
            type = lib.types.str;
            default = "graphiti";
            description = "Arm whose results are injected when mode = inject.";
          };

          entityAware = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = "Ask the gateway to extract entities from recall queries and recall by them.";
          };

          startBudget = lib.mkOption {
            type = lib.types.ints.positive;
            default = 1000;
            description = "Max tokens of recalled memory injected at session start.";
          };

          topupBudget = lib.mkOption {
            type = lib.types.ints.positive;
            default = 500;
            description = "Max tokens of recalled memory injected per top-up.";
          };

          sessionBudget = lib.mkOption {
            type = lib.types.ints.positive;
            default = 4000;
            description = "Max tokens of recalled memory injected per session (start plus top-ups).";
          };

          tokenEnv = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = ''
              Name of an environment variable that holds the gateway bearer
              token; it wins over tokenFile. Only the name is written, never a
              token value. A bearer token over plain http is acceptable only on
              loopback.
            '';
          };

          tokenFile = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = ''
              Path of a file that holds the gateway bearer token (a leading ~/
              is the home directory). Only the path is written, never a token
              value. A bearer token over plain http is acceptable only on
              loopback.
            '';
          };
        };

        knowledge-base = {
          wikiPath = lib.mkOption {
            # The value becomes the allow rule <wikiPath>/**, so it must name one
            # directory: / or a glob such as /* would allow every external write.
            # The default never becomes a rule, so any home directory passes.
            type =
              lib.types.addCheck lib.types.str (
                p:
                p == "${home}/llm-wiki"
                || (
                  builtins.match "(/|~/)[A-Za-z0-9._+@:,/-]*[A-Za-z0-9._+@:,-][A-Za-z0-9._+@:,/-]*" p != null
                  && builtins.match "(.*/)?\\.\\.?(/.*)?" p == null
                  && builtins.match ".*//.*" p == null
                )
              )
              // {
                description = "absolute or ~/ path other than /, of letters, digits and ._+@:,- without . or .. segments or repeated slashes";
              };
            default = "${home}/llm-wiki";
            defaultText = lib.literalExpression ''"''${config.home.homeDirectory}/llm-wiki"'';
            description = ''
              Directory of the wiki: knowledge-base.ts reads INDEX.md from it and
              memory.ts keeps reads below it out of transcript ingestion. Written
              to ~/.config/knowledge-base/config.json. A value other than the
              default also renders the system prompt with this path in place of
              ~/llm-wiki/INDEX.md and appends an allow rule for
              <wikiPath>/** to external_directory_write of the permission policy.
            '';
          };

          autoPush = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = ''
              Commit and push the wiki (git add -A, git commit, git push) when an
              agent settles. Off, knowledge-base.ts runs no git command; a wiki
              that is a read-only snapshot with no remote needs it off.
            '';
          };
        };

        mcp = {
          proxyUrl = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            example = "http://mcp-proxy.invalid/mcp";
            description = ''
              Route every pi MCP server through one proxy. Null (the Mac value)
              keeps each server's own url and launcher. With a URL, mcp.json
              changes as follows: a server with a url points at
              <proxyUrl>/<server name> (the proxy decides which servers a
              session gets), and its headers are replaced by the one that
              credentialPlaceholder sets; servers that run through npx or uvx
              (they fetch code at run time) are left out; the nixos server runs
              from the Nix package mcp-nixos. A local server that runs a store
              binary is kept, because a stdio server cannot go through an HTTP
              proxy.
            '';
          };

          credentialPlaceholder = lib.mkOption {
            type = lib.types.nullOr lib.types.str;
            default = null;
            description = ''
              With proxyUrl set, the literal sent as `Authorization: Bearer
              <value>` to every proxied server, for a proxy that replaces it by
              the session's credential. Never a real credential. Null sends no
              header.
            '';
          };

          rexCommunity.enable = lib.mkOption {
            type = lib.types.bool;
            default = true;
            description = ''
              Register Rex's community MCP server (superlogical, added by
              modules/rex.nix). Its content is untrusted; a consumer can turn
              it off.
            '';
          };

          rendered = lib.mkOption {
            type = jsonFormat.type;
            readOnly = true;
            description = "The mcpServers object of ~/.pi/agent/mcp.json (routing applied).";
          };
        };

        permission-policy.extraRules = lib.mkOption {
          type = lib.types.listOf (
            lib.types.submodule {
              options = {
                section = lib.mkOption {
                  type = lib.types.str;
                  example = "external_directory_write";
                  description = "Key of the `permission` object of the policy: a tool or special section.";
                };
                pattern = lib.mkOption {
                  type = lib.types.str;
                  example = "/home/sandbox/work/**";
                  description = "Rule key: a path or command pattern.";
                };
                action = lib.mkOption {
                  type = jsonFormat.type;
                  default = "allow";
                  description = "Rule value: allow, deny or ask, or an object with an action and a reason.";
                };
              };
            }
          );
          default = [ ];
          description = ''
            Rules appended to the checked-in permission policy
            (pi/.pi/agent/extensions/pi-permission-system/config.json). Last
            match wins, so each rule goes after the last checked-in rule of its
            section and beats every checked-in rule that matches; among the
            extra rules the later list entry wins. A rule whose pattern already
            exists in the section moves to the end. A section that holds a
            plain action ("edit": "allow") becomes an object whose "*" rule is
            that action, followed by the new rules. The checked-in rules keep
            their order. With an empty list the file is copied unchanged. As
            for the policy itself, each activation resets the copy.
          '';
        };

        runtimeTools.enable = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = ''
            Put the tools that pi, its extensions and its packages run into
            home.packages, so a composition of this aspect alone (an agent
            sandbox) has them on PATH. Off, home.packages is unchanged: the
            Macs get these tools from nix-darwin/packages.nix and Homebrew.

            The pi module provides, from dotfiles' own inputs and not from the
            consumer's overlays: pi (llm-agents, Node build), bd (beads input),
            dolt (the pinned 2.6 derivation of overlays.dolt; bd_store runs
            it), and from the consumer's nixpkgs: nodejs, git, ripgrep,
            ast-grep (checks off, as in packages.nix), rtk, and the LSP servers
            of pi/.pi/agent/lsp-config.json (nixd, bash-language-server,
            lua-language-server, yaml-language-server, ty, ruff, vtsls), plus
            basedpyright.

            rtk differs from the Macs: the Macs run Homebrew's rtk 1.3.0, and
            nixpkgs has rtk 1.2.1, which this option installs. The consumer
            provides everything else a session needs (coreutils, a shell,
            bash, curl and so on), and with this option off the consumer
            provides every tool above.
          '';
        };

        packages.fromNix = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = ''
            Take the pi npm packages from one Nix derivation (a lockfile pins them)
            instead of installing them from npm at activation. When on,
            programs.ai-agents.pi.packages is empty, so `pi install` never runs;
            the piExtensions step (`pi update --extensions`) is not defined;
            the packages array of settings.json holds store paths; and the child
            and fetcher extension paths point into the derivation. A consumer with
            no registry access (an agent sandbox) turns this on. The Macs keep it
            off and follow the latest versions of the packages on every switch.
            Packages that cannot work on the platform are left out (pi-caffeinate
            on Linux).
          '';
        };

        caBundleFile = lib.mkOption {
          type = lib.types.str;
          default = "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
          defaultText = lib.literalExpression ''"''${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"'';
          description = "CA bundle that `pi update --extensions` uses (NODE_EXTRA_CA_CERTS).";
        };

        childExtensions = lib.mkOption {
          type = lib.types.listOf (
            lib.types.submodule {
              options = {
                name = lib.mkOption {
                  type = lib.types.str;
                  description = "How pi-dynamic-workflows identifies the extension.";
                };
                path = lib.mkOption {
                  type = lib.types.str;
                  description = "Extension path, as pi-subagents takes it.";
                };
              };
            }
          );
          # Extensions loaded inside subagent and workflow children. pi-permission-system
          # is loaded too; observed behaviour in children:
          # - foreground pi-subagents and workflow children deny "ask" at once, with no prompt and no hang;
          # - background pi-subagents children forward asks to the parent and time out to a deferred denial;
          # - deny rules hold everywhere, for the lsp tool too once lsp-access registers its path extractor.
          default = [
            {
              name = "decider";
              path = "${home}/.pi/agent/extensions/decider.ts";
            }
            {
              name = "skill-router";
              path = "${home}/.pi/agent/extensions/skill-router.ts";
            }
            {
              name = "guardrails";
              path = "${home}/.pi/agent/extensions/guardrails.ts";
            }
            {
              name = "audit";
              path = "${home}/.pi/agent/extensions/audit.ts";
            }
            # Registers the lsp tool's filePath with the permission system's path gates.
            {
              name = "lsp-access";
              path = "${home}/.pi/agent/extensions/lsp-access.ts";
            }
            # Appends a one-line lsp hint to single-identifier grep/rg results where the lsp tool is active.
            {
              name = "lsp-nudge";
              path = "${home}/.pi/agent/extensions/lsp-nudge.ts";
            }
            {
              name = "pi-rtk-optimizer";
              path = "${npmModules}/pi-rtk-optimizer/index.ts";
            }
            {
              name = "@gotgenes/pi-permission-system";
              path = "${npmModules}/@gotgenes/pi-permission-system/src/index.ts";
            }
            # The patched pi-lsp copy (see lspVendor), never the registry one. Workflow
            # children match the name against the basename of the settings packages
            # entry, which is pi-lsp for the vendor link and for the store path.
            {
              name = "pi-lsp";
              path = "${if fromNix then "${npmModules}/@dreki-gg/pi-lsp" else lspVendor}/extensions/lsp";
            }
          ];
          description = "Extensions that subagent and workflow children load.";
        };
      };

      config = {
        # bd is not in this list: the wrapper at ~/.local/bin/bd execs the
        # packaged bd, and a raw bd in the profile would run without store
        # resolution wherever ~/.nix-profile/bin precedes ~/.local/bin. The
        # wrapper directory goes first on PATH through home.sessionPath.
        home.sessionPath = lib.mkIf cfg.runtimeTools.enable (lib.mkBefore [ "${home}/.local/bin" ]);

        home.packages = lib.mkIf cfg.runtimeTools.enable [
          piPackage
          doltPackage
          pkgs.nodejs
          pkgs.git
          pkgs.ripgrep
          (pkgs.ast-grep.overrideAttrs { doCheck = false; })
          pkgs.rtk
          pkgs.nixd
          pkgs.bash-language-server
          pkgs.lua-language-server
          pkgs.yaml-language-server
          pkgs.ty
          pkgs.basedpyright
          pkgs.ruff
          pkgs.vtsls
        ];

        programs.pi-extensions.mcp.rendered =
          if routed then
            routedServers
          else
            lib.mapAttrs (_: s: removeAttrs s [ "sandbox" ]) config.programs.pi-mcp.servers;

        # Without a proxy, modules/pi-mcp.nix renders mcp.json from the servers.
        home.file.".pi/agent/mcp.json".source = lib.mkIf routed (
          lib.mkForce (jsonFormat.generate "pi-mcp.json" { mcpServers = mcp.rendered; })
        );

        programs.pi-mcp.servers = {
          context7 = {
            url = "https://mcp.context7.com/mcp";
            exposure = "direct";
            description = "Up-to-date documentation and code examples for libraries and frameworks.";
          };
          nixos =
            if routed then
              {
                command = "${pkgs.mcp-nixos}/bin/mcp-nixos";
                sandbox.domains = [ "search.nixos.org" ];
                description = "Search NixOS packages and options, Home Manager options, and nix-darwin options.";
              }
            else
              {
                command = "uvx";
                args = [ "mcp-nixos" ];
                sandbox.domains = [ "search.nixos.org" ];
                sandbox.allow = [ "$HOME/Library/Application Support/fastmcp" ];
                description = "Search NixOS packages and options, Home Manager options, and nix-darwin options.";
              };
        };

        programs.ai-agents = {
          enable = true;
          agents = lib.mkAfter [ "pi" ]; # after the host's "opencode": list order is kept

          # The nix-ai-agents module asserts that every skill profile is a key of
          # opencode.profiles and builds the pi profile directories from them. The
          # dirs values stay with the host configuration.
          opencode.profiles = {
            ai = { };
            infra = { };
            software = { };
            nix = { };
          };

          skills = {
            # Always-on: workflow, meta, and cross-cutting skills
            mattstruble-base = {
              source = inputs.skills-mattstruble;
              priority = 200;
              include = [
                "brainstorm"
                "code-reviewer"
                "daily-log"
                "git-commit"
                "git-pr"
                "knowledge-base"
                "orchestrator"
                "wiki-hygiene"
                "planner"
                "pr-reviewer"
                "prd-to-stories"
                "prd-writing"
                "software-design"
                "skill-creator"
                "technical-writing"
                "test-design"
                "test-driven-development"
              ];
            };

            # Software development skills
            mattstruble-software = {
              source = inputs.skills-mattstruble;
              priority = 200;
              profiles = [ "software" ];
              include = [
                "api-design"
                "application-architecture"
                "docker"
                "logging"
                "python-design"
              ];
            };

            # Nix / dotfiles / config skills
            mattstruble-nix = {
              source = inputs.skills-mattstruble;
              priority = 200;
              profiles = [ "nix" ];
              include = [
                "nix"
                "nix-dendritic"
                "nix-packaging"
              ];
            };
            # Infra skills
            mattstruble-infra = {
              source = inputs.skills-mattstruble;
              priority = 200;
              profiles = [ "infra" ];
              include = [
                "grafana"
                "helm"
                "homelab-monitoring"
                "k3s"
                "k8s-networking"
                "k8s-operations"
                "k8s-storage"
                "k8s-workloads"
                "logql"
                "promql"
              ];
            };
            # AI Skills
            mattstruble-ai = {
              source = inputs.skills-mattstruble;
              priority = 200;
              profiles = [ "ai" ];
              include = [
                "agent-architecture"
                "agent-evaluation"
                "agent-memory"
                "agent-post-training"
                "agent-self-evolution"
                "agent-tool-design"
                "context-engineering"
                "ml-post-training"
                "multi-agent-collaboration"
                "rag-design"
              ];
            };
          };

          pi = {
            config = {
              # High by default: the mjolnir fleet models all take reasoning effort,
              # and the orchestrator sessions run high; medium wasted a model_change on every session start.
              defaultThinkingLevel = "high";
              theme = "bamboo";
              enableSkillCommands = true;
              defaultProjectTrust = "always";
              hideThinkingBlock = false;
              defaultTools = [ "+codemode" ];
              # Same npm in pi sessions and in the activation update (Homebrew's is not on that PATH).
              npmCommand = [ "${pkgs.nodejs}/bin/npm" ];
              compaction = {
                enabled = true;
                keepRecentTokens = 20000;
              };
              # pi-subagents role models come from the per-host model map; children load
              # the same safety/skill extensions as workflow children (see childExtensions).
              subagents = {
                defaultExtensions = map (e: e.path) cfg.childExtensions;
                agentOverrides =
                  lib.recursiveUpdate
                    (lib.mapAttrs (_: model: { inherit model; }) (
                      removeAttrs config.programs.ai-agents.pi.modelMap [
                        "default"
                        "small_model"
                      ]
                    ))
                    {
                      # An agent's own list replaces defaultExtensions, so repeat them.
                      fetcher.extensions = map (e: e.path) cfg.childExtensions ++ [
                        "${npmModules}/pi-web-access/dist"
                      ];
                    };
              };
            };
            systemPromptFile =
              if wikiCustom then renderedSystemPrompt else mkLink "${path}/pi/.pi/agent/SYSTEM.md";
            extensions = builtins.listToAttrs (
              map
                (f: {
                  name = f;
                  value = mkLink "${path}/pi/.pi/agent/extensions/${f}";
                })
                [
                  "decider.ts"
                  "skill-router.ts"
                  "memory.ts"
                  "skills-picker.ts"
                  "guardrails.ts"
                  "lsp-access.ts"
                  "lsp-nudge.ts"
                  "tool-shelf.ts"
                  "beads.ts"
                  "knowledge-base.ts"
                  "ponytail-skills.ts"
                  "conductor.ts"
                  "notification.ts"
                  "audit.ts"
                  "plan-critic-gate.ts"
                  "review-dispatch.ts"
                  "token-ledger.ts"
                  "session-rotate.ts"
                  "preflight.ts"
                  "statusline.ts"
                ]
            );
            # The upstream ponytail pi-extension is not loaded: its always-on system-prompt
            # section regressed approved turns in a replay. ponytail-skills.ts keeps its
            # skills available on demand.
            # With packages.fromNix the specs move to the settings packages array as
            # store paths and nothing is installed at activation.
            packages = lib.mkIf (!fromNix) npmSpecs;
            config.packages = lib.mkIf fromNix (
              map (spec: "${piNpm}/node_modules/${specName spec}") (
                lib.filter (spec: piNpm.versions ? ${specName spec}) npmSpecs
              )
            );
          };
        };

        programs.pi-workflows.settings = {
          keywordTriggerEnabled = false; # no auto-run on the word "workflow"
          providerMiddlewareExtensions = map (e: e.name) cfg.childExtensions;
        };
        # Keep the subagent tool active instead of behind the subagents_enable loader.
        programs.pi-subagents.config.toolActivation = "eager";

        # Reaches zsh sessions, and so every pi started from a shell. It is
        # set through programs.zsh only: bash, fish and non-shell launchers
        # (launchd agents, GUI apps) never see it.
        # BEADS_DOLT_SHARED_SERVER is deliberately unset: each store pins
        # dolt_mode = "server" in its own metadata.json. Exported globally it
        # overrides that pin in every repo, which is how repos ended up asking
        # the shared server for databases they never had.
        programs.zsh.sessionVariables.BEADS_SKIP_IDENTITY_CHECK = "1";

        home.file = {
          # The patched pi-lsp copy. Its dependencies resolve through vendor/node_modules, since
          # the loader does not follow the link to the store.
          ".pi/agent/vendor/pi-lsp" = lib.mkIf (!fromNix) { source = "${piNpm}/node_modules/@dreki-gg/pi-lsp"; };
          ".pi/agent/vendor/pi-dynamic-workflows" = lib.mkIf (!fromNix) { source = "${piNpm}/node_modules/@quintinshaw/pi-dynamic-workflows"; };
          ".pi/agent/vendor/node_modules" = lib.mkIf (!fromNix) { source = "${piNpm}/node_modules"; };

          # Memory client config, read by memory.ts and knowledge-base.ts. Only
          # the token's env var name or file path goes in, never its value.
          ".config/memory-gateway/client.json" = lib.mkIf cfg.memory.enable {
            text = builtins.toJSON (
              {
                inherit (cfg.memory)
                  mode
                  gatewayUrl
                  injectArm
                  entityAware
                  startBudget
                  topupBudget
                  sessionBudget
                  ;
              }
              // lib.filterAttrs (_: v: v != null) {
                inherit (cfg.memory) tokenEnv tokenFile;
              }
            );
          };

          # Knowledge-base config, read by knowledge-base.ts and memory.ts.
          ".config/knowledge-base/config.json".text = builtins.toJSON {
            inherit (cfg.knowledge-base) wikiPath autoPush;
          };

          # beads: one Dolt database per repo on the local server, with the
          # per-project beads dir under ~/.local/share/beads instead of in the
          # repo. Repos keep their own issue prefix and Dolt history; nothing
          # shows up in `git status`. bd_store is the policy (prefix rule,
          # collision rule, seeding) and is runnable on its own to ask where a
          # repo's tracker lives.
          ".local/bin/bd_store".source = mkLink "${path}/commands/.local/bin/bd_store";

          # The only bd on PATH when runtimeTools is on (home.sessionPath puts
          # ~/.local/bin first and the packaged bd stays out of home.packages);
          # on the Macs it shadows the packaged bd when ~/.local/bin precedes
          # ~/.nix-profile/bin. Shell, Make, and agent plugins all get store
          # resolution without each carrying its own wrapper.
          ".local/bin/bd" = {
            text = ''
              #!${pkgs.bash}/bin/bash
              # bd_store seeds a new store by calling bd; _BD_WRAPPED stops that
              # call from coming back here instead of resolving a store.
              if [ -n "''${_BD_WRAPPED:-}" ]; then
                exec ${beadsPackage}/bin/bd "$@"
              fi

              _BD_WRAPPED=1
              BD_REAL=${beadsPackage}/bin/bd
              export _BD_WRAPPED BD_REAL

              # Ambient store selection is hostile here: BEADS_DIR can point at
              # another project and BEADS_DOLT_SHARED_SERVER overrides the mode
              # this repo's store pins.
              unset BEADS_DIR BEADS_DOLT_SHARED_SERVER

              ${beadsEnv}store=$("''${HOME}/.local/bin/bd_store" 2>/dev/null) || store=""
              # Empty outside a git repo: no store to resolve, so bd runs as-is.
              [ -n "$store" ] && export BEADS_DIR="$store"

              exec ${beadsPackage}/bin/bd "$@"
            '';
            executable = true;
          };

          # Decider bridge configuration (registers decider/default)
          ".pi/agent/decider.json".text = builtins.toJSON deciderJson;

          # Skill router configuration
          ".pi/agent/skill-router.json".text = builtins.toJSON cfg.skill-router.settings;

          # pi-session-name: auto-rename via decider/default, keep pi's own terminal title
          ".pi/agent/configs/session-name.json".text = builtins.toJSON sessionNameJson;

          # Pi web-search (pi-web-access): the default disables the curator browser popup
          ".pi/agent/web-search.json".text = builtins.toJSON webSearchJson;

          # Ponytail: expose full repo so plugin's relative requires resolve
          ".local/share/ponytail".source = inputs.ponytail;

          # Pi LSP server configuration
          ".pi/agent/extensions/lsp/config.json".source = mkLink "${path}/pi/.pi/agent/lsp-config.json";

          # Pi themes
          ".pi/agent/themes".source = mkLink "${path}/pi/.pi/agent/themes";

          # Written as a real file by home.activation.piSettings so pi and its extensions can persist state.
          ".pi/agent/settings.json".enable = false;

          # Pi subagent profiles: one directory symlink, not per-file links —
          # pi-subagents skips symlinked entries (Dirent.isFile() is false for them).
          ".pi/agent/agents".source = mkLink "${path}/pi/.pi/agent/agents";

          # Session dump/verify script, run by the constraint-extractor profile at this path.
          ".pi/agent/scripts/session-user-messages.py".source =
            mkLink "${path}/pi/.pi/agent/scripts/session-user-messages.py";

          # pi-dynamic-workflows: tiers from the per-host model map; no auto-run on the word "workflow".
          # One tier per role (coder, reviewers, epic auditor) plus small/medium/big, so workflow
          # scripts route each role the same way pi-subagents' agentOverrides do.
          # small/medium/big are left out when the host sets no model for them.
          ".pi/workflows/model-tiers.json".text = builtins.toJSON {
            tiers =
              let
                m = config.programs.ai-agents.pi.modelMap;
              in
              removeAttrs m [
                "default"
                "small_model"
              ]
              // lib.optionalAttrs (m ? small_model) { small = m.small_model; }
              // lib.optionalAttrs (m ? coder) { medium = m.coder; }
              // lib.optionalAttrs (m ? default) { big = m.default; };
          };

          # Orchestrator scripts as saved workflows, called by name instead of pasted inline.
          ".pi/workflows/saved/orchestrator_wave.json".text = builtins.toJSON {
            name = "orchestrator_wave";
            description = "Orchestrator: code, review, and retry one wave of beads tasks in prepared worktrees";
            scriptPath = "orchestrator_wave.js";
          };
          ".pi/workflows/saved/orchestrator_wave.js".source =
            "${inputs.skills-mattstruble}/orchestrator/references/wave.js";
          ".pi/workflows/saved/orchestrator_strong_pass.json".text = builtins.toJSON {
            name = "orchestrator_strong_pass";
            description = "Orchestrator: deep review of the integrated working branch (wave mode: delta since the last strong pass; epic mode: whole base range)";
            scriptPath = "orchestrator_strong_pass.js";
          };
          ".pi/workflows/saved/orchestrator_strong_pass.js".source =
            "${inputs.skills-mattstruble}/orchestrator/references/strong-pass.js";
          ".pi/workflows/saved/orchestrator_audit.json".text = builtins.toJSON {
            name = "orchestrator_audit";
            description = "Orchestrator: audit an epic's integration branch against its plan and each ticket's acceptance criteria";
            scriptPath = "orchestrator_audit.js";
          };
          ".pi/workflows/saved/orchestrator_audit.js".source =
            "${inputs.skills-mattstruble}/orchestrator/references/audit.js";
        };

        # Pi npm extensions follow latest on every switch. `pi update` exits before any session
        # starts, so no extension (pi-subagents' worktree reaper included) loads. allowScripts is
        # name-only so updates stay trusted; npm ignores an .npmrc policy once package.json has one.
        home.activation.piExtensions = lib.mkIf (!fromNix) (
          lib.hm.dag.entryAfter [ "writeBoundary" "piInstallPackages" "piRetiredPackages" ] ''
            piNpm="$HOME/.pi/agent/npm/package.json"
            if [ -f "$piNpm" ]; then
              ${pkgs.jq}/bin/jq --argjson allow '${
                builtins.toJSON (
                  lib.genAttrs [
                    "pi-rtk-optimizer"
                    "tree-sitter-bash"
                    "esbuild"
                    "protobufjs"
                    "@google/genai"
                  ] (_: true)
                )
              }' '.allowScripts = $allow' "$piNpm" >"$piNpm.tmp" && mv "$piNpm.tmp" "$piNpm"
            fi
            if [ -z "''${DRY_RUN:-}" ]; then
              NODE_EXTRA_CA_CERTS="${cfg.caBundleFile}" PATH="${pkgs.nodejs}/bin:${pkgs.git}/bin:$PATH" \
                "${pkgs.coreutils}/bin/timeout" 300 ${piPackage}/bin/pi update --extensions ||
                echo "WARNING: pi update --extensions failed or timed out; run it manually" >&2
            fi
          ''
        );

        # Nix-managed keys win on every switch; keys written at runtime survive.
        # Runs before piInstallPackages, which also writes the file.
        home.activation.piSettings = lib.hm.dag.entryBetween [ "piInstallPackages" ] [ "linkGeneration" ] ''
          settings="$HOME/.pi/agent/settings.json"
          if [ -z "''${DRY_RUN:-}" ]; then
            mkdir -p "$(dirname "$settings")"
            if [ -L "$settings" ] || [ ! -f "$settings" ]; then
              rm -f "$settings"
              echo '{}' >"$settings"
            fi
            ${pkgs.jq}/bin/jq --slurpfile nix ${config.home.file.".pi/agent/settings.json".source} \
              '. * $nix[0]' "$settings" >"$settings.tmp" && mv "$settings.tmp" "$settings" || rm -f "$settings.tmp"
          fi
        '';

        # Runs after piInstallPackages and before piExtensions so pi update never sees a retired package.
        home.activation.piRetiredPackages = lib.mkIf (!fromNix) (
          lib.hm.dag.entryAfter [ "writeBoundary" "piInstallPackages" ] ''
            settings="$HOME/.pi/agent/settings.json"
            if [ -z "''${DRY_RUN:-}" ] && [ -f "$settings" ] && [ ! -L "$settings" ]; then
              ${pkgs.jq}/bin/jq --argjson retired ${lib.escapeShellArg (builtins.toJSON retiredSpecs)} \
                -f ${./pi-retired.jq} "$settings" >"$settings.tmp" && mv "$settings.tmp" "$settings" || rm -f "$settings.tmp"
            fi
          ''
        );

        # Nix owns the pix-optimizer levels in pix.json; a /pix change lasts until the next switch.
        # pix writes the file at run time, so it stays a regular file and other keys survive.
        home.activation.piPixOptimizer = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
          pix="$HOME/.pi/agent/pix.json"
          if [ -z "''${DRY_RUN:-}" ]; then
            mkdir -p "$(dirname "$pix")"
            . ${./pix-apply.sh}
            pix_apply ${pkgs.jq}/bin/jq ${./pix-merge.jq} "$pix"
          fi
        '';

        # Copied, not symlinked from the store: the in-session /permission-system toggle rewrites this
        # file, and each switch resets it to the checked-in policy. Nix JSON generation would also
        # sort keys, and rule precedence follows order (last match wins).
        home.activation.piPermissionPolicy = lib.hm.dag.entryAfter [ "writeBoundary" ] (
          ''
            policy="$HOME/.pi/agent/extensions/pi-permission-system/config.json"
            run ${pkgs.coreutils}/bin/rm -f "$policy"
            run ${pkgs.coreutils}/bin/install -D -m 0644 \
              ${policyFile} "$policy"
          ''
          + lib.optionalString (extraRules != [ ]) ''
            # Extra rules go after the checked-in rules of their section (last match wins).
            # A failure aborts the activation: the checked-in policy alone would be weaker than configured.
            if [ -z "''${DRY_RUN:-}" ]; then
              if ! ${pkgs.jq}/bin/jq --argjson extra ${lib.escapeShellArg (builtins.toJSON extraRules)} \
                ${lib.escapeShellArg policyFilter} "$policy" >"$policy.tmp"; then
                ${pkgs.coreutils}/bin/rm -f "$policy.tmp"
                echo "pi-permission-system: appending the extra rules failed" >&2
                exit 1
              fi
              ${pkgs.coreutils}/bin/mv "$policy.tmp" "$policy"
            fi
          ''
        );
      };
    };
}
