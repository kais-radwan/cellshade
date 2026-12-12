// Served as a same-origin worker by PageHost for live river sessions. Chromium
// can keep draining a large send while the game thread draws the next frame.
const socket = new WebSocket(`ws://${self.location.host}/ws${self.location.search}`);
socket.onopen = () => self.postMessage(WebSocket.OPEN);
socket.onclose = () => self.postMessage(WebSocket.CLOSED);
socket.onmessage = event => self.postMessage(event.data); // JSON control messages
self.onmessage = event => {
  const data = event.data;
  if (socket.readyState === WebSocket.OPEN) socket.send(data);
  if (data instanceof Uint8Array) self.postMessage(data.buffer, [data.buffer]);
};
