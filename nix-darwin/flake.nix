{
  description = "Darwin configuration";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    darwin = {
      url = "github:LnL7/nix-darwin";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    ai-agents.url = "github:mattstruble/nix-ai-agents";
    agent-sandbox.url = "github:mattstruble/agent-sandbox";
    # No nixpkgs follows: keeps hashes matching cache.numtide.com.
    llm-agents.url = "github:numtide/llm-agents.nix";

    sops-nix = {
      url = "github:Mic92/sops-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    # Pinned to a rev, not a branch. bd refuses to open a database whose schema
    # is ahead of its own, and bringing a store up to date is one-way, so an
    # unpinned input lets a routine flake update leave every tracker unreadable
    # (it did: stores were at v67, the binary moved to v74). To bump: back up
    # ~/.local/share/beads-dolt, update this rev, then `bd migrate schema`.
    beads = {
      url = "github:gastownhall/beads/1337d99d5979646d0f7871afad4bce988f24183f";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    skills-mattstruble = {
      url = "github:mattstruble/skills";
      flake = false;
    };

    ebook-mcp = {
      url = "github:onebirdrocks/ebook-mcp";
      flake = false;
    };

    ponytail = {
      url = "github:DietrichGebert/ponytail";
      flake = false;
    };

    rtk = {
      url = "github:rtk-ai/rtk";
      flake = false;
    };

    determinate.url = "github:DeterminateSystems/determinate";

    zen-browser = {
      url = "github:0xc000022070/zen-browser-flake";
      inputs = {
        nixpkgs.follows = "nixpkgs";
        home-manager.follows = "home-manager";
      };
    };

    obsidian-extensions = {
      url = "github:karaolidis/nix-obsidian-extensions";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    flake-parts = {
      url = "github:hercules-ci/flake-parts";
      inputs.nixpkgs-lib.follows = "nixpkgs";
    };

    import-tree.url = "github:vic/import-tree";
  };

  outputs =
    inputs:
    inputs.flake-parts.lib.mkFlake { inherit inputs; } {
      imports = [
        inputs.flake-parts.flakeModules.modules
        (inputs.import-tree ./parts)
      ];

      systems = [
        "aarch64-darwin"
        "aarch64-linux"
      ];
    };
}
