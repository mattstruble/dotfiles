# Rex (superlogical) integration.
#
# Rex puts its own bin directory first on PATH and exports it as REX_BIN_DIR,
# but nix-darwin resets PATH to a fixed list in login shells and drops it.
# Re-prepend it late in .zshrc. Do not use home.sessionPath for this.
{ config, lib, pkgs, ... }:

let
  home = config.home.homeDirectory;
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
      config.lib.file.mkOutOfStoreSymlink "${home}/dotfiles/rex/.config/rex/init.lua";

    programs.pi-mcp.servers.superlogical = {
      url = "https://www.superlogical.com/rex/community-mcp";
      description = "Search Rex docs, the changelog, and Rex Beta Discord discussions.";
    };
  };
}
