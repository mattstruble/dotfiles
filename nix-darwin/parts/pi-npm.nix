# The pi npm packages as a flake package (see packages/pi-npm/README.md). The
# pi aspect builds the same derivation from the consumer's pkgs.
{ inputs, ... }:
{
  perSystem =
    { pkgs, system, ... }:
    let
      pi-npm-packages = pkgs.callPackage ../packages/pi-npm {
        # Node build of pi, as overlays.default and the pi aspect use it.
        pi = inputs.llm-agents.packages.${system}.pi.override { useBun = false; };
      };
    in
    {
      packages = { inherit pi-npm-packages; };

      # Every package's extension entry point imports; pi itself is not run.
      checks.pi-npm-imports = pkgs.runCommand "pi-npm-imports" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
        cp ${../packages/pi-npm/package.json} package.json
        cp ${../packages/pi-npm/check-imports.mjs} check-imports.mjs
        node check-imports.mjs ${pi-npm-packages}/node_modules | tee $out
      '';
    };
}
