// Minimal Markdown renderer for the reference text; every piece of source text is escaped before it reaches innerHTML.
const MD = (() => {
  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = (text) => text.replace(/[&<>"']/g, (c) => ESCAPES[c]);
  const LIST_ITEM = /^(\s*)([*-]|\d+\.) (.*)$/;

  function link(text, url) {
    if (url.startsWith('#')) return `<a href="#" data-anchor="${url.slice(1)}">${text}</a>`;
    if (url.startsWith('https://')) return `<a href="#" data-url="${url}">${text}</a>`;
    return text;
  }

  function inline(source) {
    const codes = [];
    // NUL marks the code-span placeholders, so it must not come from the source.
    let text = source.replace(/\u0000/g, '').replace(/`([^`]+)`/g, (_, code) => `\u0000${codes.push(code) - 1}\u0000`);
    text = esc(text);
    text = text.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label, url) => link(label, url));
    text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    return text.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(codes[i])}</code>`);
  }

  function list(items) {
    const open = [];
    let html = '';
    for (const item of items) {
      while (open.length && open[open.length - 1].indent > item.indent) html += `</li></${open.pop().tag}>`;
      if (open.length && open[open.length - 1].indent === item.indent) {
        html += '</li>';
      } else {
        const tag = item.ordered ? 'ol' : 'ul';
        open.push({ indent: item.indent, tag });
        html += `<${tag}>`;
      }
      html += `<li>${inline(item.text)}`;
    }
    while (open.length) html += `</li></${open.pop().tag}>`;
    return html;
  }

  function table(rows) {
    const cells = (row) => row.trim().replace(/^\||\|$/g, '').split('|').map((cell) => cell.trim());
    const body = rows.filter((row) => !/^\|[\s:|-]+\|?$/.test(row.trim()));
    const [head, ...rest] = body.map(cells);
    const tr = (row, tag) => `<tr>${row.map((cell) => `<${tag}>${inline(cell)}</${tag}>`).join('')}</tr>`;
    return `<table><thead>${tr(head, 'th')}</thead><tbody>${rest.map((row) => tr(row, 'td')).join('')}</tbody></table>`;
  }

  function block(source) {
    const lines = source.split('\n');
    const out = [];
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      const fence = line.match(/^(\s*)```(.*)$/);
      if (fence) {
        const code = [];
        for (i += 1; i < lines.length && !/^\s*```/.test(lines[i]); i += 1) code.push(lines[i].slice(fence[1].length));
        i += 1;
        const label = fence[2].replace(/theme=\{null\}/, '').trim().split(/\s+/).slice(1).join(' ');
        out.push(`<figure>${label ? `<figcaption>${esc(label)}</figcaption>` : ''}<pre><code>${esc(code.join('\n'))}</code></pre></figure>`);
      } else if (/^#{3,6} /.test(line)) {
        out.push(`<h4>${inline(line.replace(/^#+ /, ''))}</h4>`);
        i += 1;
      } else if (LIST_ITEM.test(line)) {
        const items = [];
        for (; i < lines.length && lines[i].trim() !== '' && !/^\s*```/.test(lines[i]); i += 1) {
          const item = lines[i].match(LIST_ITEM);
          if (item) items.push({ indent: item[1].length, ordered: /\d/.test(item[2]), text: item[3] });
          else if (/^\s/.test(lines[i])) items[items.length - 1].text += ` ${lines[i].trim()}`;
          else break;
        }
        out.push(list(items));
      } else if (line.startsWith('|')) {
        const rows = [];
        for (; i < lines.length && lines[i].startsWith('|'); i += 1) rows.push(lines[i]);
        out.push(table(rows));
      } else if (line.startsWith('>')) {
        const quoted = [];
        for (; i < lines.length && lines[i].startsWith('>'); i += 1) quoted.push(lines[i].replace(/^> ?/, ''));
        const callout = quoted[0].match(/^\[!(\w+)\]$/);
        if (callout) quoted.shift();
        out.push(`<blockquote${callout ? ` class="callout ${callout[1].toLowerCase()}"` : ''}>${block(quoted.join('\n'))}</blockquote>`);
      } else if (line.trim() === '') {
        i += 1;
      } else {
        const para = [];
        for (; i < lines.length && lines[i].trim() !== '' && !/^\s*```|^#{3,6} |^\||^>/.test(lines[i]) && !LIST_ITEM.test(lines[i]); i += 1) para.push(lines[i].trim());
        out.push(`<p>${inline(para.join(' '))}</p>`);
      }
    }
    return out.join('');
  }

  return { inline, block, esc };
})();
