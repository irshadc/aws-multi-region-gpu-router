# VoxCPM2 request samples

| File | Input → output | Use it from the dashboard |
|---|---|---|
| `text-to-audio.json` | text → audio | Request configuration → Text only → Use this voice, then Play one in browser or Start |
| `text-audio-to-audio.json` | text + reference audio → audio | Request configuration → Sample voice → Use this voice, then Play one in browser or Start |
| `voice/sample-voice.json` | the sample voice: clip, transcript, source and license | Listen to it under Sample voice |

The dashboard lists these samples under Request configuration → Samples, with curl commands for the router you are signed in to. Every curl needs a Cognito ID token of the dashboard user pool in `$ID_TOKEN`.

## Text only

```bash
curl -N -X POST "$ROUTER_URL/v1/svc/tts-voxcpm/generate" \
  -H 'content-type: application/json' -H "authorization: Bearer $ID_TOKEN" \
  -d '{"target_text":"Your order has been shipped and will arrive on Monday."}' -o text-only.mp3
```

## Reference voice

Encode the clip once, then send its latents and transcript with every request:

```bash
LATENTS=$(curl -s -X POST "$ROUTER_URL/v1/svc/tts-voxcpm/encode_latents" \
  -H 'content-type: application/json' -H "authorization: Bearer $ID_TOKEN" \
  -d "{\"wav_base64\":\"$(base64 -w0 voice/sample-voice.flac)\",\"wav_format\":\"flac\"}" | jq -r .prompt_latents_base64)
curl -N -X POST "$ROUTER_URL/v1/svc/tts-voxcpm/generate" \
  -H 'content-type: application/json' -H "authorization: Bearer $ID_TOKEN" \
  -d "{\"target_text\":\"Your order has been shipped and will arrive on Monday.\",\"prompt_latents_base64\":\"$LATENTS\",\"prompt_text\":\"Mister Quilter is the apostle of the middle classes, and we are glad to welcome his gospel.\"}" \
  -o reference-voice.mp3
```

## Sample voice source

`voice/sample-voice.flac` is LibriSpeech dev-clean utterance 1272-128104-0000 (speaker 1272), read from a LibriVox public-domain recording. LibriSpeech is published under CC BY 4.0 by Vassil Panayotov, Guoguo Chen, Daniel Povey and Sanjeev Khudanpur ([OpenSLR 12](https://www.openslr.org/12)).
