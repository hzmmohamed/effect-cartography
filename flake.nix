{
  description = "stagemap — typed, staged map styles on Effect (POC)";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs = { nixpkgs, ... }:
    let
      systems = [ "x86_64-linux" "aarch64-linux" "x86_64-darwin" "aarch64-darwin" ];
      forAll = f: nixpkgs.lib.genAttrs systems (system: f nixpkgs.legacyPackages.${system});
    in {
      devShells = forAll (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.nodejs_24
            pkgs.pnpm
          ] ++ pkgs.lib.optionals pkgs.stdenv.hostPlatform.isLinux [
            # headless browser for `pnpm bench:browser` (WebGL via SwiftShader)
            pkgs.chromium
          ];
          shellHook = ''
            export STAGEMAP_CHROMIUM="${if pkgs.stdenv.hostPlatform.isLinux then "${pkgs.chromium}/bin/chromium" else ""}"
          '';
        };
      });
    };
}
