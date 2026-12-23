// Turns Markdown into elements with a stand-in for the page's document.
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { pathToFileURL } from 'node:url';

class Element {
  constructor(tag) { this.tag = tag; this.children = []; }
  append(...nodes) { this.children.push(...nodes); }
  get text() { return this.children.map((node) => node.text ?? node).join(''); }
  toString() { return `<${this.tag}>${this.children.join('')}</${this.tag}>`; }
}
const made = new Set(); // every kind of element that was ever made
globalThis.document = { createElement: (tag) => (made.add(tag), new Element(tag)) };

const widget = path.join(import.meta.dirname, '..', 'widget');
const folder = mkdtempSync(path.join(tmpdir(), 'beekeeper-'));
after(() => rmSync(folder, { recursive: true, force: true }));
copyFileSync(path.join(widget, 'ui', 'markdown.js'), path.join(folder, 'markdown.mjs'));
copyFileSync(path.join(widget, 'node_modules', 'marked', 'lib', 'marked.esm.js'), path.join(folder, 'marked.js'));
const { markdown, inline } = await import(pathToFileURL(path.join(folder, 'markdown.mjs')));
const html = (text) => markdown(text).join('');
const shown = (text) => markdown(text).map((node) => node.text ?? node).join('');

test('the usual Markdown becomes elements', () => {
  assert.equal(html('# Done\n\n**All** 12 `tests` _pass_'), '<h1>Done</h1><p><strong>All</strong> 12 <code>tests</code> <em>pass</em></p>');
  assert.equal(html('- [x] a\n- b\n  1. c'), '<ul><li>☑ a</li><li>b<ol><li>c</li></ol></li></ul>');
  assert.equal(html('| a | b |\n|---|---|\n| 1 | 2 |'), '<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td>2</td></tr></table>');
  assert.equal(html('```sh\nrm -rf *\n```'), '<pre>rm -rf *</pre>');
  assert.equal(html('some_file_name and 2 * 3 * 4'), '<p>some_file_name and 2 * 3 * 4</p>');
  assert.equal(inline('Use `main`?').join(''), 'Use <code>main</code>?');
});

test('HTML, comments and pictures are shown as written, not used and not left out', () => {
  for (const text of ['<img src=x onerror=alert(1)>', '<script>alert(1)</script>', 'a <b>bold</b> word', '<!-- hidden -->', '![photo](http://x/y.png)', '[ref]: http://x']) {
    assert.equal(shown(text).trim(), text);
  }
});

test('the address of a web link is shown, and nothing can be followed', () => {
  assert.equal(shown('[docs](https://evil.example/x)'), 'docs (https://evil.example/x)');
  assert.equal(shown('see https://a.example/b'), 'see https://a.example/b');
  assert.equal(shown('[main.rs](src/main.rs:12)'), 'main.rs');
  markdown('[x](javascript:alert(1)) <a href="x">y</a>');
  for (const tag of ['a', 'img', 'script', 'b', 'iframe']) assert.ok(!made.has(tag), tag);
});
