import type { Email } from './mail.ts';

// Every automated email, built from one description into a plain-text part and
// an HTML part. The HTML is the conservative kind mail clients agree on: one
// table-based column, inline styles, no images (often blocked), no web fonts,
// a link button made of a table cell. Dark-mode rules apply where the client
// supports them (Apple Mail, iOS); elsewhere the light version shows.

export type Block =
  | { kind: 'heading'; text: string }
  | { kind: 'text'; text: string }
  /** A one-time code, large and spaced, easy to read and copy. */
  | { kind: 'code'; code: string }
  | { kind: 'button'; label: string; url: string }
  /** Rows of: what, how many, where. */
  | { kind: 'list'; items: { title: string; detail: string; url: string }[] }
  | { kind: 'fine'; text: string; link?: { label: string; url: string } };

export type Message = {
  to: string;
  subject: string;
  /** The line mail clients show after the subject in the inbox. */
  preview: string;
  blocks: Block[];
};

export type Site = { publicUrl: string; help: string };

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const FONT = `-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif`;
const MONO = `'Courier New', Courier, ui-monospace, monospace`;
const C = { page: '#f3f2ee', card: '#ffffff', ink: '#16161a', muted: '#62616b', rule: '#e4e2dc', codeBg: '#f3f2ee', button: '#16161a', buttonInk: '#ffffff' };

function blockHtml(b: Block): string {
  switch (b.kind) {
    case 'heading':
      return `<h1 class="ink" style="margin:0 0 16px;font:600 22px/1.3 ${FONT};color:${C.ink};">${esc(b.text)}</h1>`;
    case 'text':
      return `<p class="ink" style="margin:0 0 16px;font:16px/1.55 ${FONT};color:${C.ink};">${esc(b.text)}</p>`;
    case 'code':
      return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 20px;"><tr><td class="codebox" style="background:${C.codeBg};border-radius:8px;padding:14px 22px;">
<span class="ink" style="font:700 32px/1 ${MONO};letter-spacing:8px;color:${C.ink};">${esc(b.code)}</span></td></tr></table>`;
    case 'button':
      return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:4px 0 20px;"><tr><td class="button" style="background:${C.button};border-radius:6px;">
<a href="${esc(b.url)}" class="button-ink" style="display:inline-block;padding:12px 22px;font:600 16px/1 ${FONT};color:${C.buttonInk};text-decoration:none;border-radius:6px;">${esc(b.label)}</a></td></tr></table>`;
    case 'list':
      return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;border-top:1px solid ${C.rule};" class="rule">${b.items
        .map(
          (i) => `<tr><td class="rule" style="padding:12px 0;border-bottom:1px solid ${C.rule};">
<a href="${esc(i.url)}" class="ink" style="font:600 16px/1.4 ${FONT};color:${C.ink};text-decoration:underline;">${esc(i.title)}</a>
<div class="muted" style="font:14px/1.4 ${FONT};color:${C.muted};">${esc(i.detail)}</div></td></tr>`,
        )
        .join('')}</table>`;
    case 'fine':
      return `<p class="muted" style="margin:0 0 12px;font:14px/1.5 ${FONT};color:${C.muted};">${esc(b.text)}${
        b.link ? ` <a href="${esc(b.link.url)}" class="muted" style="color:${C.muted};text-decoration:underline;">${esc(b.link.label)}</a>` : ''
      }</p>`;
  }
}

function blockText(b: Block): string {
  switch (b.kind) {
    case 'heading':
      return b.text;
    case 'text':
      return b.text;
    case 'code':
      return `    ${b.code}`;
    case 'button':
      return `${b.label}:\n${b.url}`;
    case 'list':
      return b.items.map((i) => `* ${i.title} (${i.detail})\n  ${i.url}`).join('\n\n');
    case 'fine':
      return b.link ? `${b.text} ${b.link.label}:\n${b.link.url}` : b.text;
  }
}

const footerText = (site: Site) => `Replies to this address are not read. For help, write to ${site.help}.`;

export function renderEmail(m: Message, site: Site): Email {
  const host = site.publicUrl.replace(/^https?:\/\//, '');
  const text = `${m.blocks.map(blockText).join('\n\n')}\n\n--\n${footerText(site)}\n${host}\n`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${esc(m.subject)}</title>
<style>
  @media (prefers-color-scheme: dark) {
    .page { background: #111114 !important; }
    .card { background: #1c1c21 !important; border-color: #2c2c33 !important; }
    .ink { color: #ececf0 !important; }
    .muted { color: #a3a2ad !important; }
    .rule { border-color: #2c2c33 !important; }
    .codebox { background: #26262c !important; }
    .button { background: #ececf0 !important; }
    .button-ink { color: #16161a !important; }
  }
  @media (max-width: 560px) { .card { padding: 24px 20px !important; } }
</style>
</head>
<body class="page" style="margin:0;padding:0;background:${C.page};">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(m.preview)}&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;&#8199;&#847;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" class="page" style="background:${C.page};">
<tr><td align="center" style="padding:32px 12px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;">
    <tr><td style="padding:0 4px 14px;">
      <a href="${esc(site.publicUrl)}" class="ink" style="font:700 20px/1 ${MONO};color:${C.ink};text-decoration:none;">grade<span class="muted" style="font-weight:400;color:${C.muted};">.rossprogram.org</span></a>
    </td></tr>
    <tr><td class="card" style="background:${C.card};border:1px solid ${C.rule};border-radius:10px;padding:32px;">
${m.blocks.map(blockHtml).join('\n')}
    </td></tr>
    <tr><td style="padding:16px 4px 0;">
      <p class="muted" style="margin:0;font:13px/1.5 ${FONT};color:${C.muted};">Replies to this address are not read. For help, write to <a href="mailto:${esc(site.help)}" class="muted" style="color:${C.muted};">${esc(site.help)}</a>.<br>Ross Mathematics Foundation · 1644 Andover Rd., Columbus, OH 43212</p>
    </td></tr>
  </table>
</td></tr>
</table>
</body>
</html>
`;
  return { to: m.to, subject: m.subject, text, html };
}
