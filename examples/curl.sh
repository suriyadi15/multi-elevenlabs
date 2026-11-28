#!/usr/bin/env sh
# End-to-end smoke test against the local proxy.
#   ./install.sh && mel keys add sk_... && mel serve &
#   sh examples/curl.sh
set -eu

PROXY="${PROXY:-http://127.0.0.1:8790}"
VOICE="${VOICE:-21m00Tcm4TlvDq8ikWAM}"

echo "→ health"
curl -fsS "$PROXY/health" | tr -d '\n'; echo

echo "→ models (first 5 ids)"
curl -fsS "$PROXY/v1/models" -H "xi-api-key: unused" \
  | grep -o '"model_id": *"[^"]*"' | head -5

echo "→ text to speech"
curl -fsS "$PROXY/v1/text-to-speech/$VOICE" \
  -H "xi-api-key: unused" \
  -H "content-type: application/json" \
  -d '{"text":"Halo dari multi-elevenlabs","model_id":"eleven_multilingual_v2"}' \
  -D /tmp/mel-headers.txt \
  --output /tmp/mel-demo.mp3

ls -lh /tmp/mel-demo.mp3 | awk '{print "  file:", $9, $5}'
grep -i '^x-mel' /tmp/mel-headers.txt

echo "→ pool state"
curl -fsS "$PROXY/__stats" | head -20
