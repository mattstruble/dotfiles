# The trees the pi aspect links into, as a store path. A consumer without the
# dotfiles checkout (a sandbox image) sets programs.dotfiles.path to this
# package, so the image carries nothing else from the repository: no encrypted
# secrets.yaml files, no host directories.
_: {
  perSystem =
    { pkgs, ... }:
    let
      # This file is in nix-darwin/parts/; the flake source is the whole repository.
      root = ../..;
      inherit (pkgs.lib) fileset;
      src = fileset.toSource {
        inherit root;
        fileset = fileset.unions [
          (root + "/pi")
          (root + "/commands")
        ];
      };
    in
    {
      # toSource yields a store path, not a derivation; copy it so the output is a package.
      packages.pi-source =
        pkgs.runCommandLocal "pi-source"
          {
            # The filtered source tree, for evaluation checks that test a path
            # against the package without building it.
            passthru = { inherit src; };
            meta.description = "The pi and commands trees of the dotfiles repository, for programs.dotfiles.path";
          }
          "cp -r ${src} $out";
    };
}
