{
  description = "memory-wiki — OKF v0.3 agent memory CLI, hooks, and skills";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
  };

  outputs =
    { self, nixpkgs }:
    let
      inherit (nixpkgs) lib;
      supportedSystems = [
        "aarch64-darwin"
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = f: lib.genAttrs supportedSystems (system: f nixpkgs.legacyPackages.${system});

      mkPackage =
        pkgs:
        let
          yamlTarball = pkgs.fetchurl {
            url = "https://registry.npmjs.org/yaml/-/yaml-2.9.1.tgz";
            hash = "sha256-TvbFTPVZuKIHt7UYN4IwgFochK8jmxSWDoxnx9Wd5dM=";
          };
        in
        pkgs.stdenvNoCC.mkDerivation {
          pname = "memory-wiki";
          version = "0.1.0";

          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./bin
              ./libexec
              ./package.json
              ./skills
              ./src
              ./templates
            ];
          };

          dontBuild = true;

          installPhase = ''
            runHook preInstall

            pkg_root="$out/lib/memory-wiki"
            mkdir -p "$pkg_root/node_modules/yaml" "$out/bin" "$out/share/memory-wiki"

            cp -r bin libexec package.json skills src templates "$pkg_root/"
            tar -xzf ${yamlTarball} --strip-components=1 -C "$pkg_root/node_modules/yaml"

            cat > "$out/bin/wiki" <<EOF
            #!${pkgs.runtimeShell}
            exec ${lib.getExe pkgs.nodejs} "$pkg_root/bin/wiki.js" "\$@"
            EOF
            chmod +x "$out/bin/wiki"

            ln -s "$pkg_root/libexec" "$out/libexec"
            ln -s "$pkg_root/skills" "$out/share/memory-wiki/skills"

            runHook postInstall
          '';

          meta = {
            description = "OKF v0.3 wiki as on-demand memory for coding agents";
            mainProgram = "wiki";
            platforms = lib.platforms.unix;
          };
        };
    in
    {
      packages = forAllSystems (
        pkgs:
        let
          pkg = mkPackage pkgs;
        in
        {
          default = pkg;
          memory-wiki = pkg;
        }
      );

      devShells = forAllSystems (pkgs: {
        default = pkgs.mkShellNoCC {
          packages = [
            pkgs.age
            pkgs.bun
            pkgs.git
            pkgs.nixfmt
            pkgs.nodejs
            pkgs.oxlint
          ];
        };
      });

      checks = forAllSystems (
        pkgs:
        let
          pkg = mkPackage pkgs;
        in
        {
          lint = pkgs.runCommand "memory-wiki-lint" { } ''
            ${lib.getExe pkgs.oxlint} ${self}/src ${self}/bin ${self}/omp ${self}/scripts ${self}/test
            touch "$out"
          '';

          tests =
            pkgs.runCommand "memory-wiki-tests"
              {
                nativeBuildInputs = [
                  pkgs.age
                  pkgs.git
                  pkgs.nodejs
                ];
              }
              ''
                work="$TMPDIR/memory-wiki"
                mkdir -p "$work"
                cp -r ${self}/bin ${self}/libexec ${self}/package.json ${self}/skills ${self}/src ${self}/templates ${self}/test "$work/"
                chmod -R u+w "$work"
                ln -s ${pkg}/lib/memory-wiki/node_modules "$work/node_modules"

                export HOME="$TMPDIR/home"
                mkdir -p "$HOME"

                # areas.test.js requires macOS hdiutil sparsebundle mounting outside the Nix sandbox.
                cd "$work"
                node --test \
                  test/dream.test.js \
                  test/git-sync.test.js \
                  test/hooks.test.js \
                  test/policy.test.js \
                  test/read.test.js \
                  test/sync.test.js \
                  test/write.test.js
                touch "$out"
              '';
        }
      );
    };
}
