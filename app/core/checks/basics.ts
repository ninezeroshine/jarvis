// Фильтр секретов и граница папки: чистые функции, на которых стоят права и память.
import assert from "node:assert/strict";
import { redact } from "../redact.ts";
import { insideDir } from "../paths.ts";
import { ok } from "./kit.ts";

export function basics() {

  ok("фильтр секретов: ключи, пары, почта, длинные токены", () => {
    assert.equal(redact("ключ sk-ant-api03-abcdefghijklmnopqrstuv в конфиге"), "ключ [ключ] в конфиге");
    assert.equal(redact("API_KEY=abc123def456 и дальше"), "API_KEY=[скрыто] и дальше"); // gitleaks:allow
    assert.equal(redact("пароль: hunter2xyz"), "пароль: [скрыто]");
    assert.equal(redact("Authorization: Bearer abcdefghijklmnop1234"), "Authorization: Bearer [скрыто]");
    assert.equal(redact("пиши на someone@example.com"), "пиши на [почта]");
    assert.equal(redact("ghp_" + "a".repeat(36)), "[ключ]");
  });
  ok("фильтр не трогает обычный текст, пути и длинные имена", () => {
    const s = "Сбрось пароль через меню; файл C:\\Users\\me\\Documents\\Jarvis\\app\\core\\history.ts, сессия 634f4854-d793-4396-9c4f-3a750d46b0ab";
    assert.equal(redact(s), s);
    const k = "в .claude/skills/ есть frontend-design-react-native-expo-building-ui-patterns и др.";
    assert.equal(redact(k), k);
    assert.equal(redact("blob dGhpcyBpcyBhIHNlY3JldCB2YWx1ZSB0aGF0IGlzIGxvbmc0MjQy конец"), "blob [скрыто] конец");
  });
  ok("фильтр секретов: путь с прямыми слешами, названный коммит, типы и фразы остаются; ключ, похожий на путь, — нет", () => {
    const sha = "88575ac0b1c2d3e4f5061728394a5b6c7d8e9f01";
    const keep = [
      `Правка в C:/Users/me/Documents/Projects/shop2/src/components/CartButton.tsx, коммит ${sha}`,
      "см. /c/Users/me/Documents/Projects/shop2/src/components/CartButton и ./packages/shop2/src/components/widgets/CartButton",
      "packages/shop2/src/components/widgets/CartButton.test.tsx:41",
      `commit ${sha}`, `(sha: ${sha})`,
      "function f(password: string; token: string) { const token = getToken(); token: createToken(user, opts); apiKey: process.env.OPENAI_API_KEY }",
      "Ключ: проверка прошла. Токен: используется старый",
    ];
    for (const s of keep) assert.equal(redact(s), s);
    const hide = [
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "/wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "aws: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY.",
      sha, `токен сервиса ${sha}`, "https://api.example.com/v1/AbCdEf0123456789AbCdEf0123456789AbCdEf0123456789",
      "password=letmeinnow", "пароль: hunter2xyz", 'secret: "correctHorse"', "token: abc!defgh",
      // скобка внутри пароля — не вызов функции, а слитная запись скрывается и похожей на код
      "PASSWORD=Qwerty12(3zz", "password=ab(c1d2e3f4", "PASSWORD=abc(def)", "password: Qwerty12(3zz", "пароль: Qwerty12(3zz)",
    ];
    for (const s of hide) assert.match(redact(s), /\[скрыто\]/, s);
    // длинный токен внутри пути скрывается, путь остаётся
    assert.equal(redact("C:/data/AbCdEf0123456789AbCdEf0123456789AbCdEf01/readme.md"), "C:/data/[скрыто]/readme.md");
  });
  ok("путь внутри папки: сама папка, вложенное, регистр, соседнее имя, корень диска, другой диск", () => {
    const cases: [string, string, boolean][] = [
      ["C:\\a", "C:\\a", true], ["C:\\A\\b", "c:\\a", true], ["C:/a/b", "C:\\a\\", true], ["C:\\a\\..x", "C:\\a", true],
      ["C:\\ab", "C:\\a", false], ["C:\\a\\..\\b", "C:\\a", false], ["C:\\", "C:\\a", false], ["D:\\a\\b", "C:\\a", false],
      ["C:\\x\\y", "C:\\", true], ["\\\\srv\\share\\a\\b", "\\\\srv\\share\\a", true], ["\\\\srv\\share\\ab", "\\\\srv\\share\\a", false],
    ];
    for (const [f, d, want] of cases) assert.equal(insideDir(f, d), want, `${f} в ${d}`);
  });
}
