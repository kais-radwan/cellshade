// The page only receives text control messages. Frames go in the opposite
// direction, either directly or through a worker on the same loopback host.
export interface PackConfig { deltas: boolean; residuals: boolean }

interface WorkerSocket {
  configurePack(config: PackConfig): void;
  readyState: number;
  acquire(bytes: number): Uint8Array<ArrayBuffer>;
  onmessage?: (e: MessageEvent) => void;
  onclose?: () => void;
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
}

function openWorker(token: string): Promise<WorkerSocket> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(`/frame-worker.js?token=${encodeURIComponent(token)}`);
    // One backing store per outstanding capture. The worker returns ownership
    // as soon as WebSocket.send has copied the bytes, even for partial deltas.
    const free: ArrayBuffer[] = [];
    let leased: Uint8Array<ArrayBuffer> | undefined;
    const socket: WorkerSocket = {
      readyState: WebSocket.CONNECTING,
      configurePack(config) { worker.postMessage(config); },
      acquire(bytes) {
        const buffer = free.pop();
        leased = buffer && buffer.byteLength >= bytes
          ? new Uint8Array(buffer, 0, bytes) : new Uint8Array(bytes);
        return leased;
      },
      send(data) {
        if (typeof data === "string") return worker.postMessage(data);
        // A dense readback already owns its storage. A delta can be a view
        // into WebAssembly memory, which must stay attached to the page.
        const message = data === leased ? data : socket.acquire(data.byteLength);
        if (message !== data) message.set(data);
        worker.postMessage(message, [message.buffer]);
        leased = undefined;
      },
      close() {
        if (socket.readyState === WebSocket.CLOSED) return;
        const connecting = socket.readyState === WebSocket.CONNECTING;
        socket.readyState = WebSocket.CLOSED;
        worker.terminate();
        if (connecting) reject(new Error("frame worker did not connect"));
        else socket.onclose?.();
      },
    };
    worker.onerror = e => { e.preventDefault(); socket.close(); };
    worker.onmessage = e => {
      if (e.data instanceof ArrayBuffer) {
        if (free.length < 3) free.push(e.data);
      } else if (e.data === WebSocket.OPEN) {
        socket.readyState = WebSocket.OPEN;
        resolve(socket);
      } else if (e.data === WebSocket.CLOSED) socket.close();
      else socket.onmessage?.(e);
    };
  });
}

export async function openSocket(token: string, worker: boolean) {
  if (worker) {
    try { return { ws: await openWorker(token), worker: true }; }
    catch { /* Worker unavailable. Keep the direct socket and two readbacks. */ }
  }
  const ws = new WebSocket(`ws://${location.host}/ws?token=${encodeURIComponent(token)}`);
  await new Promise<void>((resolve, reject) => {
    ws.onopen = () => resolve();
    ws.onerror = () => reject(new Error("ws failed"));
  });
  return { ws, worker: false };
}
