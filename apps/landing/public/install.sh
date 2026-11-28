#!/bin/sh
# Bootstrap bun create, retaining the terminal when run as curl ... | sh.
set -eu

main() {
  if ! command -v bun >/dev/null 2>&1; then
    if [ -x "${BUN_INSTALL:-$HOME/.bun}/bin/bun" ]; then
      PATH="${BUN_INSTALL:-$HOME/.bun}/bin:$PATH"
      export PATH
    else
      # Compressed release archives for the version used by the workspace.
      case "$(uname -s)" in
        Darwin) size='39–42 MiB' ;;
        Linux) size='46–50 MiB' ;;
        *) printf '%s\n' 'Install Bun from https://bun.com, then run bun create @open-workspace.' >&2; return 1 ;;
      esac
      if ! ( : </dev/tty ) 2>/dev/null; then
        printf '%s\n' 'Bun is missing. Run this installer from a terminal to approve installation.' >&2
        return 1
      fi
      printf 'Bun is missing. Install Bun 1.4.4 (about %s to download)? [y/N] ' "$size" >/dev/tty
      IFS= read -r answer </dev/tty || return 1
      case "$answer" in
        y|Y|yes|Yes|YES) ;;
        *) printf '%s\n' 'Installation cancelled.'; return 0 ;;
      esac
      for tool in bash curl unzip; do
        command -v "$tool" >/dev/null 2>&1 || { printf '%s is required to install Bun.\n' "$tool" >&2; return 1; }
      done
      installer=$(mktemp)
      trap 'rm -f "$installer"' 0
      curl -fsSL https://bun.sh/install -o "$installer"
      bash "$installer" bun-v1.4.4 </dev/tty
      rm -f "$installer"
      trap - 0
      PATH="${BUN_INSTALL:-$HOME/.bun}/bin:$PATH"
      export PATH
    fi
  fi

  if ( : </dev/tty ) 2>/dev/null; then
    exec bun create @open-workspace "$@" </dev/tty
  fi
  exec bun create @open-workspace "$@"
}

main "$@"
