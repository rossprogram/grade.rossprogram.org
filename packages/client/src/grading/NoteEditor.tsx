import { useEffect, useMemo, useRef, useState } from 'react';
import { defaultKeymap } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView, keymap, placeholder } from '@codemirror/view';
import { yCollab, yUndoManagerKeymap } from 'y-codemirror.next';
import type { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { renderTeX, type Macros } from '../tex.ts';

/**
 * TeX source bound to the note's shared Y.Text, so two staff can edit the same
 * note (ARCHITECTURE.md §4.1), with the rendered note underneath.
 */
export function NoteEditor(props: { text: Y.Text; awareness: Awareness; macros: Macros; autoFocus?: boolean }) {
  const host = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const undoManager = new Y.UndoManager(props.text);
    const view = new EditorView({
      parent: host.current!,
      state: EditorState.create({
        doc: props.text.toString(),
        extensions: [
          keymap.of([...yUndoManagerKeymap, ...defaultKeymap]),
          EditorView.lineWrapping,
          placeholder('Write with $…$ for math'),
          EditorView.contentAttributes.of({ 'aria-label': 'Note (TeX)' }),
          yCollab(props.text, props.awareness, { undoManager }),
        ],
      }),
    });
    if (props.autoFocus) view.focus();
    return () => {
      view.destroy();
      undoManager.destroy();
    };
  }, [props.text, props.awareness]);

  return (
    <div className="note-editor">
      <div className="cm-host" ref={host} />
      <RenderedNote text={props.text} macros={props.macros} />
    </div>
  );
}

/** Rendered TeX that follows a Y.Text live. */
export function RenderedNote({ text, macros }: { text: Y.Text; macros: Macros }) {
  const [src, setSrc] = useState(() => text.toString());
  useEffect(() => {
    const fn = () => setSrc(text.toString());
    text.observe(fn);
    fn();
    return () => text.unobserve(fn);
  }, [text]);
  return <TeX src={src} macros={macros} />;
}

export function TeX({ src, macros, className = 'rendered' }: { src: string; macros: Macros; className?: string }) {
  const html = useMemo(() => renderTeX(src, macros), [src, macros]);
  if (!src.trim()) return null;
  return <div className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}
