// Кодировка вывода команд. Одна команда пишет сразу в нескольких: node и git — UTF-8, сам cmd и старые программы — CP866,
// tree и xcopy — CP1251 (замер на cmd владельца 2026-12-26). Поэтому судится каждая строка. Просить у консоли UTF-8
// (chcp 65001) нельзя: на сам cmd это не действует, а .cmd в CP866 он тогда портит ещё до ядра.
const strict = new TextDecoder("utf-8", { fatal: true });
const loose = new TextDecoder("utf-8");
const dos = new TextDecoder("ibm866");
const ansi = new TextDecoder("windows-1251");

/**
 * Текст из байтов строки или небольшого файла. UTF-8 — когда байты в него складываются, в том числе с редкой поломкой:
 * программа обрезала строку посреди буквы. Иначе 866 или 1251, что похоже на русский текст.
 * ponytail: старые кодировки — только русские; Windows на другом языке — брать её кодовые страницы из системы.
 */
export function textOf(b: Uint8Array): string {
  try {
    return strict.decode(b);
  } catch {
    const text = loose.decode(b);
    const bad = text.match(/\uFFFD/g)?.length ?? 0;
    const good = text.match(/[^\u0000-\u007f\uFFFD]/g)?.length ?? 0;
    if (good >= bad * 3) return text;
  }
  // Заглавные и «а–п» в 866 — 80–AF, в 1251 там букв нет; «р–я» в 1251 — F0–FF, в 866 там редкие знаки. C0–DF не в счёт:
  // в 1251 это заглавные, а в 866 — рамки таблиц
  let oem = 0, win = 0;
  for (const x of b) {
    if (x >= 0x80 && x <= 0xaf) oem++;
    else if (x >= 0xf0) win++;
  }
  return (win > oem ? ansi : dos).decode(b);
}
