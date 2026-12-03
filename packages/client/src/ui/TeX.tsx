import { useMemo } from 'react';
import { renderTeX, type Macros } from '../tex.ts';

/** Rendered note text: escaped prose and KaTeX math (see tex.ts). */
export function TeX({ src, macros, className = 'rendered' }: { src: string; macros: Macros; className?: string }) {
  const html = useMemo(() => renderTeX(src, macros), [src, macros]);
  if (!src.trim()) return null;
  return <div className={className} dangerouslySetInnerHTML={{ __html: html }} />;
}
