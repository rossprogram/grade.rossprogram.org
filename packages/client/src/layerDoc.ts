import * as Y from 'yjs';
import { newId } from './ink/store.ts';

// Spike-only stand-in for the server (ARCHITECTURE.md §4.2). The layer is
// kept in localStorage so a reload keeps the ink, and mirrored between tabs
// over BroadcastChannel so strokes arriving from "another grader" exercise the
// same observer path the WebSocket will use.

const REMOTE = 'remote';

export type LocalLayer = { doc: Y.Doc; close(): void };

export function openLocalLayer(key: string): LocalLayer {
  const storageKey = `grade-spike:layer:${key}`;
  const doc = new Y.Doc();
  const saved = localStorage.getItem(storageKey);
  if (saved) Y.applyUpdate(doc, fromBase64(saved), 'storage');

  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    try {
      localStorage.setItem(storageKey, toBase64(Y.encodeStateAsUpdate(doc)));
    } catch (err) {
      console.warn('could not persist layer', err);
    }
  };

  const channel = new BroadcastChannel(storageKey);
  const onUpdate = (update: Uint8Array, origin: unknown) => {
    if (origin !== REMOTE) channel.postMessage({ kind: 'update', update });
    clearTimeout(timer);
    timer = setTimeout(save, 400);
  };
  doc.on('update', onUpdate);
  channel.onmessage = (ev: MessageEvent<{ kind: 'hello' | 'update'; update: Uint8Array }>) => {
    Y.applyUpdate(doc, ev.data.update, REMOTE);
    if (ev.data.kind === 'hello') channel.postMessage({ kind: 'update', update: Y.encodeStateAsUpdate(doc) });
  };
  channel.postMessage({ kind: 'hello', update: Y.encodeStateAsUpdate(doc) });

  return {
    doc,
    close() {
      clearTimeout(timer);
      save();
      doc.off('update', onUpdate);
      channel.close();
      doc.destroy();
    },
  };
}

/** Per-tab identity, so two tabs act as two graders and undo stays scoped. */
export function spikeAuthor(): string {
  let id = sessionStorage.getItem('grade-spike:author');
  if (!id) {
    id = `grader-${newId().slice(0, 6)}`;
    sessionStorage.setItem('grade-spike:author', id);
  }
  return id;
}

function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
