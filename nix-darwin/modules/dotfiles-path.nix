{ config, lib, ... }:

{
  options.programs.dotfiles.path = lib.mkOption {
    type = lib.types.str;
    default = "${config.home.homeDirectory}/dotfiles";
    defaultText = lib.literalExpression ''"''${config.home.homeDirectory}/dotfiles"'';
    example = "/home/alice/src/dotfiles";
    description = ''
      Absolute path of the dotfiles checkout that out-of-store symlinks and
      helper scripts point at.

      A consumer that imports these modules from the dotfiles flake sets this
      to the flake's repository root, `self.sourceInfo.outPath`. Do not use
      `self.outPath`: it is the `nix-darwin/` subdirectory of the repository.
    '';
  };
}
