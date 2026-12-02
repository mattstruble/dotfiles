# The Mac hosts and their home-manager wiring.
{ inputs, ... }:
let
  configure =
    hostname: system:
    inputs.darwin.lib.darwinSystem {
      pkgs = import inputs.nixpkgs {
        inherit system;
        config = {
          allowUnfree = true;
          allowBroken = false;
          allowInsecure = false;
          allowUnsupportedSystem = false;
        };
        overlays = [
          inputs.self.overlays.default
          inputs.self.overlays.dolt
        ];
      };

      inherit system;
      specialArgs = {
        inherit hostname inputs;
      };
      modules = [
        ../darwin.nix
        inputs.home-manager.darwinModules.home-manager
        inputs.determinate.darwinModules.default
        (
          { pkgs, ... }:
          let
            hmBackup = pkgs.writeShellScript "hm-backup" ''mv -f "$1" "$1.backup"'';
          in
          {
            home-manager = {
              useGlobalPkgs = true;
              backupCommand = "${hmBackup}";
              users = import ../hosts/${hostname}/home.nix { inherit inputs; };
              extraSpecialArgs = {
                inherit hostname inputs;
              };
            };
          }
        )
      ];
    };
in
{
  flake.darwinConfigurations = {
    MacStruble = configure "MacStruble" "aarch64-darwin";
    lm-mstruble = configure "lm-mstruble.system" "aarch64-darwin";
  };
}
