# Expose the package set, including overlays, for convenience.
{ inputs, ... }:
{
  flake.darwinPackages = {
    "MacStruble" = inputs.self.darwinConfigurations."MacStruble".pkgs;
    lm-mstruble = inputs.self.darwinConfigurations."lm-mstruble".pkgs;
  };
}
