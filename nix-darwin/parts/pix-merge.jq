# Nix-owned pix-optimizer levels in pix.json; every other key is kept.
.optimizer = ((if (.optimizer | type) == "object" then .optimizer else {} end)
  + {caveman: "full", ponytail: "lite", rtk: "off"})
