###
### GLOBALS
###

ZSH=$(HOME)/.oh-my-zsh
NIX-PATH=/nix/var/nix/profiles/default/bin/nix
NIX-FLAKE=~/.config/nix-darwin/flake.nix
NIX-DARWIN=/run/current-system/sw/bin/darwin-rebuild
XCODE=/Library/Developer/CommandLineTools
SBAR_LUA=~/.local/share/sketchybar_lua
TMUX_TPM=~/.config/tmux/plugins/tpm/tpm
CATPPUCCIN_TMUX=~/.config/tmux/plugins/catppuccin/tmux
NIX_ACCESS_TOKENS=$(HOME)/.config/nix/access-tokens.conf

HAS_SUBMODULES = $(shell s=$$(git submodule status 2>/dev/null); \
    [ -n "$$s" ] && ! echo "$$s" | grep -q '^-' && echo 1)
FLAKE_QUERY = $(if $(HAS_SUBMODULES),'.?submodules=1','.')

ARCH=$(shell uname -p)

ifeq ($(ARCH),arm)
	BREW_HOME=/opt/homebrew
else
	BREW_HOME=/usr/local/Homebrew
endif

BREW=$(BREW_HOME)/bin/brew

###
### MAKE LOGIC
###

export DOTFILES_PATH=${PWD}

DETERMINATE_VERSION="v0.31.0"
### Make targets

CHECK-DARWIN-REBUILD = $(shell command -v darwin-rebuild >/dev/null 2>&1 && echo "installed" || echo "missing")

.PHONY: all
all: setup start

### INSTALL

$(BREW):
	$(info "Installing homebrew...")
	@/bin/bash -c "$$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
	@eval "$$(/opt/homebrew/bin/brew shellenv)"

# https://zero-to-nix.com/start/install
$(NIX-PATH):
	$(info "Installing nix...")
	curl --proto '=https' --tlsv1.2 -sSf -L https://install.determinate.systems/nix | sh -s -- install
	@echo "Hello Nix" | nix run "https://flakehub.com/f/NixOS/nixpkgs/*#ponysay"
	nix-env -f '<nixpkgs>' -iA nixVersions.latest --impure --keep-going

# https://github.com/LnL7/nix-darwin?tab=readme-ov-file#step-2-installing-nix-darwin
$(NIX-DARWIN): $(BREW) $(NIX-PATH)
	@if [ "$(CHECK-DARWIN-REBUILD)" = "missing" ]; then \
		cd nix-darwin && sudo ${NIX-PATH} run nix-darwin -- switch --flake $(FLAKE_QUERY) --impure; \
	fi

$(XCODE):
	$(info "Installing XCODE...")
	xcode-select --install

$(SBAR_LUA):
	$(info "Installing sbar lua...")
	git clone https://github.com/FelixKratz/SbarLua.git /tmp/SbarLua && cd /tmp/SbarLua/ && make install && rm -rf /tmp/SbarLua/

.PHONY: update_sbarlua
update_sbarlua:
	@REMOTE=$$(git ls-remote https://github.com/FelixKratz/SbarLua.git HEAD | cut -f1); \
	LOCAL=$$(cat $(SBAR_LUA)/.commit_hash 2>/dev/null || echo "none"); \
	if [ "$$LOCAL" != "$$REMOTE" ]; then \
		echo "Updating SbarLua ($$LOCAL -> $$REMOTE)..."; \
		rm -rf /tmp/SbarLua; \
		git clone https://github.com/FelixKratz/SbarLua.git /tmp/SbarLua && \
		cd /tmp/SbarLua/ && make install && \
		echo "$$REMOTE" > $(SBAR_LUA)/.commit_hash && \
		rm -rf /tmp/SbarLua/ && \
		brew services restart sketchybar; \
	else \
		echo "SbarLua is up to date."; \
	fi

$(TMUX_TPM):
	$(info "Installing tpm...")
	git clone https://github.com/tmux-plugins/tpm ~/.config/tmux/plugins/tpm

$(CATPPUCCIN_TMUX):
	$(info "Installing catppuccin tmux")
	git clone -b v2.1.3 https://github.com/catppuccin/tmux.git ~/.config/tmux/plugins/catppuccin/tmux

.PHONY: install
install: $(BREW) $(XCODE) $(SBAR_LUA) $(TMUX_TPM) $(CATPPUCCIN_TMUX) $(NIX-DARWIN)

### SETUP

.stow-local-ignore:
	ln -s stow/.stow-global-ignore '.stow-local-ignore'

.stowrc:
	ln -s stow/.stowrc '.stowrc'

.PHONY: stow-symlink
stow-symlink: .stow-local-ignore .stowrc

.PHONY: stow
stow: stow-symlink
	for file in *; do \
		if [ -d $${file} ]; then \
			stow $${file}; \
			echo "$${file} stowed."; \
		fi \
	done

unstow:
	for file in *; do \
		if [ -d $${file} ]; then \
			stow -D $${file}; \
			echo "$${file} stowed."; \
		fi \
	done

.PHONY: setup
setup: install


### REBUILD

.PHONY: nix_rebuild
nix_rebuild:
	cd nix-darwin && sudo darwin-rebuild switch --flake $(FLAKE_QUERY) --impure

.PHONY: rebuild refresh
rebuild: nix_rebuild fix-compinit
	$(MAKE) clean_nix

refresh: rebuild

### UPDATE

# Included by ~/.config/nix/nix.conf (home.nix); keeps flake updates under the authenticated GitHub API limit.
.PHONY: nix_access_tokens
nix_access_tokens:
	@TOKEN=$$(gh auth token 2>/dev/null); \
	if [ -n "$$TOKEN" ]; then \
		mkdir -p $(dir $(NIX_ACCESS_TOKENS)) && \
		(umask 077; echo "access-tokens = github.com=$$TOKEN" > $(NIX_ACCESS_TOKENS).tmp) && \
		mv $(NIX_ACCESS_TOKENS).tmp $(NIX_ACCESS_TOKENS); \
	else \
		echo "gh not logged in; leaving $(NIX_ACCESS_TOKENS) unchanged" >&2; \
	fi

.PHONY: update_nix
update_nix: $(NIX-DARWIN) nix_access_tokens
	cd nix-darwin && nix flake update --extra-experimental-features nix-command --extra-experimental-features flakes

.PHONY: update
update: update_nix update_sbarlua rebuild

### CLEAN

.PHONY: clean_nix
clean_nix:
	sudo nix-collect-garbage --delete-older-than 7d
	nix-collect-garbage --delete-older-than 7d

.PHONY: clean
clean: clean_nix

### UNINSTALL

.PHONY: uninstall-nix-darwin
uninstall-nix-darwin:
	-yes | darwin-uninstaller

.PHONY: uninstall-nix
uninstall-nix: uninstall-nix-darwin
	-yes | /nix/nix-installer uninstall

.PHONY: uninstall-config
uninstall-config:
	rm -rf ~/.config/*

.PHONY: uninstall
uninstall: uninstall-nix uninstall-config



### CONFIGURE


### START
.PHONY: start_zsh
start_zsh: $(stow_dirs)
	/bin/zsh ~/.zshrc

.PHONY: start_tmux
start_tmux: start_zsh
	tmux source-file ~/.tmux.conf

.PHONY: start_gpg
start_gpg:
	gpg-agent --daemon --enable-ssh-support

.PHONY: start
start: start_zsh start_gpg

.PHONY: restart_tmux
restart_tmux:
	tmux source-file ~/.tmux.conf

.PHONY: restart_nix_daemon
restart_nix_daemon:
	sudo launchctl unload /Library/LaunchDaemons/org.nixos.nix-daemon.plist
	sudo launchctl load /Library/LaunchDaemons/org.nixos.nix-daemon.plist

.PHONY: restart
restart: restart_tmux

.PHONY: fix-compinit
fix-compinit:
	zsh -c 'autoload -Uz compaudit && compaudit | xargs chmod g-w' 2>/dev/null || true
