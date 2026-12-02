# Local Dolt server settings for beads, plus the activation step that writes the
# port file bd reads (~/.beads/shared-server/dolt-server.port). It carries no
# launchd agent, so a Linux home-manager composition can import this module alone
# and start the server from its pod entrypoint. The Mac agent is in
# beads-server.nix.
#
# Command line of the server, the same everywhere (options below hold the
# values; defaults shown). This is the canonical copy; bd_store points here.
# The data directory must exist first (the activation step below creates it;
# a Linux entrypoint runs `mkdir -p "$DATA_DIR"` before exec):
#
#   dolt sql-server --data-dir ~/.local/share/beads-dolt \
#     -H 127.0.0.1 -P 3308 -l warning
#
# bd_store talks to it as root with an empty password (dolt's default for a
# fresh data dir, so no user setup is needed). In a sandbox pod the server runs
# on the pod's own 127.0.0.1, with services.beads-dolt.dataDir on the
# workspace volume; nothing leaves the pod.
#
# Compositions can read `config.services.beads-dolt.serverArgs` for the
# argument list.
{ config, lib, ... }:

let
  cfg = config.services.beads-dolt;
  homeDir = config.home.homeDirectory;
in {
  options.services.beads-dolt = {
    port = lib.mkOption {
      type = lib.types.port;
      default = 3308;
      description = "TCP port of the local beads Dolt server on 127.0.0.1.";
    };
    dataDir = lib.mkOption {
      type = lib.types.str;
      default = "${homeDir}/.local/share/beads-dolt";
      description = "Data directory of the beads Dolt server.";
    };
    serverArgs = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      readOnly = true;
      default = [
        "sql-server"
        "--data-dir" cfg.dataDir
        "-H" "127.0.0.1"
        "-P" (toString cfg.port)
        "-l" "warning"
      ];
      description = "Arguments to pass to `dolt` to run the beads server.";
    };
  };

  config = {
    home.activation.ensureBeadsSharedServer = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      mkdir -p ${lib.escapeShellArg cfg.dataDir}
      mkdir -p "${homeDir}/.beads/shared-server"
      printf %s ${toString cfg.port} > "${homeDir}/.beads/shared-server/dolt-server.port"
    '';
  };
}
