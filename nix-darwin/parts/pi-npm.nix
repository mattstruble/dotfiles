# The pi npm packages as a flake package (see packages/pi-npm/README.md). The
# pi aspect builds the same derivation from the consumer's pkgs.
{ inputs, ... }:
{
  perSystem =
    { pkgs, system, ... }:
    let
      pi-npm-packages = pkgs.callPackage ../packages/pi-npm {
        # Node build of pi, as overlays.default and the pi aspect use it.
        pi = inputs.llm-agents.packages.${system}.pi.override { useBun = false; };
      };
    in
    {
      packages = { inherit pi-npm-packages; };

      # Every package's extension entry point imports; pi itself is not run.
      checks.pi-npm-imports = pkgs.runCommand "pi-npm-imports" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
        cp ${../packages/pi-npm/package.json} package.json
        cp ${../packages/pi-npm/check-imports.mjs} check-imports.mjs
        node check-imports.mjs ${pi-npm-packages}/node_modules | tee $out
      '';

      # The patched @dreki-gg/pi-lsp client against ty: hover answers within 10 s.
      # Without the workspace/configuration patch ty waits out the 30 s request timeout.
      checks.pi-lsp-ty = pkgs.runCommand "pi-lsp-ty" { nativeBuildInputs = [ pkgs.nodejs pkgs.ty ]; } ''
        export HOME=$TMPDIR TMPDIR=$TMPDIR XDG_CACHE_HOME=$TMPDIR/cache
        node ${../packages/pi-npm/check-lsp-ty.mjs} ${pi-npm-packages}/node_modules | tee $out
      '';

      # The patched @dreki-gg/pi-lsp client against a fake server: ContentModified and
      # ServerCancelled answers are retried, other errors are not.
      checks.pi-lsp-retry = pkgs.runCommand "pi-lsp-retry" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
        export HOME=$TMPDIR TMPDIR=$TMPDIR
        node ${../packages/pi-npm/check-lsp-retry.mjs} ${pi-npm-packages}/node_modules | tee $out
      '';

      # The patched @dreki-gg/pi-lsp config loader ignores a project .pi/lsp.json and
      # checks commands without a shell or npx; without the patch it runs both.
      checks.pi-lsp-no-shell = pkgs.runCommand "pi-lsp-no-shell" { nativeBuildInputs = [ pkgs.nodejs pkgs.ty pkgs.which ]; } ''
        export HOME=$TMPDIR TMPDIR=$TMPDIR
        node ${../packages/pi-npm/check-lsp-no-shell.mjs} ${pi-npm-packages}/node_modules | tee $out
      '';

      # The patched pi-dynamic-workflows child: an agent with a tools: allowlist gets exactly
      # those tools plus the system tools (grep, find, ls created; unlisted core and extension
      # tools hidden); an agent without one keeps the default set.
      checks.pi-workflows-tools = pkgs.runCommand "pi-workflows-tools" { nativeBuildInputs = [ pkgs.nodejs ]; } ''
        export HOME=$TMPDIR TMPDIR=$TMPDIR
        node ${../packages/pi-npm/check-workflows-tools.mjs} ${pi-npm-packages}/node_modules | tee $out
      '';

      # The jq filter behind home.activation.piPixOptimizer, run on fixtures.
      checks.pi-pix-merge = pkgs.runCommand "pi-pix-merge" { nativeBuildInputs = [ pkgs.jq ]; } ''
        merge() { jq -f ${./pix-merge.jq} "$@"; }
        . ${./pix-apply.sh}
        want() { [ "$(jq -S -c . <<<"$2")" = "$1" ] || { echo "got: $2, want: $1" >&2; exit 1; }; }

        want '{"optimizer":{"caveman":"full","ponytail":"lite","rtk":"off"}}' "$(echo '{}' | merge)"

        echo '{"a":[1],"optimizer":{"ponytail":"off","x":2}}' >in.json
        once=$(merge in.json)
        want '{"a":[1],"optimizer":{"caveman":"full","ponytail":"lite","rtk":"off","x":2}}' "$once"
        want "$(jq -S -c . <<<"$once")" "$(merge <<<"$once")"

        want '{"optimizer":{"caveman":"full","ponytail":"lite","rtk":"off"}}' "$(echo '{"optimizer":"bad"}' | merge)"

        # Empty, whitespace-only, non-JSON and non-object files are reset, kept as .bad, and warned about.
        full='{"optimizer":{"caveman":"full","ponytail":"lite","rtk":"off"}}'
        : >empty.json
        printf ' \n\t\n' >space.json
        echo '[]' >array.json
        echo '{bad' >broken.json
        echo '{} {}' >multi.json
        for f in empty space array broken multi; do
          cp $f.json $f.orig
          pix_apply "$(command -v jq)" ${./pix-merge.jq} $f.json 2>$f.err
          want "$full" "$(cat $f.json)"
          cmp $f.orig $f.json.bad
          grep -q "$f.json" $f.err
          [ "$(ls $f.json* | wc -l)" = 2 ] || { echo "temp file left behind" >&2; exit 1; }
        done
        # A valid object is merged without a warning or .bad file.
        echo '{"a":1}' >ok.json
        pix_apply "$(command -v jq)" ${./pix-merge.jq} ok.json 2>ok.err
        want '{"a":1,"optimizer":{"caveman":"full","ponytail":"lite","rtk":"off"}}' "$(cat ok.json)"
        [ ! -s ok.err ] && [ ! -e ok.json.bad ]
        touch $out
      '';

      # The jq filter behind home.activation.piRetiredPackages, run on fixtures.
      checks.pi-retired-packages = pkgs.runCommand "pi-retired-packages" { nativeBuildInputs = [ pkgs.jq ]; } ''
        drop() { jq -c --argjson retired '["npm:pi-effort"]' -f ${./pi-retired.jq} "$@"; }
        want() { [ "$(jq -c . <<<"$2")" = "$1" ] || { echo "got: $2, want: $1" >&2; exit 1; }; }

        want '{"packages":["npm:a",{"source":"npm:b"},"npm:c"],"k":1}' \
          "$(echo '{"packages":["npm:a","npm:pi-effort",{"source":"npm:b"},{"source":"npm:pi-effort","x":1},"npm:c"],"k":1}' | drop)"
        once=$(echo '{"packages":["npm:pi-effort"]}' | drop)
        want '{"packages":[]}' "$once"
        want "$once" "$(drop <<<"$once")"
        want '{"k":1}' "$(echo '{"k":1}' | drop)"
        want '{"packages":"x"}' "$(echo '{"packages":"x"}' | drop)"
        touch $out
      '';
    };
}
