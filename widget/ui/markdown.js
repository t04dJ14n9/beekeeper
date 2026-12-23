// Shows an agent's Markdown. The parser only reads it and the elements are made here, so nothing in it can act as HTML.
// What has no element of its own, such as HTML, a comment or a picture, shows as it was written: nothing is left out.
import { Lexer, lexer } from './marked.js'; // copied from node_modules by `npm run build`

const TAGS = { paragraph: 'p', strong: 'strong', em: 'em', del: 'del', blockquote: 'blockquote', hr: 'hr', br: 'br' };

function el(tag, ...children) {
  const node = document.createElement(tag);
  node.append(...children);
  return node;
}

const all = (tokens = []) => tokens.flatMap(build);

function build(token) {
  if (TAGS[token.type]) return [el(TAGS[token.type], ...all(token.tokens))];
  switch (token.type) {
    case 'space': return [];
    case 'text': return token.tokens ? all(token.tokens) : [token.text];
    case 'escape': return [token.text];
    case 'heading': return [el(`h${token.depth}`, ...all(token.tokens))];
    case 'codespan': return [el('code', token.text)];
    case 'code': return [el('pre', token.text)];
    case 'checkbox': return [token.checked ? '☑ ' : '☐ '];
    case 'link': {
      const label = Object.assign(el('span', ...all(token.tokens)), { className: 'link', title: token.href });
      return /^https?:/.test(token.href) && !token.raw.startsWith('http') && token.text !== token.href ? [label, ` (${token.href})`] : [label];
    }
    case 'list': {
      const list = el(token.ordered ? 'ol' : 'ul', ...token.items.map((item) => Object.assign(el('li', ...all(item.tokens)), { className: item.task ? 'task' : '' })));
      if (token.ordered) list.start = token.start;
      return [list];
    }
    case 'table': {
      const row = (tag, cells) => el('tr', ...cells.map((cell) => Object.assign(el(tag, ...all(cell.tokens)), { align: cell.align ?? '' })));
      return [el('table', row('th', token.header), ...token.rows.map((cells) => row('td', cells)))];
    }
    default: return [token.raw];
  }
}

function safely(read, text) {
  try {
    return all(read(text));
  } catch {
    return [text];
  }
}

/** The nodes for a whole text. */
export const markdown = (text) => safely(lexer, text);
/** The nodes for one line, without lists, headings and the like. */
export const inline = (text) => safely(Lexer.lexInline, text);
