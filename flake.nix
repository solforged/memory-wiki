{
  description = "OKF v0.3 personal knowledge wiki CLI (memo) with progressive-disclosure agent hooks";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      supportedSystems = [
        "aarch64-darwin"
        "x86_64-darwin"
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: lib.genAttrs supportedSystems (system: f nixpkgs.legacyPackages.${system});

      mkMemo =
        pkgs:
        pkgs.buildGoModule {
          pname = "memo";
          version = "0.4.0";
          src = self;

          vendorHash = "sha256-g+yaVIx4jxpAQ/+WrGKxhVeliYx7nLQe/zsGpxV4Fn4=";

          ldflags = [
            "-s"
            "-w"
          ];

          doCheck = true;

          meta = {
            description = "OKF v0.3 personal knowledge wiki CLI with progressive-disclosure agent hooks";
            homepage = "https://github.com/solforged/memory-wiki";
            license = lib.licenses.mit;
            mainProgram = "memo";
            platforms = lib.platforms.unix;
          };
        };
    in
    {
      overlays.default = final: _prev: {
        memo = mkMemo final;
      };

      packages = forAllSystems (pkgs: rec {
        memo = mkMemo pkgs;
        default = memo;
      });

      apps = forAllSystems (pkgs: {
        default = {
          type = "app";
          program = lib.getExe (mkMemo pkgs);
        };
      });

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShell {
          packages = [
            pkgs.go
            pkgs.gopls
            pkgs.deadnix
            pkgs.nixfmt
            pkgs.nixfmt-tree
            pkgs.statix
          ];
        };
      });

      formatter = forAllSystems (pkgs: pkgs.nixfmt-tree);

      checks = forAllSystems (pkgs: {
        memo = mkMemo pkgs;
        formatting = pkgs.nixfmt-tree.check self;
        statix = pkgs.runCommand "check-statix" { } ''
          cd ${self}
          ${lib.getExe pkgs.statix} check .
          touch "$out"
        '';
        deadnix = pkgs.runCommand "check-deadnix" { } ''
          cd ${self}
          ${lib.getExe pkgs.deadnix} --fail .
          touch "$out"
        '';
      });
    };
}
