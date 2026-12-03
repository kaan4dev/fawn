# Homebrew cask for Fawn, served from this repository (no separate tap repo):
#   brew tap kaan4dev/fawn https://github.com/kaan4dev/fawn
#   brew trust kaan4dev/fawn
#   brew install --cask kaan4dev/fawn/fawn
# Always installs the latest release; Fawn then updates itself (signed updates).
cask "fawn" do
  version :latest
  sha256 :no_check

  url "https://github.com/kaan4dev/fawn/releases/latest/download/Fawn_aarch64.app.tar.gz"
  name "Fawn"
  desc "Light terminal for working across projects with Claude Code and Codex"
  homepage "https://github.com/kaan4dev/fawn"

  depends_on arch: :arm64
  depends_on macos: :ventura

  app "Fawn.app"

  # Fawn is ad-hoc signed, not notarized (that needs a paid Apple account), so macOS would
  # refuse to open it from a download. This does what the README's manual step does, on the
  # unpacked copy before it is moved to Applications.
  preflight_steps do
    run "/usr/bin/xattr",
        args:           ["-dr", "com.apple.quarantine", "Fawn.app"],
        chdir:          ".",
        writable_paths: ["Fawn.app"]
  end

  zap trash: [
    "~/Library/Application Support/dev.kaan4.fawn",
    "~/Library/Caches/dev.kaan4.fawn",
    "~/Library/Caches/fawn",
    "~/Library/Preferences/dev.kaan4.fawn.plist",
    "~/Library/WebKit/dev.kaan4.fawn",
    "~/Library/WebKit/fawn",
  ]
end
