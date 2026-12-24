// Хранилище ключей по HTTP. Закрыто и чтение: имена, выдачи и последние символы — не для любого локального процесса.
import { fail, failCode } from "../errors.ts";
import { KB, MB, type Call, type Route } from "../http.ts";
import { keysApi, type KeysApiDeps } from "../vault.ts";

export function keyRoutes(d: KeysApiDeps): Route[] {
  const run = async ({ req, url, b }: Call) => {
    let out: unknown;
    try {
      out = await keysApi(d, req.method ?? "GET", url.pathname, b);
    } catch (e) {
      if (failCode(e)) throw e;
      // Текст неожиданной ошибки может нести значение ключа: ни в ответ, ни в журнал он не идёт
      const code = (e as { code?: unknown }).code;
      console.error("[keys]", url.pathname, (e as Error).name, typeof code === "string" ? code : "");
      throw fail("Операция с ключами не удалась. Подробности не показываю: в них могло быть значение.", 500);
    }
    if (out === null) throw fail("Нет такого адреса", 404);
    return out;
  };
  const ANY = "/api/keys(?:/.*)?";
  return [
    { method: "GET", path: ANY, run },
    // Импорт несёт файл копии целиком
    { method: "POST", path: "/api/keys/import", body: MB, run },
    { method: "POST", path: ANY, body: 64 * KB, run },
  ];
}
