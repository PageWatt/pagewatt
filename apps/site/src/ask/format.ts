// AskBot: turning a model's answer into safe HTML.

export const esc = (s: string) => s.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

/** An answer: escaped, paragraphs, and [n] as links to the sources. */
export function formatAnswer(text: string, sources: Array<{ url: string; title: string }>): string {
  return text.trim().split(/\n{2,}/).map(par => `<p>${esc(par).replace(/\n/g, '<br>').replace(/\[(\d+)\]/g, (m, n: string) => {
    const s = sources[Number(n) - 1];
    return s ? `<a class="chat-cite" href="${esc(s.url)}" title="${esc(s.title)}">[${n}]</a>` : m;
  })}</p>`).join('');
}
