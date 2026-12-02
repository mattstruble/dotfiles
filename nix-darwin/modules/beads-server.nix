# launchd agent that runs the local beads Dolt server on macOS. Settings and the
# port-file activation step live in beads-dolt.nix; the Linux entrypoint
# command line is documented there.
{ config, pkgs, ... }:

let
  homeDir = config.home.homeDirectory;
in {
  imports = [ ./beads-dolt.nix ];

  config = {
    launchd.agents.beads-dolt-server = {
      enable = true;
      config = {
        Label = "com.user.beads-dolt-server";
        ProgramArguments = [ "${pkgs.dolt}/bin/dolt" ] ++ config.services.beads-dolt.serverArgs;
        KeepAlive = true;
        RunAtLoad = true;
        StandardOutPath = "${homeDir}/Library/Logs/beads-dolt-server.log";
        StandardErrorPath = "${homeDir}/Library/Logs/beads-dolt-server.log";
      };
    };
  };
}
