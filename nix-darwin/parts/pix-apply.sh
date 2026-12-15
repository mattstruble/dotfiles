# Sourced by home.activation.piPixOptimizer and checks.pi-pix-merge.
# pix_apply <jq> <filter.jq> <pix.json>: merge the Nix-owned levels into pix.json.
# A missing file or symlink, or a file that is not exactly one JSON object (empty, whitespace,
# invalid, non-object), starts from {}; an invalid regular file is kept as pix.json.bad.
pix_apply() {
  local jq=$1 filter=$2 pix=$3 tmp
  if [ -L "$pix" ] || [ ! -e "$pix" ]; then
    rm -f "$pix"
    echo '{}' >"$pix"
  elif ! "$jq" -s -e 'length == 1 and (.[0] | type) == "object"' "$pix" >/dev/null 2>&1; then
    echo "pix.json: $pix is not a JSON object; moved to $pix.bad and reset" >&2
    mv -f "$pix" "$pix.bad"
    echo '{}' >"$pix"
  fi
  tmp=$(mktemp "$pix.XXXXXX")
  if "$jq" -f "$filter" "$pix" >"$tmp" && [ -s "$tmp" ]; then
    mv "$tmp" "$pix"
  else
    rm -f "$tmp"
    echo "pix.json: merge into $pix failed; levels not applied" >&2
  fi
}
