/** Puts a paragraph before the sign-off ("Thanks," "Best," …), or at the end; once. */
export function beforeSignoff(body: string, text: string): string {
  if (!text || body.includes(text)) return body;
  const lines = body.replace(/\s+$/, '').split('\n');
  const at = lines.map((l) => /^(thanks|thank you|best|cheers|regards|kind regards|warmly|talk soon|all the best|sincerely|—|-- ?$)/i.test(l.trim())).lastIndexOf(true);
  if (at <= 0) return `${lines.join('\n')}\n\n${text}`;
  lines.splice(at, 0, '', text, '');
  return lines.join('\n').replace(/\n{3,}/g, '\n\n');
}
