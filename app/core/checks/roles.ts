// Роли: кто на чём работает при одной, двух и трёх подписках, разделение обязанностей и переезд прежних настроек.
import assert from "node:assert/strict";
import { ROLES, autoRoles, cleanRoles, consultTier, mainEngine, migrateRoles, nearestTier, roleRef, splitRoles, type RoleEngines, type RoleId, type RoleSettings } from "../roles.ts";
import { parseTier, type Tier } from "../engines/tiers.ts";
import { ok } from "./kit.ts";

/** Программы для проверки: что включено и каких уровней у кого нет. Ссылка на уровень читается как в реестре. */
function engines(on: string[], missing: Record<string, Tier[]> = {}, noLead: string[] = []): RoleEngines {
  return {
    on: () => on,
    leads: (id) => !noLead.includes(id),
    has: (id, tier) => on.includes(id) && !missing[id]?.includes(tier),
    ref: (id, tier) => (id === "claude" ? `tier:${tier}` : `${id}/tier:${tier}`),
    idOf: (m) => /^([a-z]+)\//.exec(m)?.[1] ?? "claude",
    tierOf: (m) => parseTier(m.replace(/^[a-z]+\//, "")),
  };
}
const settings = (over: Partial<RoleSettings> = {}): RoleSettings => ({ mainEngine: "", roles: autoRoles(), ...over });
const refs = (s: RoleSettings, e: RoleEngines) => Object.fromEntries(ROLES.filter((r) => r !== "consult").map((r) => [r, roleRef(r as Exclude<RoleId, "consult">, s, e)]));

export function roles(): void {
  ok("роли: на любой одной подписке все роли идут на ней, чужих ссылок нет", () => {
    for (const id of ["claude", "codex", "antigravity"]) {
      const e = engines([id]);
      const p = id === "claude" ? "" : `${id}/`;
      assert.deepEqual(refs(settings(), e), {
        lead: `${p}tier:mid`, helper: `${p}tier:mid`, work: `${p}tier:mid`, plan: `${p}tier:mid`, inspect: `${p}tier:low`,
        review: `${p}tier:top`, service: `${p}tier:low`, morning: `${p}tier:mid`,
      });
    }
    assert.equal(roleRef("work", settings(), engines([])), null, "программ нет — роль идти не может");
  });

  ok("роли: основная программа — выбор владельца, пока она включена и умеет вести разговор", () => {
    const all = engines(["claude", "codex", "antigravity"]);
    assert.equal(mainEngine(settings(), all), "claude");
    assert.equal(mainEngine(settings({ mainEngine: "codex" }), all), "codex");
    assert.equal(mainEngine(settings({ mainEngine: "claude" }), engines(["codex"])), "codex", "основная выключена — следующая включённая");
    assert.equal(mainEngine(settings({ mainEngine: "codex" }), engines(["claude", "codex"], {}, ["codex"])), "claude", "не умеет вести разговор");
    assert.equal(roleRef("inspect", settings({ mainEngine: "codex" }), all), "codex/tier:low");
  });

  ok("роли: уровня у программы нет — ближайший дешевле, потом дороже; каталога ещё нет — просимый", () => {
    assert.equal(roleRef("inspect", settings(), engines(["antigravity"], { antigravity: ["low"] })), "antigravity/tier:mid");
    assert.equal(roleRef("review", settings(), engines(["codex"], { codex: ["top"] })), "codex/tier:mid");
    assert.equal(nearestTier("codex", "mid", engines(["codex"], { codex: ["top", "mid", "low"] })), "mid");
  });

  ok("роли: выбор владельца сильнее авто, обход повторяет Джарвиса, но не старшей моделью", () => {
    const e = engines(["claude", "codex"]);
    const s = settings();
    s.roles.work.model = "codex/gpt-x";
    s.roles.lead.model = "codex/tier:top";
    assert.equal(roleRef("work", s, e), "codex/gpt-x");
    assert.equal(roleRef("morning", s, e), "codex/tier:mid");
    s.roles.lead.model = "codex/tier:low";
    assert.equal(roleRef("morning", s, e), "codex/tier:low");
    s.roles.morning.model = "tier:low";
    assert.equal(roleRef("morning", s, e), "tier:low");
  });

  ok("роли: у консультанта выбирается только уровень", () => {
    const s = settings();
    assert.equal(consultTier(s), "top");
    s.roles.consult.model = "tier:mid";
    assert.equal(consultTier(s), "mid");
    s.roles.consult.model = "codex/gpt-x";
    assert.equal(consultTier(s), "top", "модель чужой программы консультанту не назначить");
  });

  ok("разделение обязанностей: одна подписка — делить не с кем, две и три — разведка и приёмка у другой, резервы у остальных", () => {
    assert.equal(splitRoles(settings(), engines(["codex"])), null);
    const two = splitRoles(settings({ mainEngine: "claude" }), engines(["claude", "codex"]))!;
    assert.equal(two.lead.model, "");
    assert.equal(two.work.model, "");
    assert.equal(two.inspect.model, "codex/tier:low");
    assert.equal(two.review.model, "codex/tier:top");
    assert.deepEqual(two.lead.fallbacks, ["codex/tier:mid"]);
    const three = splitRoles(settings({ mainEngine: "claude" }), engines(["claude", "codex", "antigravity"]))!;
    assert.equal(three.inspect.model, "antigravity/tier:low");
    assert.equal(three.service.model, "antigravity/tier:low");
    assert.equal(three.review.model, "codex/tier:top");
    assert.deepEqual(three.work.fallbacks, ["codex/tier:mid", "antigravity/tier:mid"]);
    const noLow = splitRoles(settings({ mainEngine: "claude" }), engines(["claude", "codex", "antigravity"], { antigravity: ["low"] }))!;
    assert.equal(noLow.inspect.model, "codex/tier:low", "лёгкого уровня нет — следующая по предпочтению");
  });

  ok("разделение обязанностей: уровни мышления владельца сохраняются", () => {
    const s = settings({ mainEngine: "claude" });
    s.roles.work.effort = "high";
    assert.equal(splitRoles(s, engines(["claude", "codex"]))!.work.effort, "high");
  });

  ok("роли из файла: незнакомое отброшено, недостающее — авто", () => {
    const r = cleanRoles({ work: { model: " codex/tier:mid ", effort: "ultra", fallbacks: ["tier:mid", 5, ""] }, чужая: { model: "x" }, plan: "y" });
    assert.deepEqual(r.work, { model: "codex/tier:mid", effort: "", fallbacks: ["tier:mid"] });
    assert.deepEqual(r.plan, { model: "", effort: "", fallbacks: [] });
    assert.deepEqual(Object.keys(r).sort(), [...ROLES].sort());
    assert.deepEqual(cleanRoles(null), autoRoles());
  });

  ok("переезд на роли: Claude включён — поведение прежнее, мышление на месте, а резервы вкладки — у Джарвиса и у всех его исполнителей", () => {
    const old = { jarvisModel: "tier:mid", inspectModel: "sonnet", jarvisFallbacks: ["codex/tier:mid"], jarvisEffort: "high", workerEffort: "xhigh", inspectEffort: "low", engines: { codex: { on: true } } };
    const before = structuredClone(old);
    const m = migrateRoles(old, "claude")!;
    assert.deepEqual(old, before, "прежние поля файла не тронуты");
    assert.equal(m.mainEngine, "claude");
    assert.deepEqual(m.roles.lead, { model: "", effort: "high", fallbacks: ["codex/tier:mid"] });
    assert.deepEqual(ROLES.filter((r) => m.roles[r].fallbacks.length), ["lead", "work", "plan", "inspect", "review"], "помощник, сводки и обход резервов вкладки не брали");
    for (const r of ["work", "plan", "inspect", "review"] as const) assert.deepEqual(m.roles[r].fallbacks, ["codex/tier:mid"], r);
    m.roles.work.fallbacks.push("tier:low");
    assert.deepEqual(m.roles.lead.fallbacks, ["codex/tier:mid"], "список у каждой роли свой");
    assert.equal(m.roles.inspect.model, "sonnet");
    assert.equal(m.roles.work.effort, "xhigh");
    assert.equal(m.roles.plan.effort, "xhigh");
    const e = engines(["claude", "codex"]);
    assert.equal(roleRef("lead", m, e), "tier:mid");
    assert.equal(roleRef("work", m, e), "tier:mid");
  });

  ok("переезд на роли: Джарвис на ChatGPT при включённом Claude — работа остаётся на Claude, как была", () => {
    const m = migrateRoles({ jarvisModel: "codex/tier:mid", engines: { codex: { on: true } } }, "claude")!;
    const e = engines(["claude", "codex"]);
    assert.equal(roleRef("lead", m, e), "codex/tier:mid");
    assert.equal(roleRef("work", m, e), "tier:mid");
  });

  ok("переезд на роли: Claude выключен — мёртвые голые ссылки становятся авто на включённой программе", () => {
    const m = migrateRoles({ jarvisModel: "tier:mid", inspectModel: "tier:low", engines: { claude: { on: false }, antigravity: { on: true } } }, "claude")!;
    assert.equal(m.mainEngine, "antigravity");
    assert.equal(roleRef("inspect", m, engines(["antigravity"])), "antigravity/tier:low");
    const own = migrateRoles({ jarvisModel: "codex/gpt-x", engines: { claude: { on: false }, antigravity: { on: true }, codex: { on: true } } }, "claude")!;
    assert.equal(own.mainEngine, "codex", "основная — программа, на которой уже шёл Джарвис");
    assert.equal(own.roles.lead.model, "codex/gpt-x");
  });

  ok("переезд на роли: второй раз не идёт", () => {
    assert.equal(migrateRoles({ roles: {}, jarvisModel: "codex/tier:mid" }, "claude"), null);
  });
}
