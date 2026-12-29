// Отрисовка Markdown в панели (web/src/lib/markdown.ts): чужой текст не становится разметкой. Результат уходит в innerHTML,
// поэтому тег из текста — это чужой код с правами панели.
import assert from "node:assert/strict";
import { parseMarkdown } from "../../web/src/lib/markdown.ts";
import { ok } from "./kit.ts";

const markdownHtml = (s: string) => parseMarkdown(s).html;

/** Теги, которые рисует сама панель; атрибуты — только её же. */
const OWN = /^<\/?(?:p|h[1-6]|ul|li|ol(?: start="\d+")?|table|thead|tbody|tr|t[hd](?: align="\w+")?|strong|em|del|code(?: class="[^"<>]*")?|pre|blockquote|hr|br|span class="md-(?:ref|img)"|span|a|a class="md-int" href="#\/[\w/%:-]*"|a href="https?:\/\/[^"<>]*" target="_blank" rel="noreferrer"|div class="md-(?:code|table(?: is-wide)?)"|\/div|div|button type="button" class="md-copy" data-copy aria-label="Скопировать код"|button|a class="md-file(?: md-chip" data-look="\w+)?" role="button" tabindex="0" data-file="[^"<>]*"(?: data-line="\d+")? title="[^"<>]*"|img class="md-shot" role="button" tabindex="0" data-file="[^"<>]*" title="[^"<>]*" src="[^"<>]*" alt="[^"<>]*" loading="lazy"|input(?: checked="")? disabled="" type="checkbox")>$/;
const foreign = (html: string) => (html.match(/<[^>]*>?/g) ?? []).filter((t) => !OWN.test(t));

export function markdown() {
  // Косая черта вместо пробела: такой тег marked тегом не считает и отдаёт текстом
  const IMG = "<img/src=x onerror=alert(1)>";
  ok("Markdown: тег после строчного <code>, <kbd>, <pre> остаётся текстом — в абзаце, ссылке, заголовке, списке, таблице и цитате", () => {
    for (const open of ["<code>", "<kbd>", "<pre>", "<script>", "<code><b>"])
      for (const [before, after] of [["", ""], ["текст ", " хвост"], ["[", "](https://a.b)"], ["[", "](#/r/1)"], ["# ", ""], ["- ", ""], ["- [ ] ", ""], ["| а |\n|---|\n| ", " |"], ["> ", ""], ["**", "**"], ["~~", "~~"]]) {
        const html = markdownHtml(`${before}я ${open}${IMG}${after}`);
        assert.deepEqual(foreign(html), [], html);
        assert.ok(html.includes("&lt;img/src=x"), html);
      }
  });
  ok("Markdown: сырой HTML, адрес и подпись ссылки, картинка, код и язык блока кода из текста не выходят", () => {
    for (const s of [
      IMG, `<div>${IMG}</div>`, `<img src=x onerror=alert(1)>`, `<svg/onload=alert(1)>`, `<!-- --> ${IMG}`, `<code>\\${IMG}`, `<code>&#60;img/src=x onerror=alert(1)&#x3e;`, `&#60;img src=x onerror=alert(1)>`, `<code>https://a.b/${IMG}`,
      `![<code>${IMG}](x)`, `![a" onerror="b](x"y)`, `[a](https://a.b/"onclick="alert(1))`, `[a](javascript:alert(1))`, `[<code>${IMG}][r]\n\n[r]: https://a.b "t\\"${IMG}"`,
      `\`${IMG}\``, `\`\`\`x"onclick=1>${IMG}\n${IMG}\n\`\`\``, `    ${IMG}`,
    ]) {
      const html = markdownHtml(s);
      assert.deepEqual(foreign(html), [], `${s}\n${html}`);
    }
  });
  ok("Markdown: путь и картинка, которые ядро подтвердило, — ссылка и картинка панели, но не разметка из их имени", () => {
    const name = 'a" onerror="alert(1).png';
    const o = { file: (raw: string) => ({ path: raw, name, kind: "image" as const, size: 1, mtime: 1 }), picture: (f: { path: string }) => `/api/files/raw?${f.path}"x` };
    for (const s of [`![<code>${IMG}](x"y.png)`, "src/a.ts:4", `<code>src/a.ts ${IMG}`, `[<code>${IMG}](src/a.ts)`, `\`src/a"b.ts\` и \`${IMG}.ts\``]) {
      const html = parseMarkdown(s, o).html;
      assert.deepEqual(foreign(html), [], html);
    }
    assert.match(parseMarkdown("![к](a.png)", o).html, /<img class="md-shot"/);
  });
  ok("Markdown: обычный текст не портится — сущности, сравнения, кавычки, код и ссылки выглядят как раньше", () => {
    assert.equal(markdownHtml(`a & b &lt;x&gt; &nbsp;&#8212; 1 < 2 "да" R&D; &amp;lt;`), `<p>a &amp; b &lt;x&gt; &nbsp;— 1 &lt; 2 &quot;да&quot; R&D; &amp;lt;</p>\n`);
    assert.equal(markdownHtml("<kbd>Ctrl & C</kbd>"), "<p>&lt;kbd&gt;Ctrl &amp; C&lt;/kbd&gt;</p>\n");
    assert.equal(markdownHtml("`a &lt; b` и [x & y](https://a.b/?c=1&d=2)"), `<p><code>a &amp;lt; b</code> и <a href="https://a.b/?c=1&amp;d=2" target="_blank" rel="noreferrer">x &amp; y</a></p>\n`);
    assert.equal(markdownHtml("- **да** _нет_"), "<ul>\n<li><strong>да</strong> <em>нет</em></li>\n</ul>\n");
    // Абзац длиннее расстояния, на котором ищется пара выделению
    assert.ok(markdownHtml(`${"*слово* 2*2 ".repeat(1000)}**да** _нет_ ~~x~~`).endsWith("<strong>да</strong> <em>нет</em> <del>x</del></p>\n"));
  });
  ok("Markdown: строка, на которой разбор вставал на минуты, показывается как есть за секунды и тоже без чужой разметки", () => {
    for (const s of ["*a_".repeat(100_000), "+".repeat(200_000), "~".repeat(200_000), "> ".repeat(20_000)]) {
      const started = performance.now(), html = markdownHtml(`${s}\n\n${IMG}`), took = performance.now() - started;
      assert.ok(took < 5000, `${s.slice(0, 6)}: ${took} мс`);
      assert.ok(html.includes("&lt;img/src=x") && !html.includes("<img"));
    }
  });
}
