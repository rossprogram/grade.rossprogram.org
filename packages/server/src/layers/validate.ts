import * as Y from 'yjs';
import { MAX_NOTE_BODY, NOTE_KEYS, validateAnchor, validateStroke } from '@grade/shared';

/** What a writer may touch, from the layer's submission and assignment. */
export type WriteContext = {
  person: string;
  problemIds: ReadonlySet<string>;
  pageCount: number | null;
};

/**
 * Check an incoming update against the layer schema (ARCHITECTURE.md §4.2)
 * before it touches the live document. Yjs trusts clients, so this is what
 * makes authorship meaningful.
 *
 * The update is applied to a throwaway copy, and every type the transaction
 * changed is inspected. Returns an error message, or null if the update is fine.
 *
 *  - strokes: new keys only (strokes are immutable), each a valid stroke by
 *    this person; deleting anyone's stroke is allowed (eraser, undo).
 *  - notes: a new note must be authored by this person with a valid anchor;
 *    an existing note may have its anchor moved and its body edited by any
 *    staff member, but never its author or creation time. Bodies are plain text.
 *  - reviews: keyed by a problem of this assignment, marked by this person.
 *  - nothing else.
 */
/** Note bodies are plain text: no formatting attributes, no embedded objects or types. */
const isPlainText = (t: Y.Text) => t.toDelta().every((op: { insert: unknown; attributes?: unknown }) => typeof op.insert === 'string' && !op.attributes);

export function checkUpdate(doc: Y.Doc, update: Uint8Array, ctx: WriteContext): string | null {
  const clone = new Y.Doc();
  Y.applyUpdate(clone, Y.encodeStateAsUpdate(doc));
  const strokes = clone.getMap('strokes');
  const notes = clone.getMap<Y.Map<unknown>>('notes');
  const reviews = clone.getMap('reviews');
  const hadStroke = new Set(strokes.keys());
  const hadNote = new Set(notes.keys());
  let error: string | null = null;
  const fail = (msg: string) => {
    error ??= msg;
  };

  const checkNoteMap = (m: unknown, isNew: boolean) => {
    if (!(m instanceof Y.Map)) return fail('note is not a map');
    if (isNew) {
      const keys = [...m.keys()].sort();
      if (keys.join() !== [...NOTE_KEYS].sort().join()) return fail('note has the wrong fields');
      if (m.get('author') !== ctx.person) return fail('note author must be the writer');
      if (typeof m.get('createdAt') !== 'number') return fail('note needs createdAt');
    }
    if (!validateAnchor(m.get('anchor'), ctx)) return fail('invalid anchor');
    const body = m.get('body');
    if (!(body instanceof Y.Text)) return fail('note body must be text');
    if (body.length > MAX_NOTE_BODY) return fail('note is too long');
    if (!isPlainText(body)) return fail('note body must be plain text');
  };

  clone.on('afterTransaction', (tr: Y.Transaction) => {
    for (const [changed, keys] of tr.changed) {
      const type = changed as unknown;
      if (type === strokes) {
        for (const key of keys) {
          const v = strokes.get(key!);
          if (v === undefined) continue; // deleted
          if (hadStroke.has(key!)) fail('strokes are immutable');
          else if (!validateStroke(v, { author: ctx.person, pageCount: ctx.pageCount ?? undefined })) fail('invalid stroke');
        }
      } else if (type === notes) {
        for (const key of keys) {
          const v = notes.get(key!);
          if (v === undefined) continue; // deleted
          if (hadNote.has(key!)) fail('notes cannot be replaced');
          else checkNoteMap(v, true);
        }
      } else if (type === reviews) {
        for (const key of keys) {
          const v = reviews.get(key!) as { by?: unknown; at?: unknown } | undefined;
          if (v === undefined) continue; // unmarked
          if (!ctx.problemIds.has(key!)) fail('unknown problem');
          else if (typeof v !== 'object' || v === null || Object.keys(v).length !== 2 || v.by !== ctx.person || typeof v.at !== 'number') {
            fail('invalid review mark');
          }
        }
      } else if (type instanceof Y.Map && (type._item?.parent as unknown) === notes) {
        // An existing note: only its anchor may change.
        for (const key of keys) {
          if (key !== 'anchor') fail(`note ${key} cannot change`);
        }
        checkNoteMap(type, false);
      } else if (type instanceof Y.Text && type._item?.parent instanceof Y.Map && ((type._item.parent as Y.Map<unknown>)._item?.parent as unknown) === notes) {
        if (type.length > MAX_NOTE_BODY) fail('note is too long');
        else if (!isPlainText(type)) fail('note body must be plain text');
      } else {
        fail('unexpected change');
      }
    }
  });

  try {
    Y.applyUpdate(clone, update);
  } catch {
    fail('malformed update');
  }
  // An update that depends on state the server lacks can't be checked yet.
  if (clone.store.pendingStructs || clone.store.pendingDs) fail('update depends on unknown state');
  clone.destroy();
  return error;
}

/** True if an update carries no content (sync step 2 from an empty client). */
export function isEmptyUpdate(update: Uint8Array): boolean {
  const { structs, ds } = Y.decodeUpdate(update);
  return structs.length === 0 && ds.clients.size === 0;
}
