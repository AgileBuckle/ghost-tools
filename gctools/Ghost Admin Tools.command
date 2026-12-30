#!/bin/bash
# Double-click to start Ghost admin tools.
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
URL=http://localhost:4322/ghost-admin-tools.html
running() { curl -s --noproxy localhost --max-time 2 "$URL" | grep "<title>Ghost admin tools</title>" >/dev/null; }
if running; then
  open "$URL"
  exit 0
fi
# Open the page once it is ready.
(for _ in 1 2 3 4 5 6 7 8 9 10; do sleep 0.5; running && open "$URL" && break; done) &
node serve.mjs || read -r -p "The tool stopped. Press Return to close."
