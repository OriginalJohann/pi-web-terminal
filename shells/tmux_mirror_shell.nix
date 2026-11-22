{ pkgs ? import <nixpkgs> {} }:

# Nix shell for the pi-web-terminal tmux mirror: tmux + Node.js runtime.
# Use with: nix-shell shells/tmux_mirror_shell.nix   (opens bash; tmux + node available)
pkgs.mkShell {
  SHELL = "${pkgs.bash}/bin/bash";
  buildInputs = with pkgs; [
    tmux
    nodejs_latest
    bash
  ];
}
