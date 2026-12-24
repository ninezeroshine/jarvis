// Каталог моделей над настоящим реестром: роли на одной, двух и трёх подписках, уровень ссылки выключенной программы и
// список, которого программа ещё не отдала. Сами программы выдуманы и не запускаются.
import assert from "node:assert/strict";
import { Engines, type Engine } from "../engines/types.ts";
import type { Tier } from "../engines/tiers.ts";
import { ModelCatalog } from "../models.ts";
import { ROLES, autoRoles, roleRef, splitRoles, type RoleId, type RoleSettings } from "../roles.ts";
import { fakeSettings, ok } from "./kit.ts";

/** Программа с моделью на каждом уровне, кроме названных: «small» — лёгкая, «main» — рабочая, «big» — старшая. */
function engine(id: string, missing: Tier[] = [], lead = true): Engine {
  const byTier = { low: "small", mid: "main", top: "big" } as const;
  const have = (["low", "mid", "top"] as const).filter((t) => !missing.includes(t));
  return {
    id, title: id.toUpperCase(),
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead, worker: true, ownerMcp: false, projectRules: false },
    resolve: (name) => have.map((t) => byTier[t] as string).find((m) => m === name) ?? null,
    tierOf: (m) => have.find((t) => byTier[t] === m) ?? null,
    tierModel: (t) => (have.includes(t) ? byTier[t] : null),
    models: async () => have.map((t) => ({ id: byTier[t], title: `${id} ${byTier[t]}`, hint: "", efforts: ["low", "high"], tier: t })),
    efforts: () => ["low", "high"],
    available: async () => ({ ok: true }),
    query: () => { throw new Error("программа в проверке не запускается"); },
  };
}

const PROGRAMS = ["claude", "codex", "antigravity"];
function catalog(on: string[], list: Engine[] = PROGRAMS.map((id) => engine(id))) {
  let listed = 0;
  const c = new ModelCatalog(new Engines(list, (id) => on.includes(id)), { settings: () => fakeSettings(), guardPctOf: () => 95, onListed: async () => void listed++ });
  return { c, listed: () => listed };
}
const settings = (mainEngine = ""): RoleSettings => ({ mainEngine, roles: autoRoles() });
const PLAIN = ROLES.filter((r): r is Exclude<RoleId, "consult"> => r !== "consult");

export async function models() {
  ok("каталог: на любой одной подписке все роли идут на ней, и каждая ссылка — настоящая модель", () => {
    for (const id of PROGRAMS) {
      const { c } = catalog([id]);
      const p = id === "claude" ? "" : `${id}/`;
      assert.deepEqual(Object.fromEntries(PLAIN.map((r) => [r, c.modelFor(roleRef(r, settings(), c)!)])), {
        lead: `${p}main`, helper: `${p}main`, work: `${p}main`, plan: `${p}main`, inspect: `${p}small`, review: `${p}big`, service: `${p}small`, morning: `${p}main`,
      });
    }
    assert.equal(roleRef("work", settings(), catalog([]).c), null, "включённых программ нет — роли идти не на чем");
  });

  ok("каталог: две и три подписки делят роли; программа без нужного уровня или без разговора ведущего их не берёт", () => {
    const two = splitRoles(settings("claude"), catalog(["claude", "codex"]).c)!;
    assert.deepEqual([two.lead.model, two.inspect.model, two.review.model, two.work.fallbacks], ["", "codex/tier:low", "codex/tier:top", ["codex/tier:mid"]]);
    const three = splitRoles(settings("codex"), catalog(PROGRAMS).c)!;
    assert.deepEqual([three.inspect.model, three.review.model, three.lead.fallbacks], ["antigravity/tier:low", "tier:top", ["tier:mid", "antigravity/tier:mid"]]);
    const noLow = splitRoles(settings("claude"), catalog(PROGRAMS, [engine("claude"), engine("codex"), engine("antigravity", ["low"], false)]).c)!;
    assert.deepEqual([noLow.inspect.model, noLow.lead.fallbacks, noLow.work.fallbacks], ["codex/tier:low", ["codex/tier:mid"], ["codex/tier:mid", "antigravity/tier:mid"]]);
  });

  ok("каталог: уровень ссылки известен и у выключенной программы, уровень имени — только у включённой", () => {
    const { c } = catalog(["claude"]);
    assert.deepEqual([c.tierOf("codex/tier:top"), c.tierOf("tier:mid"), c.tierOf("codex/big"), c.tierOf("big"), c.tierOf("чужая")], ["top", "mid", null, "top", null]);
    const s = settings();
    s.roles.lead.model = "codex/tier:top";
    assert.equal(roleRef("morning", s, c), "codex/tier:mid", "обход старшей моделью не идёт, даже пока её программа выключена");
  });

  const { c, listed } = catalog(["claude", "codex"]);
  const cold = [c.namedModelProblem("codex/нет"), c.namedModelProblem("claude/нет"), c.namedModelProblem("claude/main"), c.namedModelProblem("чужая/x")];
  const list = await c.models();
  const warm = [c.namedModelProblem("codex/нет"), c.namedModelProblem("codex/main"), c.namedModelProblem("main")];
  ok("каталог: пока программа не отдала список, её модель не названа несуществующей; отдала — отказ со списком; имя двух программ — неоднозначно", () => {
    assert.match(cold[0]!, /пока не проверить: список моделей программы CODEX ещё не получен/);
    assert.match(cold[1]!, /недоступна: её программа выключена/, "имена без префикса реестр знает и до списка");
    assert.equal(cold[2], null);
    assert.match(cold[3]!, /недоступна: её программа выключена/);
    assert.match(warm[0]!, /недоступна.+Сейчас есть: codex\/small \(codex small\)/);
    assert.equal(warm[1], null);
    assert.match(warm[2]!, /неоднозначно\. Укажи программу и модель: main, codex\/main\./);
    assert.equal(listed(), 1, "ядру сказано о списке один раз");
  });
  ok("каталог: в списке и сводке — все включённые программы на равных, ссылки на уровни раньше имён, выключенной нет", () => {
    assert.deepEqual(list.slice(0, 6).map((m) => m.value), ["tier:mid", "tier:low", "tier:top", "codex/tier:mid", "codex/tier:low", "codex/tier:top"]);
    assert.deepEqual([...new Set(c.lineup.map((m) => m.program))], ["CLAUDE", "CODEX"]);
    assert.deepEqual(c.tiersView("codex").levels.map((l) => [l.ref, l.title]), [["codex/tier:top", "codex big"], ["codex/tier:mid", "codex main"], ["codex/tier:low", "codex small"]]);
    assert.equal(c.midLabel("codex"), "codex main");
  });
}
