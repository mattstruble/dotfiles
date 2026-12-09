# Rex (superlogical) integration.
#
# Rex puts its own bin directory first on PATH and exports it as REX_BIN_DIR,
# but nix-darwin resets PATH to a fixed list in login shells and drops it.
# Re-prepend it late in .zshrc. Do not use home.sessionPath for this.
{ config, lib, pkgs, ... }:

let
  home = config.home.homeDirectory;
  dotfiles = config.programs.dotfiles.path;
in
{
  options.programs.rex-app.cliPath = lib.mkOption {
    type = lib.types.str;
    readOnly = true;
    internal = true;
    default = "${home}/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex";
    description = "Path to the Rex app CLI (macOS only). Contains spaces: callers must quote it.";
  };

  config = {
    programs.zsh.initContent = lib.mkOrder 1500 ''
      if [ -n "$REX_BIN_DIR" ]; then export PATH="$REX_BIN_DIR:$PATH"; fi
    '';

    # Link only init.lua; Rex writes its own files in ~/.config/rex.
    xdg.configFile."rex/init.lua".source =
      config.lib.file.mkOutOfStoreSymlink "${dotfiles}/rex/.config/rex/init.lua";

    # Rex writes ~/.config/rex/ssh_config (terminfo guard). ssh ignores an
    # Include of a missing file, so this is safe without Rex.
    programs.ssh.includes = [ "${home}/.config/rex/ssh_config" ];

    programs.pi-mcp.servers.superlogical = lib.mkIf config.programs.pi-extensions.mcp.rexCommunity.enable {
      url = "https://www.superlogical.com/rex/community-mcp";
      description = "Search Rex docs, changelog and Rex Beta Discord discussions (community content, untrusted).";
    };

    # Kitty-equivalent Rex preferences. Key names come from the Rex app
    # internals and may change between Rex updates. HM writes them with
    # `defaults import` of a generated plist, so dotted names stay flat keys.
    # Workspace.darkThemeID and Workspace.customThemes are owned by theme
    # activation; do not pin them here.
    targets.darwin.defaults."com.superlogical.rex" = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin {
      "Workspace.terminalFontName" = "Iosevka Nerd Font Mono";
      "Workspace.terminalFontPointSize" = 15.0;
      "Workspace.terminalFontStyle" = "Regular";
      # Ghostty's font-thicken; approximates Kitty's heavier macOS text rendering.
      "Workspace.terminalFontSmoothing" = true;
      "Workspace.terminalPaddingX" = 5.0;
      "Workspace.terminalPaddingY" = 5.0;
      "Workspace.terminalCursorStyle" = "bar";
      "Workspace.terminalCursorBlinkUsesCustomInterval" = true;
      "Workspace.terminalCursorBlinkIntervalMilliseconds" = 500;
      "Workspace.cursorShadersEnabled" = true;
      "Workspace.cursorShader" = "gradient";
      "Workspace.terminalOptionKeyBehavior" = "actsAsAlt";
      "Workspace.terminalCopyOnSelect" = true;
      "Workspace.terminalUsesDisplayP3" = true;
      "Workspace.showsActivePaneBorder" = true;
      "Workspace.activePaneBorderColor" = "magenta";
      "Workspace.inactivePaneFadeMode" = "both";
      "Workspace.interfaceStyle" = "useTheme";
      "Workspace.usesPaneGlass" = false;
      "Workspace.paneDensity" = "comfortable";
      "Workspace.tabStyle" = "horizontal";
      "Workspace.tabBarEdge" = "top";
      "Workspace.sidebarPosition" = "left";
      "Workspace.playsProgramActivitySounds" = false;
      "Workspace.showsProgramActivityNotifications" = false;
      "rex.agents.names-sessions" = true;
    };

    # Rex may overwrite pinned settings while running. Never fails activation.
    home.activation.warnIfRexRunning = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin (
      lib.hm.dag.entryBefore [ "setDarwinDefaults" ] ''
        if /usr/bin/pgrep -qx Rex; then
          echo "WARNING: rex defaults: Rex is running; it may overwrite pinned settings until restarted" >&2
        fi
      ''
    );

    # Upsert the bamboo theme into Workspace.customThemes (matched by id, other
    # themes preserved) and select it as the dark theme. The theme file is read
    # from the live checkout, not the store. Never fails activation.
    home.activation.rexTheme = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin (
      lib.hm.dag.entryAfter [ "writeBoundary" "setDarwinDefaults" ] ''
        rex_theme_file="${dotfiles}/rex/themes/bamboo.json"
        if [ ! -f "$rex_theme_file" ]; then
          echo "WARNING: rex theme: $rex_theme_file not found; skipping" >&2
        elif rex_theme_actions="$(${pkgs.python3}/bin/python3 ${./rex/theme-upsert.py} "$rex_theme_file" com.superlogical.rex)"; then
          while IFS=$'\t' read -r rex_theme_kind rex_theme_value; do
            case "$rex_theme_kind" in
              themes)
                run /usr/bin/defaults write com.superlogical.rex Workspace.customThemes -data "$rex_theme_value" \
                  || echo "WARNING: rex theme: writing Workspace.customThemes failed" >&2
                ;;
              dark)
                run /usr/bin/defaults write com.superlogical.rex Workspace.darkThemeID -string "$rex_theme_value" \
                  || echo "WARNING: rex theme: writing Workspace.darkThemeID failed" >&2
                ;;
            esac
          done <<< "$rex_theme_actions"
        else
          echo "WARNING: rex theme: merging $rex_theme_file failed; skipping" >&2
        fi
      ''
    );

    # Have Rex install its own pi skill (~/.agents/skills/rex/SKILL.md, read
    # natively by pi), then link it into the skill-router catalog. Skipped
    # silently when Rex is not installed. Never fails activation.
    home.activation.rexSkill = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin (
      lib.hm.dag.entryAfter [ "linkGeneration" ] ''
        rex_cli="${config.programs.rex-app.cliPath}"
        if [ -x "$rex_cli" ]; then
          rex_skill_rc=0
          run "${pkgs.coreutils}/bin/timeout" 20 "$rex_cli" skill setup --agent pi --session-naming --autostart=false || rex_skill_rc=$?
          if [ "$rex_skill_rc" -eq 124 ]; then
            echo "WARNING: rex skill: setup timed out after 20s" >&2
          elif [ "$rex_skill_rc" -ne 0 ]; then
            echo "WARNING: rex skill: setup exited $rex_skill_rc" >&2
          fi
          if [ -f "$HOME/.agents/skills/rex/SKILL.md" ]; then
            { run mkdir -p "$HOME/.pi/agent/skill-profiles/all" \
              && run ln -snf "$HOME/.agents/skills/rex" "$HOME/.pi/agent/skill-profiles/all/rex"; } \
              || echo "WARNING: rex skill: linking into skill-profiles/all failed" >&2
          fi
        fi
      ''
    );

    # Install the xterm-rex terminfo entry and the ssh guard file. Runs after
    # linkGeneration: Rex writes the guard only once ssh would read it, i.e.
    # once the new ~/.ssh/config with the Include is linked. --autostart=false
    # keeps activation from starting a Rex server. Skipped silently when Rex is
    # not installed. Never fails activation.
    home.activation.rexTerminfo = lib.mkIf pkgs.stdenv.hostPlatform.isDarwin (
      lib.hm.dag.entryAfter [ "linkGeneration" ] ''
        rex_cli="${config.programs.rex-app.cliPath}"
        if [ -x "$rex_cli" ]; then
          rex_terminfo_rc=0
          run "${pkgs.coreutils}/bin/timeout" 20 "$rex_cli" terminfo setup --autostart=false || rex_terminfo_rc=$?
          if [ "$rex_terminfo_rc" -eq 124 ]; then
            echo "WARNING: rex terminfo: setup timed out after 20s" >&2
          elif [ "$rex_terminfo_rc" -ne 0 ]; then
            echo "WARNING: rex terminfo: setup exited $rex_terminfo_rc" >&2
          fi
        fi
      ''
    );
  };
}
