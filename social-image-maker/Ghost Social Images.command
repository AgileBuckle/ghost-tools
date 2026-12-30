#!/bin/bash
# Double-click to start the Ghost social image maker.
cd "$(dirname "$0")" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
if ! command -v node >/dev/null 2>&1; then
  export NVM_DIR="$HOME/.nvm"
  for f in "$NVM_DIR/nvm.sh" /opt/homebrew/opt/nvm/nvm.sh; do [ -s "$f" ] && . "$f" && break; done
fi
if ! command -v node >/dev/null 2>&1; then
  for n in "$HOME"/.nvm/versions/node/*/bin/node; do [ -x "$n" ] && PATH="$(dirname "$n"):$PATH"; done
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node was not found. Install it from https://nodejs.org, then try again."
  read -r -p "Press Return to close."
  exit 1
fi
if curl -s --noproxy localhost --max-time 2 http://localhost:4323/ | grep -q "<title>Ghost social images</title>"; then
  open http://localhost:4323
  exit 0
fi
(sleep 1; open http://localhost:4323) &
node serve.mjs || read -r -p "The tool stopped. Press Return to close."
