# Conventional home-manager flake output names for the dendritic aspects, so a
# consumer can write `inputs.dotfiles.homeModules.pi`. The aspects stay defined
# under flake.modules.homeManager; these are aliases of the same modules.
{ config, ... }:
{
  flake.homeModules.pi = config.flake.modules.homeManager.pi;
}
