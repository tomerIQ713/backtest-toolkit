#!/bin/bash
# Download ready-made data from the private Hugging Face dataset into data/ (instead of `npm run history`).
# Usage: ./get-data.sh NAS100-DK XAUUSD-HD   1m history for these symbols (data/history/<ID>_1m.json)
#        ./get-data.sh history              all 1m history (~7 GB)
#        ./get-data.sh ticks                raw ticks: MT5 US100 + XAUUSD, Databento NQ order book (~17 GB)
# Auth: put the read-only token you were given in .env as HF_TOKEN=hf_..., or run `hf auth login`.
# Needs the hf CLI: pip install huggingface_hub
set -e
[ $# -gt 0 ] || { sed -n '3,6p' "$0"; exit 1; }
cd "$(dirname "$0")"
if [ -z "$HF_TOKEN" ] && [ -f .env ] && grep -q '^HF_TOKEN=' .env; then
  export HF_TOKEN=$(grep -m1 '^HF_TOKEN=' .env | cut -d= -f2- | tr -d '\r')
fi
inc=()
for a in "$@"; do
  case "$a" in
    history) inc+=(--include 'history/*_1m.json') ;;
    ticks) inc+=(--include 'mt5/us100_ticks/*' --include 'mt5/xau_ticks/*' --include 'databento/*') ;;
    *) inc+=(--include "history/${a}_1m.json") ;;
  esac
done
hf download tomIQ11/trading-data --repo-type dataset --local-dir data "${inc[@]}"
