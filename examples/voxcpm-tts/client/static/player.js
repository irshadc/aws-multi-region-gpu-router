// Browser MP3 playback with per-stage timings: MediaSource streaming, or native <audio> as fallback.
export const supportsMse = () => Boolean(window.MediaSource && MediaSource.isTypeSupported('audio/mpeg'));

const now = () => performance.now();

function appendBuffer(buffer, chunk) {
  return new Promise((resolve, reject) => {
    buffer.addEventListener('updateend', resolve, { once: true });
    buffer.addEventListener('error', reject, { once: true });
    buffer.appendBuffer(chunk);
  });
}

async function errorMessage(response) {
  try {
    return (await response.json()).error?.message ?? `HTTP ${response.status}`;
  } catch {
    return `HTTP ${response.status}`;
  }
}

// row: mutable timing record; onChange: redraw callback.
export async function playMse(player, request, row, signal, onChange) {
  const media = new MediaSource();
  player.src = URL.createObjectURL(media);
  await new Promise(resolve => media.addEventListener('sourceopen', resolve, { once: true }));
  const source = media.addSourceBuffer('audio/mpeg');
  const response = await fetch('/v1/tts', {
    method: 'POST', signal, headers: { 'content-type': 'application/json' }, body: JSON.stringify(request),
  });
  if (!response.ok) throw new Error(await errorMessage(response));
  row.machine = response.headers.get('x-router-machine');
  const reader = response.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    row.firstByte ??= now() - row.started;
    await appendBuffer(source, value);
    row.firstPlayable ??= now() - row.started;
    if (player.paused) {
      await player.play();
      row.playbackStart = now() - row.started;
      onChange();
    }
  }
  row.downloadDone = now() - row.started;
  if (media.readyState === 'open') media.endOfStream();
  await new Promise(resolve => (player.ended ? resolve() : player.addEventListener('ended', resolve, { once: true })));
  row.playbackEnd = now() - row.started;
}

export async function playNative(player, request, row, onChange) {
  const params = new URLSearchParams({ text: request.text, client_request_id: request.client_request_id });
  player.src = `/v1/tts?${params}`;
  // <audio> exposes no first-byte event; loadeddata fires only after the browser has buffered enough to play.
  player.addEventListener('loadeddata', () => {
    row.firstPlayable = now() - row.started;
    onChange();
  }, { once: true });
  player.addEventListener('playing', () => {
    row.playbackStart = now() - row.started;
    onChange();
  }, { once: true });
  try {
    await player.play();
    await new Promise((resolve, reject) => {
      player.addEventListener('ended', resolve, { once: true });
      player.addEventListener('error', () => reject(player.error), { once: true });
    });
  } catch (error) {
    // <audio> cannot read a JSON error body; the router keeps the failed request's record by id.
    throw new Error(await routerError(request.client_request_id) ?? error?.message ?? 'playback failed');
  }
  row.playbackEnd = now() - row.started;
  // Resource Timing gives the real first byte of the media request when the browser records it.
  const entry = performance.getEntriesByName(new URL(player.src, location.href).href)
    .find(e => e.startTime >= row.started); // Safari may issue range requests; the first one carries first audio
  if (entry?.responseStart > 0) row.firstByte = entry.responseStart - row.started;
}

async function routerError(id) {
  const response = await fetch(`/v1/requests/${encodeURIComponent(id)}`);
  if (!response.ok) return null;
  const record = (await response.json()).data;
  return record?.error ? `Router: ${record.error}` : null;
}
