# Overlays consumed by the Mac configure function and by consumer flakes.
{ inputs, ... }:
{
  # Order of the Mac configure function: pi, beads, recode, obsidian-extensions,
  # obsidian (default), then dolt. Consumer flakes that run bd also need
  # overlays.dolt (bd needs Dolt 2.6.0 or later).
  flake.overlays = {
    default = inputs.nixpkgs.lib.composeManyExtensions [
      (final: prev: {
        # Node build: pi-subagents imports the pi SDK package from disk, which the
        # Bun-compiled binary does not ship.
        pi = inputs.llm-agents.packages.${final.stdenv.hostPlatform.system}.pi.override { useBun = false; };
      })
      inputs.beads.overlays.default
      # Gated per attribute: the attribute names of an overlay result must not
      # depend on `final`, or evaluating `final` recurses infinitely.
      (final: prev: {
        # ponytail: recode 3.7.16 breaks on macOS iconv (duplicate aliases → fortune segfaults);
        # 3.7.17 has the upstream workaround. Drop once nixpkgs ships >= 3.7.17.
        recode =
          if final.stdenv.hostPlatform.isDarwin then
            prev.recode.overrideAttrs (old: rec {
              version = "3.7.17";
              src = prev.fetchurl {
                url = "https://github.com/rrthomas/recode/releases/download/v${version}/recode-${version}.tar.gz";
                hash = "sha256-Gwrr5yg7ef9GvAoG7iH69ltNCzBGMsvIVXIcJVg9jqM=";
              };
            })
          else
            prev.recode;
      })
      (
        final: prev:
        let
          ext = inputs.obsidian-extensions.overlays.default final prev;
          darwin = final.stdenv.hostPlatform.isDarwin;
        in
        {
          # Empty on other platforms; the overlay adds only these two attributes.
          obsidianPlugins = if darwin then ext.obsidianPlugins else { };
          obsidianThemes = if darwin then ext.obsidianThemes else { };
        }
      )
      (final: prev: {
        obsidian =
          if final.stdenv.hostPlatform.isDarwin then
            prev.obsidian.overrideAttrs (old: {
              unpackPhase = ''
                runHook preUnpack
                unpackFile "$src"
                if [ ! -d "Obsidian.app" ]; then
                  mv Obsidian*/Obsidian.app .
                fi
                # installPhase copies Obsidian.app relative to sourceRoot.
                sourceRoot="."
                chmod -R u+r Obsidian.app
                runHook postUnpack
              '';
            })
          else
            prev.obsidian;
      })
    ];

    dolt = final: prev: {
      # bd refuses shared Dolt servers older than 2.6.0 (its embedded engine pin);
      # nixpkgs lags. Pinned to the tag bd's go.mod embeds; bump alongside beads.
      # dolt 2.6 needs Go 1.27.
      dolt = (prev.dolt.override { buildGoModule = prev.buildGo127Module; }).overrideAttrs (old: rec {
        version = "2.6.0";
        src = prev.fetchFromGitHub {
          owner = "dolthub";
          repo = "dolt";
          tag = "v${version}";
          hash = "sha256-eljRYO6YyhFaxmxuPifVxgtXYG4f8iysJFwBJVbuEoo=";
        };
        vendorHash = "sha256-Hr4bOkPGUQqO07PAey7GWCJ/1zBC9hIj4xzJGLh44jY=";
      });
    };
  };
}
