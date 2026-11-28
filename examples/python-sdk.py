"""
Use the official ElevenLabs Python SDK against the rotation proxy.

    pip install elevenlabs
    mel keys add sk_a sk_b && mel serve &
    python examples/python-sdk.py
"""
import os
from elevenlabs.client import ElevenLabs

client = ElevenLabs(
    api_key="unused",  # the proxy injects a real key
    base_url=os.environ.get("MEL_PROXY", "http://127.0.0.1:8790"),
)

audio = client.text_to_speech.convert(
    voice_id="21m00Tcm4TlvDq8ikWAM",
    text="Halo dunia, ini suara dari key pool.",
    model_id="eleven_multilingual_v2",
)

with open("hello.mp3", "wb") as fh:
    for chunk in audio:
        fh.write(chunk)

print(f"wrote hello.mp3 ({os.path.getsize('hello.mp3')} bytes)")
