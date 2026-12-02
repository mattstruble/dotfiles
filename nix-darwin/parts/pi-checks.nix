# Evaluation checks for the pi aspect on aarch64-linux: reference compositions
# of a consumer that imports only inputs.self.homeModules.pi, with no
# extraSpecialArgs, no sops settings and no import-from-derivation.
#
# Each check is an aarch64-linux runCommand whose text holds the activation
# package's drvPath with its string context discarded. Forcing that text
# evaluates the whole home-manager configuration, but never realises the
# activation package, so `nix eval .#checks.aarch64-linux.<name>.drvPath` works
# from a Mac without a Linux builder. Only evaluation avoids the builder:
# building a check (`nix build`, `nix flake check --all-systems`) needs an
# aarch64-linux builder, and on aarch64-linux it is a trivial local build.
{ inputs, lib, ... }:
let
  system = "aarch64-linux";

  pkgs = import inputs.nixpkgs {
    inherit system;
    config.allowUnfree = true;
  };

  piSource = inputs.self.packages.${system}.pi-source;
  piNpm = inputs.self.packages.${system}.pi-npm-packages;

  mkHome =
    extraModules:
    inputs.home-manager.lib.homeManagerConfiguration {
      inherit pkgs;
      modules = [
        inputs.self.homeModules.pi
        {
          # Placeholders: the consumer owns these.
          home.username = "sandbox";
          home.homeDirectory = "/home/sandbox";
          home.stateVersion = "25.05";
        }
      ]
      ++ extraModules;
    };

  # Out-of-store links are home.file entries whose source is the derivation of
  # home-manager's mkOutOfStoreSymlink, `ln -s '<target>' $out`. Its
  # buildCommand is readable without building anything.
  linkPrefix = "ln -s ";
  linkSuffix = " $out";
  isOutOfStoreLink = f: f.enable && lib.hasPrefix linkPrefix (f.source.buildCommand or "");
  linkTarget =
    f:
    lib.removeSuffix "'" (
      lib.removePrefix "'" (
        lib.removeSuffix linkSuffix (lib.removePrefix linkPrefix f.source.buildCommand)
      )
    );

  # Every out-of-store link target must be inside pi-source and exist in it.
  # pi-source is not built: its filtered source tree (passthru.src) holds the
  # same files, and that tree is in the store at evaluation time.
  checkLinks =
    config:
    let
      links = lib.filter isOutOfStoreLink (lib.attrValues config.home.file);
      root = builtins.unsafeDiscardStringContext "${piSource}/";
      problems = lib.concatMap (
        f:
        let
          # Context discarded: pathExists on a string that refers to the unbuilt
          # pi-source derivation would realise it.
          target = builtins.unsafeDiscardStringContext (linkTarget f);
          rel = lib.removePrefix root target;
        in
        if !lib.hasPrefix root target then
          [ "${f.target}: ${target} is not inside pi-source" ]
        else if !builtins.pathExists "${piSource.src}/${rel}" then
          [ "${f.target}: ${rel} does not exist in pi-source" ]
        else
          [ ]
      ) links;
    in
    if links == [ ] then
      throw "pi-sandbox: no out-of-store links found; the link check would pass vacuously"
    else if problems != [ ] then
      throw "pi-sandbox: bad out-of-store links:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  # With programs.pi-extensions.packages.fromNix on, nothing installs from npm
  # at activation and every path into the packages is a store path.
  checkNixPackages =
    config:
    let
      activation = config.home.activation;
      scripts = lib.concatStringsSep "\n" (lib.mapAttrsToList (_: e: e.data) activation);
      npmCalls = lib.filter (s: lib.hasInfix s scripts) [
        "pi install"
        "pi update"
        "npm "
      ];
      pkgs' = config.programs.ai-agents.pi.config.packages;
      childPaths = map (e: e.path) config.programs.pi-extensions.childExtensions;
      npmChildren = lib.filter (
        p: lib.hasInfix "pi-rtk-optimizer" p || lib.hasInfix "pi-permission-system" p
      ) childPaths;
      fetcher = config.programs.ai-agents.pi.config.subagents.agentOverrides.fetcher.extensions;
      webAccess = lib.filter (p: lib.hasInfix "pi-web-access" p) fetcher;
      isStorePath = lib.hasPrefix "/nix/store/";
      versions = piNpm.versions;
      expectedNames = lib.attrNames versions;
      problems =
        lib.optional (
          config.programs.ai-agents.pi.packages != [ ]
        ) "programs.ai-agents.pi.packages is not empty"
        ++ lib.optional (activation ? piInstallPackages) "home.activation.piInstallPackages is defined"
        ++ lib.optional (activation ? piExtensions) "home.activation.piExtensions is defined"
        ++ map (s: "the activation scripts contain '${s}'") npmCalls
        ++ lib.optional (
          pkgs' == [ ] || !lib.all isStorePath pkgs'
        ) "settings packages are not all store paths: ${builtins.toJSON pkgs'}"
        ++
          lib.optional (lib.length npmChildren != 2 || !lib.all isStorePath npmChildren)
            "pi-rtk-optimizer and pi-permission-system child extensions are not store paths: ${builtins.toJSON npmChildren}"
        ++ lib.optional (
          lib.length webAccess != 1 || !lib.all isStorePath webAccess
        ) "the fetcher's pi-web-access extension is not a store path: ${builtins.toJSON webAccess}"
        # pi-caffeinate has no Linux build; the other eleven are in the derivation.
        ++ lib.optional (
          lib.length expectedNames != 11 || versions ? "@narumitw/pi-caffeinate"
        ) "the derivation's package list is not the eleven Linux packages: ${builtins.toJSON versions}"
        ++ lib.optional (
          lib.length pkgs' != lib.length expectedNames
        ) "settings packages are not the derivation's packages";
    in
    if problems != [ ] then
      throw "pi-sandbox: packages.fromNix:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  # The bd wrapper exports the server port when services.beads-dolt.port is not
  # the default; with the defaults it exports none.
  checkBdWrapper =
    config:
    let
      text = config.home.file.".local/bin/bd".text;
    in
    if !lib.hasInfix "export BEADS_DOLT_PORT=3309\n" text then
      throw "pi-sandbox: the bd wrapper does not export BEADS_DOLT_PORT=3309"
    else
      true;

  # The memory client config carries the gateway URL, the arm and the name of
  # the token's env var, never a token value.
  checkMemoryClient =
    config:
    let
      file = config.home.file.".config/memory-gateway/client.json" or null;
      json = if file == null then null else builtins.fromJSON file.text;
      problems =
        if json == null then
          [ "no ~/.config/memory-gateway/client.json is generated" ]
        else
          lib.optional (json.gatewayUrl != "http://memory-gateway.invalid:8010") "gatewayUrl is ${json.gatewayUrl}"
          ++ lib.optional (json.injectArm != "graphiti") "injectArm is ${json.injectArm}"
          ++ lib.optional (
            (json.tokenEnv or null) == null && (json.tokenFile or null) == null
          ) "neither tokenEnv nor tokenFile is set"
          ++ lib.optional (lib.any (k: lib.hasPrefix "token" k && k != "tokenEnv" && k != "tokenFile") (
            lib.attrNames json
          )) "the file carries a token key";
    in
    if problems != [ ] then
      throw "pi-sandbox: memory client.json:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  # The knowledge-base config carries the wiki path and has auto-push off.
  checkKnowledgeBase =
    config:
    let
      file = config.home.file.".config/knowledge-base/config.json" or null;
      json = if file == null then null else builtins.fromJSON file.text;
    in
    if json == null then
      throw "pi-sandbox: no ~/.config/knowledge-base/config.json is generated"
    else if json.wikiPath != "/home/sandbox/llm-wiki-snapshot" || json.autoPush != false then
      throw "pi-sandbox: knowledge-base config is ${builtins.toJSON json}"
    else
      true;

  # With programs.pi-extensions.runtimeTools.enable on, home.packages holds a
  # package for each binary pi, its extensions and its packages run, and every
  # package is available on aarch64-linux. Nothing is built: the package's
  # meta.mainProgram names its binary. basedpyright also ships
  # basedpyright-langserver, the command lsp-config.json runs.
  runtimeBinaries = [
    "pi"
    "dolt"
    "node"
    "git"
    "rg"
    "ast-grep"
    "rtk"
    "nixd"
    "bash-language-server"
    "lua-language-server"
    "yaml-language-server"
    "basedpyright"
    "ruff"
    "vtsls"
  ];
  #
  # bd is not among them: the packaged bd stays out of home.packages, so the only
  # bd on PATH is the wrapper at ~/.local/bin/bd, and ~/.local/bin is the first
  # home.sessionPath entry. A raw bd in the profile would run without store
  # resolution wherever ~/.nix-profile/bin precedes ~/.local/bin.
  checkRuntimeTools =
    config:
    let
      packages = config.home.packages;
      wrapper = config.home.file.".local/bin/bd" or null;
      rawBd = lib.filter (p: (p.meta.mainProgram or null) == "bd" || (p.pname or null) == "beads") packages;
      sessionPath = config.home.sessionPath;
      mainProgram = p: p.meta.mainProgram or null;
      missing = lib.filter (b: !lib.any (p: mainProgram p == b) packages) runtimeBinaries;
      unavailable = lib.filter (
        p: lib.elem (mainProgram p) runtimeBinaries && !lib.meta.availableOn pkgs.stdenv.hostPlatform p
      ) packages;
    in
    if rawBd != [ ] then
      throw "pi-sandbox: home.packages holds a raw bd that can shadow the wrapper: ${lib.concatMapStringsSep ", " (p: p.name) rawBd}"
    else if wrapper == null || !wrapper.enable || !wrapper.executable then
      throw "pi-sandbox: ~/.local/bin/bd is not an enabled executable wrapper"
    else if sessionPath == [ ] || lib.head sessionPath != "${config.home.homeDirectory}/.local/bin" then
      throw "pi-sandbox: ~/.local/bin is not the first home.sessionPath entry: ${builtins.toJSON sessionPath}"
    else if missing != [ ] then
      throw "pi-sandbox: home.packages lacks a package for: ${lib.concatStringsSep ", " missing}"
    else if unavailable != [ ] then
      throw "pi-sandbox: not available on ${system}: ${lib.concatMapStringsSep ", " (p: p.name) unavailable}"
    else
      true;

  # Literal placeholders that a consumer's proxy replaces; the only credential-
  # like strings the composition may carry.
  credentialPlaceholders = [ "placeholder-replaced-by-proxy" ];

  # One line is a credential when it holds a well-known token shape, a bearer
  # token, or a key/token/secret/password assignment whose value is a long
  # literal or a `!command`. A value that starts with / is a path (a tokenFile,
  # a store path), not a literal, and the long-literal rule skips it.
  credentialPatterns = [
    ".*-----BEGIN [A-Z ]*PRIVATE KEY-----.*"
    ".*eyJ[A-Za-z0-9_-]+[.]eyJ[A-Za-z0-9_-]+[.][A-Za-z0-9_-]+.*"
    ".*(AKIA|ASIA)[A-Z0-9]{16}.*"
    ".*(ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}.*"
    ".*github_pat_[A-Za-z0-9_]{20,}.*"
    ".*xox[abprs]-[A-Za-z0-9-]{8,}.*"
    ".*sk-[A-Za-z0-9_-]{20,}.*"
    ".*[Bb]earer +[A-Za-z0-9._~+/=-]{16,}.*"
    ".*([Kk]ey|[Tt]oken|[Ss]ecret|[Pp]assword|[Cc]ommand)[A-Za-z_]*[\"']? *[=:] *[\"']?![^ ].*"
    ".*([Kk]ey|[Tt]oken|[Ss]ecret|[Pp]assword)[A-Za-z_]*[\"']? *[=:] *[\"']?[A-Za-z0-9_+=-][A-Za-z0-9_./+=-]{23,}.*"
  ];

  # Generated JSON configs take their content from option values, not from
  # home.file text (json.generate gives a store source with text null; the pi
  # settings.json is merged from a store path at activation). The values behind
  # them are scanned as `key: value` lines, one per string leaf. In these a
  # value that starts with `!` is a command pi runs to obtain a credential.
  leaves =
    path: key: v:
    if lib.isString v then
      [ { inherit path key v; } ]
    else if lib.isDerivation v then
      [ { inherit path key; v = "${v}"; } ]
    else if lib.isAttrs v then
      lib.concatLists (lib.mapAttrsToList (k: leaves "${path}.${k}" k) v)
    else if lib.isList v then
      lib.concatLists (lib.imap0 (i: leaves "${path}.${toString i}" key) v)
    else
      [ ];
  sourceText = name: v: {
    inherit name;
    text = lib.concatMapStringsSep "\n" (l: "${l.key}: ${l.v}") (leaves name "" v);
    extraPatterns = [ "[^:]*: *![^ ].*" ];
  };

  # Every home.file text, every activation script and the option values behind
  # the generated configs (mcp.json, settings.json, the workflow and subagent
  # settings, the pi-extensions settings): no sops, no /run/secrets, no
  # `!command` credential, no credential string outside the placeholder
  # allowlist.
  checkNoCredentials =
    config:
    let
      fileTexts = lib.concatMap (
        f: lib.optional (f.enable && (f.text or null) != null) { name = f.target; text = f.text; }
      ) (lib.attrValues config.home.file);
      activationTexts = lib.mapAttrsToList (n: e: {
        name = "activation ${n}";
        text = e.data;
      }) config.home.activation;
      pi = config.programs.ai-agents.pi;
      sourceTexts = lib.mapAttrsToList sourceText {
        # mcp.json drops the nix-only sandbox attribute.
        "programs.pi-mcp.servers" = lib.mapAttrs (_: s: removeAttrs s [ "sandbox" ]) config.programs.pi-mcp.servers;
        "programs.pi-extensions.mcp.rendered" = config.programs.pi-extensions.mcp.rendered;
        "programs.ai-agents.pi.config" = pi.config;
        "programs.ai-agents.pi.packages" = pi.packages;
        "programs.pi-workflows.settings" = config.programs.pi-workflows.settings;
        "programs.pi-subagents.config" = config.programs.pi-subagents.config;
        "programs.pi-extensions" = config.programs.pi-extensions;
      };
      texts = fileTexts ++ activationTexts ++ sourceTexts;
      strip = lib.replaceStrings credentialPlaceholders (map (_: "") credentialPlaceholders);
      problems = lib.concatMap (
        t:
        let
          text = builtins.unsafeDiscardStringContext t.text;
          lines = lib.splitString "\n" (strip text);
        in
        map (s: "${t.name} contains '${s}'") (
          lib.filter (s: lib.hasInfix s text) [
            "sops"
            "/run/secrets"
          ]
        )
        ++ lib.concatMap (
          l:
          lib.optional (lib.any (re: builtins.match re l != null) (credentialPatterns ++ t.extraPatterns or [ ]))
            "${t.name} has a credential-like line: ${l}"
        ) lines
      ) texts;
    in
    if texts == [ ] then
      throw "pi-sandbox: no texts found; the credential check would pass vacuously"
    else if problems != [ ] then
      throw "pi-sandbox: credentials in the composition:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  proxyUrl = "http://mcp-proxy.invalid/mcp";
  modelProxyUrl = "http://model-proxy.invalid/v1";
  searxngUrl = "http://searxng.invalid:8080";
  extractorUrl = "http://extractor.invalid:3002";

  # The model provider points at the model proxy and carries a literal
  # placeholder from the allowlist as its key.
  checkModels =
    config:
    let
      file = config.home.file.".pi/agent/models.json" or null;
      json = if file == null then null else builtins.fromJSON file.text;
      providers = if json == null then { } else json.providers or { };
      problems =
        lib.optional (providers == { }) "no provider in ~/.pi/agent/models.json"
        ++ lib.concatLists (
          lib.mapAttrsToList (
            n: p:
            lib.optional (p.baseUrl or null != modelProxyUrl) "${n}: baseUrl is ${p.baseUrl or "unset"}"
            ++ lib.optional (!lib.elem (p.apiKey or null) credentialPlaceholders) "${n}: apiKey is not an allowlisted placeholder"
          ) providers
        );
    in
    if problems != [ ] then
      throw "pi-sandbox: models.json:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  # Verifier-off: decider.json says so, and session-name.json does not name
  # decider/default in renameModels.
  checkDeciderOff =
    config:
    let
      decider = builtins.fromJSON config.home.file.".pi/agent/decider.json".text;
      sessionName = builtins.fromJSON config.home.file.".pi/agent/configs/session-name.json".text;
      problems =
        lib.optional ((decider.enabled or true) != false) "decider.json does not set enabled = false"
        ++ lib.optional (
          lib.elem "decider/default" (sessionName.renameModels or [ ])
        ) "session-name.json renameModels names decider/default";
    in
    if problems != [ ] then
      throw "pi-sandbox: decider off:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  # web-search.json carries the SearXNG URL, the extractor URL (firecrawl or
  # crawl4ai, by extractorKind) and allowHttpBaseUrls.
  checkWebSearch =
    config:
    let
      json = builtins.fromJSON config.home.file.".pi/agent/web-search.json".text;
      crawlJson = builtins.fromJSON crawl4ai.config.home.file.".pi/agent/web-search.json".text;
      problems =
        lib.optional ((json.searxngBaseUrl or null) != searxngUrl) "searxngBaseUrl is ${json.searxngBaseUrl or "unset"}"
        ++ lib.optional ((json.firecrawlBaseUrl or null) != extractorUrl) "firecrawlBaseUrl is ${json.firecrawlBaseUrl or "unset"}"
        ++ lib.optional ((json.allowHttpBaseUrls or false) != true) "allowHttpBaseUrls is not true"
        ++ lib.optional (
          (crawlJson.crawl4aiBaseUrl or null) != extractorUrl
        ) "crawl4aiBaseUrl is not set with extractorKind = crawl4ai"
        ++ lib.optional (
          crawlJson ? firecrawlBaseUrl
        ) "firecrawlBaseUrl is set with extractorKind = crawl4ai";
    in
    if problems != [ ] then
      throw "pi-sandbox: web-search.json:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  # Every server with a url points at the proxy, the Rex community server is
  # absent, no server runs through npx or uvx, and mcp.json renders the routed
  # servers.
  checkMcp =
    config:
    let
      servers = config.programs.pi-extensions.mcp.rendered;
      withUrl = lib.filterAttrs (_: s: s ? url) servers;
      launchers = [
        "npx"
        "uvx"
      ];
      runsFetcher =
        s:
        s ? command && lib.elem (baseNameOf s.command) launchers;
      problems =
        lib.mapAttrsToList (n: s: "${n} has url ${s.url}") (
          lib.filterAttrs (n: s: s.url != "${proxyUrl}/${n}") withUrl
        )
        ++ lib.mapAttrsToList (n: s: "${n} sends headers ${builtins.toJSON s.headers}") (
          lib.filterAttrs (
            _: s: (s.headers or { }) != { Authorization = "Bearer placeholder-replaced-by-proxy"; }
          ) withUrl
        )
        # Covers the aspect alone; checkRexCommunity covers it with rex.nix.
        ++ lib.optional (servers ? superlogical) "superlogical is present"
        ++ lib.mapAttrsToList (n: _: "${n} runs uvx or npx") (lib.filterAttrs (_: runsFetcher) servers)
        ++ lib.mapAttrsToList (n: _: "${n} carries a sandbox attribute") (
          lib.filterAttrs (_: s: s ? sandbox) servers
        )
        ++ lib.optional (!(servers ? context7 && servers ? nixos)) "context7 or nixos is missing"
        ++ lib.optional (
          lib.hasPrefix "/nix/store/" (servers.nixos.command or "") == false
        ) "the nixos server does not run a store binary";
    in
    if withUrl == { } then
      throw "pi-sandbox: mcp.json has no server with a url; the proxy check would pass vacuously"
    else if problems != [ ] then
      throw "pi-sandbox: mcp.json:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  # Extra permission rules: the policy is copied verbatim from pi-source, and
  # the consumer's rules are appended by the jq step that follows the copy.
  extraPolicyRules = [
    {
      section = "external_directory_write";
      pattern = "/home/sandbox/workspace/**";
      action = "allow";
    }
  ];
  # The sandbox's wikiPath is not the default, so the aspect adds an allow rule
  # for it before the consumer's rules.
  wikiPolicyRule = {
    section = "external_directory_write";
    pattern = "/home/sandbox/llm-wiki-snapshot/**";
    action = "allow";
  };
  policyRules = [ wikiPolicyRule ] ++ extraPolicyRules;
  checkPermissionPolicy =
    config:
    let
      script = builtins.unsafeDiscardStringContext config.home.activation.piPermissionPolicy.data;
      rel = "pi/.pi/agent/extensions/pi-permission-system/config.json";
      installed = builtins.unsafeDiscardStringContext "${piSource}/${rel}";
      # The text after the one copy of the checked-in file.
      afterCopy = lib.splitString "${installed} " script;
      sameFile = builtins.readFile "${piSource.src}/${rel}" == builtins.readFile ../../${rel};
      problems =
        lib.optional (!sameFile) "pi-source does not hold the checked-in policy"
        ++ lib.optional (
          lib.length afterCopy != 2
        ) "the policy is not copied exactly once from ${installed}"
        ++ lib.optional (
          lib.length afterCopy == 2
          && !(
            lib.hasInfix "--argjson extra ${lib.escapeShellArg (builtins.toJSON policyRules)}" (
              lib.elemAt afterCopy 1
            )
            && lib.hasInfix "del(.[$r.pattern]) + {($r.pattern): $r.action}" (lib.elemAt afterCopy 1)
          )
        ) "the extra rules are not appended after the copy";
    in
    if problems != [ ] then
      throw "pi-sandbox: permission policy:\n${lib.concatStringsSep "\n" problems}"
    else
      true;

  # The system prompt names the configured wiki, not ~/llm-wiki: with memory
  # mode inject it is the agent's only route to the wiki index.
  checkSystemPrompt =
    config:
    let
      text = config.home.file.".pi/agent/SYSTEM.md".source.text or null;
    in
    if text == null then
      throw "pi-sandbox: SYSTEM.md is not rendered into the store for a non-default wikiPath"
    else if !lib.hasInfix "/home/sandbox/llm-wiki-snapshot/INDEX.md" text || lib.hasInfix "llm-wiki/" text then
      throw "pi-sandbox: SYSTEM.md does not point at the configured wikiPath"
    else
      true;

  mkCheck =
    name: home: extraText:
    pkgs.runCommand "pi-${name}-eval" { } ''
      # drvPath of ${name}'s activation package, context discarded on purpose.
      echo ${builtins.unsafeDiscardStringContext home.activationPackage.drvPath} >$out
      ${extraText}
    '';

  sandbox = mkHome [
    (
      { ... }:
      {
        # Sandbox values that exist today.
        programs.dotfiles.path = "${piSource}";

        # Model proxy: a placeholder base URL and a literal placeholder key that
        # the proxy replaces.
        home.file.".pi/agent/models.json".text = builtins.toJSON {
          providers.proxy = {
            baseUrl = modelProxyUrl;
            api = "openai-completions";
            apiKey = builtins.head credentialPlaceholders;
            models = [ { id = "placeholder-model"; } ];
          };
        };

        # The server of this pod listens on another port; the bd wrapper passes it on.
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
        # placeholder by the session's credential; the Rex community server is
        # off.
        programs.pi-extensions.mcp = {
          inherit proxyUrl;
          credentialPlaceholder = "placeholder-replaced-by-proxy";
          rexCommunity.enable = false;
        };

        # The pod has no other source for the tools that pi and its packages run.
        programs.pi-extensions.runtimeTools.enable = true;

        # Subagents write to the workspace of the pod.
        programs.pi-extensions.permission-policy.extraRules = extraPolicyRules;

        # No decision server in the pod: skill-router uses its rule fallback and
        # session-name drops decider/default from renameModels.
        programs.pi-extensions.decider.enable = false;

        # In-cluster search and extraction services (plain http).
        programs.pi-extensions.web-search = {
          searxngBaseUrl = searxngUrl;
          extractorBaseUrl = extractorUrl;
          allowHttpBaseUrls = true;
        };
      }
    )
  ];

  defaults = mkHome [ ];

  # modules/rex.nix adds the superlogical server unless
  # programs.pi-extensions.mcp.rexCommunity.enable is off. checkMcp's absence
  # assertion on the sandbox covers the aspect alone (rex.nix is not imported
  # there), so these two compositions import it: one with the option on, which
  # must carry the server, and one with it off, which must not.
  mkRex =
    enable:
    mkHome [
      ../modules/rex.nix
      {
        programs.dotfiles.path = "${piSource}";
        programs.pi-extensions.mcp.rexCommunity.enable = enable;
      }
    ];
  rexOn = mkRex true;
  rexOff = mkRex false;
  checkRexCommunity =
    let
      has = h: h.config.programs.pi-extensions.mcp.rendered ? superlogical;
    in
    if !has rexOn then
      throw "pi-sandbox: rex.nix with rexCommunity on does not add superlogical; the absence check would pass vacuously"
    else if has rexOff then
      throw "pi-sandbox: superlogical is present with rexCommunity.enable = false"
    else
      true;

  # The same extractor URL with the Crawl4AI API: web-search.json carries it as
  # crawl4aiBaseUrl, not firecrawlBaseUrl.
  crawl4ai = mkHome [
    {
      programs.pi-extensions.web-search = {
        extractorBaseUrl = extractorUrl;
        extractorKind = "crawl4ai";
      };
    }
  ];
in
{
  flake.checks.${system} = {
    pi-sandbox = mkCheck "sandbox" sandbox ''
      # Forces the link check (a throw fails the evaluation).
      echo ${lib.boolToString (checkLinks sandbox.config)} >/dev/null
      # Forces the packages check.
      echo ${lib.boolToString (checkNixPackages sandbox.config)} >/dev/null
      # Forces the bd wrapper check.
      echo ${lib.boolToString (checkBdWrapper sandbox.config)} >/dev/null
      # Forces the memory client config check.
      echo ${lib.boolToString (checkMemoryClient sandbox.config)} >/dev/null
      # Forces the knowledge-base config check.
      echo ${lib.boolToString (checkKnowledgeBase sandbox.config)} >/dev/null
      # Forces the system prompt check.
      echo ${lib.boolToString (checkSystemPrompt sandbox.config)} >/dev/null
      # Forces the model provider check.
      echo ${lib.boolToString (checkModels sandbox.config)} >/dev/null
      # Forces the verifier-off check.
      echo ${lib.boolToString (checkDeciderOff sandbox.config)} >/dev/null
      # Forces the web-search check.
      echo ${lib.boolToString (checkWebSearch sandbox.config)} >/dev/null
      # Forces the MCP routing check.
      echo ${lib.boolToString (checkMcp sandbox.config)} >/dev/null
      # Forces the Rex community server check (rex.nix on and off).
      echo ${lib.boolToString checkRexCommunity} >/dev/null
      # Forces the permission policy check.
      echo ${lib.boolToString (checkPermissionPolicy sandbox.config)} >/dev/null
      # Forces the runtime tools check.
      echo ${lib.boolToString (checkRuntimeTools sandbox.config)} >/dev/null
      # Forces the credential check over every home.file text and activation script.
      echo ${lib.boolToString (checkNoCredentials sandbox.config)} >/dev/null
    '';
    pi-defaults = mkCheck "defaults" defaults ''
      # Defaults: the bd wrapper exports no server settings.
      echo ${
        lib.boolToString (
          !lib.any (v: lib.hasInfix "export ${v}=" defaults.config.home.file.".local/bin/bd".text) [
            "BEADS_DOLT_PORT"
            "BEADS_SERVER_DATA"
          ]
          || throw "pi-defaults: the bd wrapper exports server settings with default options"
        )
      } >/dev/null
      # Defaults: the system prompt stays an out-of-store link and the policy
      # gets no wiki rule.
      echo ${
        lib.boolToString (
          isOutOfStoreLink defaults.config.home.file.".pi/agent/SYSTEM.md"
          && !lib.hasInfix "--argjson extra" (
            builtins.unsafeDiscardStringContext defaults.config.home.activation.piPermissionPolicy.data
          )
          || throw "pi-defaults: the system prompt or the policy changed with the default wikiPath"
        )
      } >/dev/null
      # Defaults: runtimeTools is off, so no runtime tool package is added.
      echo ${
        lib.boolToString (
          !lib.any (p: lib.elem (p.meta.mainProgram or null) runtimeBinaries) defaults.config.home.packages
          || throw "pi-defaults: home.packages holds runtime tools with default options"
        )
      } >/dev/null
    '';
  };
}
