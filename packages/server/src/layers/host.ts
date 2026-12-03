import type { WebSocket } from 'ws';
import * as Y from 'yjs';
import * as awarenessProtocol from 'y-protocols/awareness';
import * as syncProtocol from 'y-protocols/sync';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { one, type Pool } from '../db.ts';
import { appendUpdate, compact, loadDoc, projectLayer } from './store.ts';
import { checkUpdate, isEmptyUpdate, type WriteContext } from './validate.ts';

// Hosts live feedback-layer documents (ARCHITECTURE.md §4.2, §4.4). One web
// process holds every live document in memory (§1), so there is no pub/sub.
// The wire protocol is y-websocket's: sync and awareness messages.

const MESSAGE_SYNC = 0;
const MESSAGE_AWARENESS = 1;
const MESSAGE_QUERY_AWARENESS = 3;

/** Close codes in 4400–4499 tell y-websocket clients not to reconnect. */
export const CLOSE_FORBIDDEN = 4403;
export const CLOSE_INVALID = 4400;

const PROJECT_AFTER_MS = 3000;
const UNLOAD_AFTER_MS = 30_000;
const COMPACT_EVERY = 300;
const EDIT_STAMP_MS = 5000;

type Conn = {
  ws: WebSocket;
  person: string;
  readOnly: boolean;
  awarenessIds: Set<number>;
  /** Access is checked when a socket connects; these let it be revoked later. */
  sessionId: string;
  courseId: string;
};

/** Who a socket belongs to, for revoking access later. */
export type Joiner = { person: string; readOnly: boolean; sessionId: string; courseId: string };

type Room = {
  layerId: string;
  doc: Y.Doc;
  awareness: awarenessProtocol.Awareness;
  conns: Set<Conn>;
  ctx: Omit<WriteContext, 'person'>;
  lastSeq: number;
  sinceCompact: number;
  /** Persistence is sequential per room, so updates land in order. */
  chain: Promise<void>;
  projectTimer?: ReturnType<typeof setTimeout>;
  unloadTimer?: ReturnType<typeof setTimeout>;
  claimed: boolean;
  lastStamp: number;
};

/**
 * Hold a socket's messages until it joins a room: clients speak first (sync
 * step 1) as soon as the socket opens, while the server is still checking
 * access and loading the document.
 */
export function bufferMessages(ws: WebSocket): { stop(): Uint8Array[] } {
  const held: Uint8Array[] = [];
  const onMessage = (data: Buffer) => held.push(new Uint8Array(data));
  ws.on('message', onMessage);
  return {
    stop() {
      ws.off('message', onMessage);
      return held;
    },
  };
}

export class LayerHost {
  private rooms = new Map<string, Promise<Room>>();
  /** Loaded rooms, for synchronous revocation. */
  private live = new Map<string, Room>();
  private readonly db: Pool;

  constructor(db: Pool) {
    this.db = db;
  }

  /** Attach a WebSocket to a layer. Staff connections write; students only read. */
  async join(layerId: string, ws: WebSocket, who: Joiner, early?: { stop(): Uint8Array[] }) {
    const room = await this.room(layerId);
    clearTimeout(room.unloadTimer);
    const conn: Conn = { ws, awarenessIds: new Set(), ...who };
    room.conns.add(conn);

    ws.on('message', (data: Buffer) => {
      try {
        this.onMessage(room, conn, new Uint8Array(data));
      } catch (err) {
        console.error('layer message', err);
        ws.close(CLOSE_INVALID, 'bad message');
      }
    });
    ws.on('close', () => this.leave(room, conn));
    if (ws.readyState !== ws.OPEN) {
      this.leave(room, conn);
      return;
    }

    // Start sync: our state vector, then (staff only) who else is here.
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_SYNC);
    syncProtocol.writeSyncStep1(enc, room.doc);
    ws.send(encoding.toUint8Array(enc));
    if (!conn.readOnly) this.sendAwareness(room, conn, [...room.awareness.getStates().keys()]);
    for (const msg of early?.stop() ?? []) this.onMessage(room, conn, msg);
  }

  /**
   * Run a server-side change on a layer's document (return fills reviews),
   * then wait until it is persisted and projected.
   */
  async change(layerId: string, fn: (doc: Y.Doc) => void): Promise<void> {
    const room = await this.room(layerId);
    room.doc.transact(() => fn(room.doc), 'server');
    await this.project(room);
    if (room.conns.size === 0) this.scheduleUnload(room);
  }

  /** Read a document, loading it if needed. */
  async read<T>(layerId: string, fn: (doc: Y.Doc) => T): Promise<T> {
    const room = await this.room(layerId);
    if (room.conns.size === 0) this.scheduleUnload(room);
    return fn(room.doc);
  }

  /** A session ended or changed identity (sign-out, view as): close its sockets. */
  disconnectSession(sessionId: string): number {
    return this.disconnect((c) => c.sessionId === sessionId);
  }

  /** Someone's role in a course changed or ended: close their sockets there; they reconnect with new access. */
  disconnectMember(personId: string, courseId: string): number {
    return this.disconnect((c) => c.person === personId && c.courseId === courseId);
  }

  private disconnect(match: (c: Conn) => boolean): number {
    let n = 0;
    for (const room of this.live.values()) {
      for (const c of room.conns) {
        if (!match(c)) continue;
        // Stop listening first, so nothing it sent after this point is applied.
        c.ws.removeAllListeners('message');
        c.ws.close(CLOSE_FORBIDDEN, 'access changed');
        this.leave(room, c);
        n++;
      }
    }
    return n;
  }

  async closeAll(): Promise<void> {
    for (const p of this.rooms.values()) {
      const room = await p;
      for (const c of room.conns) c.ws.close();
      await this.unload(room);
    }
  }

  // ── internals ─────────────────────────────────────────────────────────

  private room(layerId: string): Promise<Room> {
    let p = this.rooms.get(layerId);
    if (!p) {
      p = this.load(layerId);
      this.rooms.set(layerId, p);
      p.catch(() => this.rooms.delete(layerId));
    }
    return p;
  }

  private async load(layerId: string): Promise<Room> {
    const meta = await one<{ page_count: number | null; problem_ids: string[]; claimed_by: string | null }>(
      this.db,
      `select s.page_count, l.claimed_by,
              coalesce((select array_agg(p.id::text) from problem p where p.assignment_id = s.assignment_id), '{}') as problem_ids
         from feedback_layer l join submission s on s.id = l.submission_id where l.id = $1`,
      [layerId],
    );
    if (!meta) throw new Error(`no layer ${layerId}`);
    const { doc, lastSeq, pending } = await loadDoc(this.db, layerId);
    const room: Room = {
      layerId,
      doc,
      awareness: new awarenessProtocol.Awareness(doc),
      conns: new Set(),
      ctx: { problemIds: new Set(meta.problem_ids), pageCount: meta.page_count },
      lastSeq,
      sinceCompact: pending,
      chain: Promise.resolve(),
      claimed: meta.claimed_by !== null,
      lastStamp: 0,
    };
    room.awareness.setLocalState(null); // the server has no presence of its own
    this.live.set(layerId, room);

    doc.on('update', (update: Uint8Array, origin: unknown) => {
      if (origin === 'load') return;
      // Persist, then fan out to everyone except the sender.
      room.chain = room.chain.then(async () => {
        room.lastSeq = await appendUpdate(this.db, layerId, update);
        room.sinceCompact++;
      });
      room.chain.catch((err) => console.error('persist update', err));
      const enc = encoding.createEncoder();
      encoding.writeVarUint(enc, MESSAGE_SYNC);
      syncProtocol.writeUpdate(enc, update);
      const msg = encoding.toUint8Array(enc);
      for (const c of room.conns) if (c !== origin) c.ws.send(msg);
      this.scheduleProjection(room);
    });

    room.awareness.on('update', ({ added, updated, removed }: AwarenessChange, origin: unknown) => {
      const changed = [...added, ...updated, ...removed];
      if (origin && (origin as Conn).awarenessIds) {
        for (const id of added) (origin as Conn).awarenessIds.add(id);
        for (const id of removed) (origin as Conn).awarenessIds.delete(id);
      }
      for (const c of room.conns) if (!c.readOnly) this.sendAwareness(room, c, changed);
    });
    return room;
  }

  private onMessage(room: Room, conn: Conn, data: Uint8Array) {
    const dec = decoding.createDecoder(data);
    const type = decoding.readVarUint(dec);
    if (type === MESSAGE_SYNC) {
      const step = decoding.readVarUint(dec);
      if (step === syncProtocol.messageYjsSyncStep1) {
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, MESSAGE_SYNC);
        syncProtocol.writeSyncStep2(enc, room.doc, decoding.readVarUint8Array(dec));
        conn.ws.send(encoding.toUint8Array(enc));
      } else {
        this.onUpdate(room, conn, decoding.readVarUint8Array(dec));
      }
    } else if (type === MESSAGE_AWARENESS) {
      const update = decoding.readVarUint8Array(dec);
      if (!conn.readOnly) awarenessProtocol.applyAwarenessUpdate(room.awareness, update, conn);
    } else if (type === MESSAGE_QUERY_AWARENESS) {
      if (!conn.readOnly) this.sendAwareness(room, conn, [...room.awareness.getStates().keys()]);
    }
  }

  private onUpdate(room: Room, conn: Conn, update: Uint8Array) {
    if (isEmptyUpdate(update)) return;
    if (conn.readOnly) {
      conn.ws.close(CLOSE_FORBIDDEN, 'read-only');
      return;
    }
    const err = checkUpdate(room.doc, update, { ...room.ctx, person: conn.person });
    if (err) {
      console.warn(`rejected update on layer ${room.layerId} from ${conn.person}: ${err}`);
      conn.ws.close(CLOSE_INVALID, err.slice(0, 100));
      return;
    }
    Y.applyUpdate(room.doc, update, conn);
    this.stampEdit(room, conn.person);
  }

  /** First write claims the layer (§4.4); last_edit_at feeds "drafted" and "untouched". */
  private stampEdit(room: Room, person: string) {
    const now = Date.now();
    if (room.claimed && now - room.lastStamp < EDIT_STAMP_MS) return;
    room.lastStamp = now;
    const claim = !room.claimed;
    room.claimed = true;
    this.db
      .query(
        `update feedback_layer set last_edit_at = now(),
                claimed_by = coalesce(claimed_by, $2), claimed_at = coalesce(claimed_at, case when $3 then now() end)
          where id = $1`,
        [room.layerId, person, claim],
      )
      .catch((err) => console.error('stamp edit', err));
  }

  private sendAwareness(room: Room, conn: Conn, clients: number[]) {
    if (clients.length === 0) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, MESSAGE_AWARENESS);
    encoding.writeVarUint8Array(enc, awarenessProtocol.encodeAwarenessUpdate(room.awareness, clients));
    conn.ws.send(encoding.toUint8Array(enc));
  }

  private scheduleProjection(room: Room) {
    clearTimeout(room.projectTimer);
    room.projectTimer = setTimeout(() => void this.project(room).catch((err) => console.error('project', err)), PROJECT_AFTER_MS);
  }

  private async project(room: Room) {
    clearTimeout(room.projectTimer);
    await room.chain;
    await projectLayer(this.db, room.layerId, room.doc);
    if (room.sinceCompact >= COMPACT_EVERY) {
      await compact(this.db, room.layerId, room.doc, room.lastSeq);
      room.sinceCompact = 0;
    }
  }

  private leave(room: Room, conn: Conn) {
    room.conns.delete(conn);
    awarenessProtocol.removeAwarenessStates(room.awareness, [...conn.awarenessIds], null);
    if (room.conns.size === 0) this.scheduleUnload(room);
  }

  private scheduleUnload(room: Room) {
    clearTimeout(room.unloadTimer);
    room.unloadTimer = setTimeout(() => {
      if (room.conns.size === 0) void this.unload(room).catch((err) => console.error('unload', err));
    }, UNLOAD_AFTER_MS);
  }

  /** Last connection gone: project, compact, and drop from memory. */
  private async unload(room: Room) {
    clearTimeout(room.unloadTimer);
    clearTimeout(room.projectTimer);
    this.rooms.delete(room.layerId);
    this.live.delete(room.layerId);
    await room.chain;
    await projectLayer(this.db, room.layerId, room.doc);
    await compact(this.db, room.layerId, room.doc, room.lastSeq);
    room.awareness.destroy();
    room.doc.destroy();
  }
}

type AwarenessChange = { added: number[]; updated: number[]; removed: number[] };
