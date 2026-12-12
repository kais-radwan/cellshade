// Served by PageHost as a classic, same-origin worker.
import { FramePacket } from "./packet";
import type { PackConfig } from "./socket";

const socket = new WebSocket(`ws://${self.location.host}/ws${self.location.search}`);
const packet = new FramePacket();
let config: PackConfig | undefined;
socket.onopen = () => self.postMessage(WebSocket.OPEN);
socket.onclose = () => self.postMessage(WebSocket.CLOSED);
socket.onmessage = event => self.postMessage(event.data); // JSON control messages
self.onmessage = (event: MessageEvent<string | Uint8Array<ArrayBuffer> | PackConfig>) => {
  const data = event.data;
  if (typeof data === "string") {
    if (socket.readyState === WebSocket.OPEN) socket.send(data);
  } else if (data instanceof Uint8Array) {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(config?.deltas ? packet.packReadback(data, config.residuals) : data);
    }
    // WebSocket.send snapshots even a view into WASM. Only return the lease.
    self.postMessage(data.buffer, { transfer: [data.buffer] });
  } else {
    // These arrive in order with the page's frames, including across resizes.
    config = data;
    packet.reset();
  }
};
