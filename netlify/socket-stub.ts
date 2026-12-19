import net from 'node:net';
import tls from 'node:tls';

// Netlify Functions run on Node, which has no cloudflare:sockets module. Keep
// the same small connect() shape used by worker/socket-fetch.ts, backed by
// Node's TCP and TLS sockets, so the normal identified-reader fallback still
// works for sites that refuse the shared fetch path.
interface ConnectOptions {
  secureTransport?: 'on' | 'off';
}

interface SocketLike {
  readable: ReadableStream<Uint8Array>;
  writable: WritableStream<Uint8Array>;
  close: () => Promise<void>;
}

export function connect(
  address: { hostname: string; port: number },
  options: ConnectOptions = {},
): SocketLike {
  const secure = options.secureTransport === 'on';
  const socket = secure
    ? tls.connect({
        host: address.hostname,
        port: address.port,
        servername: address.hostname,
        ALPNProtocols: ['http/1.1'],
      })
    : net.connect({ host: address.hostname, port: address.port });

  let closed = false;
  const finish = () => {
    if (closed) return;
    closed = true;
    try {
      socket.destroy();
    } catch {
      // The socket may already be closed.
    }
  };

  const readable = new ReadableStream<Uint8Array>({
    start(controller) {
      let ended = false;
      const close = () => {
        if (ended) return;
        ended = true;
        try {
          controller.close();
        } catch {
          // The stream may already be closed.
        }
      };
      socket.on('data', (chunk: Buffer) => {
        if (ended) return;
        try {
          controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        } catch {
          ended = true;
        }
      });
      socket.on('end', close);
      socket.on('close', close);
      socket.on('error', (error) => {
        if (ended) return;
        ended = true;
        try {
          controller.error(error);
        } catch {
          // The stream may already be closed.
        }
      });
    },
    cancel() {
      finish();
    },
  });

  const writable = new WritableStream<Uint8Array>({
    write(chunk) {
      return new Promise<void>((resolve, reject) => {
        if (closed) {
          reject(new Error('socket closed'));
          return;
        }
        socket.write(chunk, (error?: Error | null) => {
          if (error) reject(error);
          else resolve();
        });
      });
    },
    close() {
      return new Promise<void>((resolve) => {
        if (closed) {
          resolve();
          return;
        }
        socket.end(() => resolve());
      });
    },
    abort() {
      finish();
    },
  });

  return {
    readable,
    writable,
    close: () => {
      finish();
      return Promise.resolve();
    },
  };
}
