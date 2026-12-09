// Minimal WHEP (WebRTC-HTTP Egress Protocol) player for MediaMTX.
// Token goes in the query string; MediaMTX forwards it to the API's /media/auth hook.
const MEDIA_BASE = (import.meta.env.VITE_MEDIA_URL || `http://${location.hostname}:8889`).replace(/\/$/, '');

export async function playWhep(video, path, getToken) {
  const pc = new RTCPeerConnection();
  pc.addTransceiver('video', { direction: 'recvonly' });
  pc.addTransceiver('audio', { direction: 'recvonly' });
  pc.ontrack = (e) => {
    video.srcObject = e.streams[0] || new MediaStream([e.track]);
    video.play().catch(() => {});
  };
  try {
    await pc.setLocalDescription(await pc.createOffer());
    const token = await getToken(path);
    const res = await fetch(`${MEDIA_BASE}/${path}/whep?token=${encodeURIComponent(token)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/sdp' },
      body: pc.localDescription.sdp,
    });
    if (!res.ok) throw Object.assign(new Error(`stream "${path}" unavailable (${res.status})`), { status: res.status });
    await pc.setRemoteDescription({ type: 'answer', sdp: await res.text() });
    return pc;
  } catch (error) {
    pc.close();
    throw error;
  }
}
