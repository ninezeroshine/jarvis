// Проверка версий программ: сравнение, расписание, тишина при сбое сети, закрытие уведомления. Сеть и программы подменены.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { failCode } from "../errors.ts";
import type { Call } from "../http.ts";
import { systemRoutes } from "../routes/system.ts";
import { DEFAULT_SETTINGS, loadSettings } from "../schedule.ts";
import { planSettings, type PatchHost } from "../settings-patch.ts";
import { SOURCES, Updates, compareVersions, repoOf, versionIn, type Get, type UpdateId } from "../updates.ts";
import { ok } from "./kit.ts";

const HOUR = 3600e3;

function setup(over: { on?: string[]; enabled?: boolean; have?: Partial<Record<UpdateId, string | null>>; answers?: Record<string, unknown> } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-upd-"));
  const file = path.join(dir, "updates.json");
  const st = { now: 1_800_000_000_000, asked: [] as string[], enabled: over.enabled ?? true, answers: { ...over.answers } as Record<string, unknown>, sent: 0 };
  const get: Get = async (url) => {
    st.asked.push(url);
    const key = Object.keys(st.answers).find((k) => url.includes(k));
    if (!key) throw new Error("нет сети");
    return st.answers[key];
  };
  const have: Partial<Record<UpdateId, string | null>> = over.have ?? { sdk: "0.3.9", claude: "2.1.357", codex: "0.179.0", agy: "1.6.1" };
  const make = () =>
    new Updates({ enabled: () => st.enabled, engineOn: (id) => (over.on ?? ["claude", "codex", "antigravity"]).includes(id), changed: () => void st.sent++, file, get, installed: async (id) => have[id] ?? null, now: () => st.now, sources: SOURCES });
  return { st, make, file, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
const NET = { "claude-agent-sdk": { latest: "0.3.10" }, "claude-code": { latest: "2.1.357" }, "openai/codex": { latest: "0.180.0", alpha: "0.181.0-alpha.1" }, manifests: { version: "1.6.3" } };

export async function updates(): Promise<void> {
  ok("версии: числа, а не строки; предварительная старше готовой; версия находится в ответе программы", () => {
    assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
    assert.equal(compareVersions("1.2", "1.2.0"), 0);
    assert.equal(compareVersions("1.2.0-rc.1", "1.2.0"), -1);
    assert.equal(compareVersions("1.2.0-rc.10", "1.2.0-rc.9"), 1);
    assert.equal(versionIn("codex-cli 0.180.0"), "0.180.0");
    assert.equal(versionIn("2.1.357 (Claude Code)"), "2.1.357");
    assert.equal(versionIn("не найдено"), null);
    assert.equal(repoOf({ repository: { url: "git+https://github.com/me/jarvis.git" } }), "me/jarvis");
    assert.equal(repoOf({ repository: "github:me/jarvis" }), "me/jarvis");
    assert.equal(repoOf({}), null);
  });

  {
    const { st, make, done } = setup({ answers: NET });
    const u = make();
    await u.tick();
    const v = u.view();
    const asked = st.asked.length;
    st.now += 23 * HOUR;
    await u.tick();
    const same = st.asked.length;
    st.now += 2 * HOUR;
    await u.tick();
    ok("обновления: отстающие названы с командой, свежие — нет; повтор раз в сутки", () => {
      assert.deepEqual(v.items.filter((i) => i.behind).map((i) => i.id), ["sdk", "codex", "agy"]);
      assert.deepEqual(v.fresh, ["sdk", "codex", "agy"]);
      assert.match(v.items.find((i) => i.id === "sdk")!.command, /claude-agent-sdk@0\.3\.10/);
      assert.equal(v.error, null);
      assert.equal(same, asked, "в те же сутки сеть не трогаем");
      assert.ok(st.asked.length > asked);
    });
    const u2 = make();
    u.dismiss("codex", "0.180.0");
    const after = make();
    await after.tick();
    st.answers["openai/codex"] = { latest: "0.181.0" };
    await after.check();
    ok("обновления: закрытое уведомление не возвращается после перезапуска, о следующей версии скажет", () => {
      assert.ok(!u.view().fresh.includes("codex"));
      assert.ok(u.view().items.find((i) => i.id === "codex")!.behind, "в таблице строка остаётся");
      assert.equal(u2.view().checkedAt !== null, true, "время проверки пережило перезапуск");
      assert.ok(after.view().fresh.includes("codex"));
    });
    done();
  }

  {
    const { st, make, done } = setup();
    const u = make();
    await u.tick();
    const first = st.asked.length;
    st.now += HOUR / 2;
    await u.tick();
    const soon = st.asked.length;
    st.now += HOUR;
    await u.tick();
    const v = u.view();
    ok("обновления: нет сети — ничего не отстаёт, повтор не раньше чем через час", () => {
      assert.equal(soon, first);
      assert.ok(st.asked.length > first);
      assert.equal(v.checkedAt, null);
      assert.deepEqual(v.fresh, []);
      assert.match(v.error!, /Не удалось узнать/);
      assert.equal(v.items.find((i) => i.id === "claude")!.installed, "2.1.357", "установленное видно и без сети");
    });
    done();
  }

  {
    const { st, make, done } = setup({ on: ["codex"], enabled: false, answers: NET });
    const u = make();
    await u.tick();
    const refused = await u.check().catch((e: Error) => e);
    const off = u.view();
    const quiet = st.asked.length;
    const said = st.sent;
    await u.tick();
    st.enabled = true;
    await u.tick();
    const on = u.view();
    ok("обновления: выключенная проверка не ходит в сеть ни по таймеру, ни по кнопке (отказ словами), установленное видно; включили — проверка на ближайшем тике; о ненужных программах молчит", () => {
      assert.equal(quiet, 0);
      assert.deepEqual([failCode(refused), (refused as Error).message], [409, "Проверка обновлений выключена: включи «Проверять раз в день»"]);
      assert.deepEqual([off.on, off.items.map((i) => [i.id, i.installed, i.latest])], [false, [["codex", "0.179.0", null]]]);
      assert.equal(said, 1, "известное второй раз не перечитывается");
      assert.deepEqual([on.on, on.fresh], [true, ["codex"]]);
      assert.ok(st.asked.length > 0 && st.asked.every((url) => url.includes("codex")));
    });
    done();
  }

  {
    // Допуск этих адресов вместе с остальными — checks/http.ts
    const { make, done } = setup({ answers: NET });
    const table = systemRoutes({ hub: {} as never, snapshot: () => null, updates: make(), managed: false, exit: () => undefined });
    const call = async (method: string, p: string, b: Record<string, unknown> = {}) => table.find((r) => r.method === method && r.path === p)!.run({ b } as unknown as Call) as { fresh: UpdateId[] };
    const checked = await call("POST", "/api/updates/check");
    const closed = await call("POST", "/api/updates/dismiss", { id: "agy", version: "1.6.3" });
    const seen = await call("GET", "/api/updates");
    const bad = await Promise.all([{ id: "rm", version: "1.0.0" }, { id: "agy" }, {}].map((b) => call("POST", "/api/updates/dismiss", b).catch(failCode)));
    ok("маршруты обновлений: проверка, закрытие уведомления и чтение отвечают одним видом; чужой id и закрытие без версии — 400", () => {
      assert.deepEqual([checked.fresh, closed.fresh], [["sdk", "codex", "agy"], ["sdk", "codex"]]);
      assert.deepEqual(seen, closed);
      assert.deepEqual(bad, [400, 400, 400]);
    });
    done();
  }

  {
    const { file, done } = setup();
    const load = (s: object) => (fs.writeFileSync(file, JSON.stringify(s)), loadSettings({ file }).updateCheck);
    const plan = (updateCheck: unknown) => planSettings(DEFAULT_SETTINGS, { updateCheck } as never, {} as PatchHost, {} as never, new Map()).next.updateCheck;
    ok("настройка проверки обновлений: по умолчанию включена и в старом файле тоже, выключает её правка владельца; не «вкл или выкл» — 400, в файле — умолчание", () => {
      assert.deepEqual([load({}), load({ updateCheck: false }), load({ updateCheck: "нет" })], [true, false, true]);
      assert.deepEqual([plan(false), plan(true)], [false, true]);
      assert.throws(() => plan("нет"), (e) => failCode(e) === 400);
    });
    done();
  }
}
