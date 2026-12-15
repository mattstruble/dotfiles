# The npm packages that pi loads as extensions, built from package-lock.json
# (README.md has the pin bump procedure). One derivation holds the whole
# dependency tree, so a package's own dependencies resolve from the sibling
# directories of the same node_modules. Package <name> is at
# ${drv}/node_modules/<name>.
#
# pi's SDK packages are not installed from the registry: the packages declare
# them as peer dependencies (legacy-peer-deps skips those), and pi-subagents
# imports them from disk. They resolve to the pi package that the pi aspect
# builds with Node, linked into node_modules/@earendil-works.
{
  lib,
  stdenv,
  importNpmLock,
  nodejs,
  pi,
  # Excluded where it cannot work: its inhibitor is macOS caffeinate, or
  # systemd-inhibit / D-Bus on a Linux desktop. A container has neither.
  withCaffeinate ? stdenv.hostPlatform.isDarwin,
}:
let
  package = lib.importJSON ./package.json;
  packageLock = lib.importJSON ./package-lock.json;

  caffeinate = "@narumitw/pi-caffeinate";
  names = lib.filter (n: withCaffeinate || n != caffeinate) (lib.attrNames package.dependencies);

  # The pi SDK packages, which pi ships inside its own package.
  sdkRoot = "${pi}/lib/node_modules/@earendil-works/pi-coding-agent";
  sdkLinks = {
    "@earendil-works/pi-coding-agent" = sdkRoot;
    "@earendil-works/pi-agent-core" = "${sdkRoot}/node_modules/@earendil-works/pi-agent-core";
    "@earendil-works/pi-ai" = "${sdkRoot}/node_modules/@earendil-works/pi-ai";
    "@earendil-works/pi-tui" = "${sdkRoot}/node_modules/@earendil-works/pi-tui";
    "typebox" = "${sdkRoot}/node_modules/typebox";
  };
in
importNpmLock.buildNodeModules {
  npmRoot = ./.;
  inherit nodejs;
  derivationArgs = {
    pname = "pi-npm-packages";
    version = "1";

    # The packages declare conflicting ranges of the pi SDK as peers; pi provides
    # the SDK, npm must not.
    npmFlags = [ "--legacy-peer-deps" ];

    # Install scripts run in npm rebuild: tree-sitter-bash's node-gyp-build picks
    # its prebuilt binary for the platform; pi-rtk-optimizer's postinstall acts
    # only inside ~/.pi/agent/extensions and does nothing here. @ast-grep/lang-bash
    # (from pix-optimizer) has a postinstall too, but it only builds a parser when
    # no prebuild exists; macOS and Linux arm64 ship one, so it stays out of allowScripts.
    preInstall = lib.optionalString (!withCaffeinate) ''
      # Drop pi-caffeinate and the dependencies only it needs.
      npm pkg delete 'dependencies.${caffeinate}'
      npm prune --offline --legacy-peer-deps --ignore-scripts
    '';

    postInstall = lib.concatStrings (
      lib.mapAttrsToList (name: target: ''
        mkdir -p "$out/node_modules/$(dirname ${name})"
        ln -s ${target} "$out/node_modules/${name}"
      '') sdkLinks
    );

    passthru = {
      # Name -> version of every package, from the lockfile.
      versions = lib.genAttrs names (name: packageLock.packages."node_modules/${name}".version);
    };

    meta = {
      description = "The npm packages that pi loads as extensions, pinned by a lockfile";
      platforms = [
        "aarch64-darwin"
        "aarch64-linux"
      ];
    };
  };
}
