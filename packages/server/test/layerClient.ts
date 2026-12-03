import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import type { WebSocket } from 'ws';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import { ORIGIN, type Client, type Ctx } from './helpers.ts';

/** A minimal y-websocket peer over app.injectWS, for tests. */
export async function connectLayer(ctx: Ctx, client: Client, submissionId: string, headers: Record<string, string> = {}) {
  const doc = new Y.Doc();
  let ws!: WebSocket;
  let synced!: () => void;
  const ready = new Promise<void>((r) => (synced = r));
  let closeCode: number | null = null;
  const closed = new Promise<number>((resolve) => {
    void ctx.app
      .injectWS(
        `/api/submissions/${submissionId}/layer`,
        { headers: { ...ORIGIN, cookie: client.cookie, ...headers } },
        {
          onInit(socket) {
            ws = socket;
            socket.on('close', (code: number) => {
              closeCode = code;
              synced();
              resolve(code);
            });
            socket.on('message', (data: Buffer) => {
              const dec = decoding.createDecoder(new Uint8Array(data));
              if (decoding.readVarUint(dec) !== 0) return;
              const enc = encoding.createEncoder();
              encoding.writeVarUint(enc, 0);
              const kind = syncProtocol.readSyncMessage(dec, enc, doc, 'remote');
              if (encoding.length(enc) > 1) socket.send(encoding.toUint8Array(enc));
              if (kind === syncProtocol.messageYjsSyncStep2) synced();
            });
            socket.on('open', () => {
              const enc = encoding.createEncoder();
              encoding.writeVarUint(enc, 0);
              syncProtocol.writeSyncStep1(enc, doc);
              socket.send(encoding.toUint8Array(enc));
            });
          },
        },
      )
      .catch(() => {
        closeCode = -1; // upgrade refused
        resolve(-1);
      });
  });
  doc.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === 'remote' || closeCode !== null) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, update);
    ws.send(encoding.toUint8Array(enc));
  });
  await Promise.race([ready, closed]);
  return {
    doc,
    closed,
    get closeCode() {
      return closeCode;
    },
    close: () => ws?.close(),
  };
}

export const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
