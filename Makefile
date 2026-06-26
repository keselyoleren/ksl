# Keselyoleren — multi-platform build
#
# Tauri bundles (installers) must be built on their native OS:
#   - macOS  -> .app / .dmg            (run on macOS)
#   - Windows-> .msi / .exe (NSIS)     (run on Windows)
#   - Linux  -> .deb / .rpm / AppImage (run on Linux)
#
# True cross-compilation of installers is not reliably supported by Tauri.
# To build all three from one place, use CI (see `make ci-hint`).

APP        := pixel-bongo-cat
TAURI      := npm run tauri --
BUNDLE_DIR := src-tauri/target/release/bundle

# llvm-rc (Windows resource compiler) is needed to cross-compile to Windows.
# Homebrew installs it here but doesn't put it on PATH.
LLVM_BIN   := $(shell brew --prefix llvm 2>/dev/null)/bin

# Rust targets
MAC_ARM    := aarch64-apple-darwin
MAC_X64    := x86_64-apple-darwin
WIN_X64    := x86_64-pc-windows-msvc
LINUX_X64  := x86_64-unknown-linux-gnu

.DEFAULT_GOAL := help

.PHONY: help
help: ## Show this help
	@grep -E '^[a-zA-Z_-]+:.*?## .*$$' $(MAKEFILE_LIST) \
		| awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-18s\033[0m %s\n", $$1, $$2}'

# ---------------------------------------------------------------------------
# Setup
# ---------------------------------------------------------------------------
.PHONY: deps
deps: ## Install JS dependencies
	npm install

.PHONY: targets
targets: ## Add all rustup compile targets
	rustup target add $(MAC_ARM) $(MAC_X64) $(WIN_X64) $(LINUX_X64)

# ---------------------------------------------------------------------------
# Dev
# ---------------------------------------------------------------------------
.PHONY: dev
dev: ## Run the app in development mode
	$(TAURI) dev

# ---------------------------------------------------------------------------
# Build (run each on its native OS)
# ---------------------------------------------------------------------------
.PHONY: build
build: ## Build a bundle for the current OS
	$(TAURI) build

.PHONY: mac
mac: ## Build macOS universal (Intel + Apple Silicon) bundle
	rustup target add $(MAC_ARM) $(MAC_X64)
	$(TAURI) build --target universal-apple-darwin

.PHONY: mac-arm
mac-arm: ## Build macOS Apple Silicon bundle
	rustup target add $(MAC_ARM)
	$(TAURI) build --target $(MAC_ARM)

.PHONY: mac-intel
mac-intel: ## Build macOS Intel bundle
	rustup target add $(MAC_X64)
	$(TAURI) build --target $(MAC_X64)

.PHONY: windows
windows: ## Cross-build Windows NSIS installer from macOS/Linux (cargo-xwin)
	rustup target add $(WIN_X64)
	PATH="$(LLVM_BIN):$$PATH" $(TAURI) build --runner cargo-xwin --target $(WIN_X64) --bundles nsis

.PHONY: windows-native
windows-native: ## Build Windows bundle natively (run on Windows: .msi + .exe)
	rustup target add $(WIN_X64)
	$(TAURI) build --target $(WIN_X64)

.PHONY: linux
linux: ## Build Linux bundle (run on Linux)
	rustup target add $(LINUX_X64)
	$(TAURI) build --target $(LINUX_X64)

# ---------------------------------------------------------------------------
# Housekeeping
# ---------------------------------------------------------------------------
.PHONY: clean
clean: ## Remove build artifacts
	rm -rf dist $(BUNDLE_DIR)
	cd src-tauri && cargo clean

.PHONY: artifacts
artifacts: ## List produced bundles
	@find $(BUNDLE_DIR) -maxdepth 2 -type f 2>/dev/null || echo "No artifacts yet — run a build target first."

.PHONY: ci-hint
ci-hint: ## How to build all platforms at once
	@echo "Build all 3 OSes from one place with a GitHub Actions matrix using"
	@echo "tauri-apps/tauri-action across macos-latest / windows-latest / ubuntu-latest."
	@echo "See: https://tauri.app/distribute/pipelines/github/"
