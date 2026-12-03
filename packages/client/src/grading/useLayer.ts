import { useEffect, useState } from 'react';
import { WebsocketProvider } from 'y-websocket';
import * as Y from 'yjs';

export type Presence = { id: string; name: string; page?: number; problem?: string | null };

export type LayerConnection = {
  doc: Y.Doc;
  provider: WebsocketProvider;
  /** connecting → synced; closed with the server's reason when it refuses us. */
  status: 'connecting' | 'synced' | 'offline' | 'closed';
  closeReason: string | null;
};

/**
 * Connect to a submission's feedback layer (ARCHITECTURE.md §4.2). Staff get
 * a read-write peer; a student viewing returned feedback a read-only one.
 * Cross-tab BroadcastChannel sync is off so every change passes the server's
 * checks.
 */
export function useLayer(submissionId: string, me: Presence | null): LayerConnection | null {
  const [conn, setConn] = useState<LayerConnection | null>(null);

  useEffect(() => {
    const doc = new Y.Doc();
    const base = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/submissions`;
    const provider = new WebsocketProvider(base, `${submissionId}/layer`, doc, { disableBc: true });
    let state: LayerConnection = { doc, provider, status: 'connecting', closeReason: null };
    const update = (patch: Partial<LayerConnection>) => {
      state = { ...state, ...patch };
      setConn(state);
    };
    setConn(state);
    provider.on('sync', (synced: boolean) => synced && update({ status: 'synced' }));
    provider.on('status', ({ status }: { status: string }) => {
      if (status === 'disconnected' && state.status !== 'closed') update({ status: 'offline' });
    });
    provider.on('connection-close', (event: CloseEvent | null) => {
      // 44xx: the server refused us or our change; y-websocket won't reconnect.
      if (event && event.code >= 4400 && event.code < 4500) update({ status: 'closed', closeReason: event.reason || 'Connection refused' });
    });
    return () => {
      provider.destroy();
      doc.destroy();
    };
  }, [submissionId]);

  // Presence: who is here, and on which problem.
  useEffect(() => {
    if (!conn || !me) return;
    conn.provider.awareness.setLocalStateField('user', me);
  }, [conn?.provider, me?.id, me?.name, me?.problem, me?.page]);

  return conn;
}

export function usePresence(conn: LayerConnection | null): Presence[] {
  const [people, setPeople] = useState<Presence[]>([]);
  useEffect(() => {
    if (!conn) return;
    const aw = conn.provider.awareness;
    const read = () => {
      const seen = new Map<string, Presence>();
      aw.getStates().forEach((s, clientId) => {
        const u = s.user as Presence | undefined;
        if (u && clientId !== aw.clientID) seen.set(u.id, u);
      });
      setPeople([...seen.values()]);
    };
    aw.on('change', read);
    read();
    return () => aw.off('change', read);
  }, [conn?.provider]);
  return people;
}

/** Re-render when a Yjs type (deeply) changes. */
export function useYChange(type: Y.AbstractType<any> | null | undefined): number {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!type) return;
    const fn = () => setN((x) => x + 1);
    type.observeDeep(fn);
    return () => type.unobserveDeep(fn);
  }, [type]);
  return n;
}
