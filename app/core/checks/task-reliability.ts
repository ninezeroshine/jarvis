// Проверки на синтетических файлах и событиях реального диспетчера. Никаких внешних программ.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Readable } from "node:stream";
import assert from "node:assert/strict";
import { Attachments } from "../attachments.ts";
import { Control } from "../control.ts";
import { inputOf } from "../engines/codex/translate.ts";
import { promptBlocks } from "../engines/antigravity/translate.ts";
import { claude } from "../engines/claude.ts";
import type { Engine } from "../engines/types.ts";
import { TaskMeter } from "../task-usage.ts";
import { loopSign } from "../runner.ts";
import { quality, sampleJournals } from "../task-quality.ts";
import { WriteGuard, versionOf } from "../claim.ts";
import { placeKey } from "../paths.ts";
import { endTurn, fakeSettings, init, multiSdk, ok, picks, workSpare, reply, say, snap, tick } from "./kit.ts";

function fixture(scan = false) {
  const stream = (s: string) => `<< /Length ${s.length} >>\nstream\n${s}\nendstream`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>",
    ...[6, 7].map(n => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 120] /Resources << /Font << /F1 5 0 R >> >> /Contents ${n} 0 R >>`),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream("BT /F1 14 Tf 12 70 Td (PAGE_ONE) Tj ET"),
    stream(scan ? "q 230 0 0 110 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /RGB /F /AHx ID ff0000> EI Q" : "BT /F1 14 Tf 12 70 Td (API_EXPORT_42) Tj ET"),
  ];
  let pdf = "%PDF-1.4\n";
  const xref = ["0000000000 65535 f "];
  objects.forEach((s, i) => {
    xref.push(`${String(pdf.length).padStart(10, "0")} 00000 n `);
    pdf += `${i + 1} 0 obj\n${s}\nendobj\n`;
  });
  const start = pdf.length;
  return Buffer.from(pdf + `xref\n0 ${xref.length}\n${xref.join("\n")}\ntrailer\n<< /Size ${xref.length} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`, "ascii");
}

export async function taskReliability() {
  const lab = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-e2e-")));
  const ctrls: Control[] = [];
  try {
    const store = new Attachments(path.join(lab, "store"));
    const upload = (buf: Buffer) => store.receive(Readable.from([buf]), "source.pdf");
    const doc = await upload(fixture());
    const scan = await upload(fixture(true));
    const broken = await upload(Buffer.from("%PDF-1.4\noops\n"));
    ok("J5. Целый PDF в Claude, в остальных движках доступна метка второй страницы и PNG скана", () => {
      assert.equal(store.documentProblem([doc.id, scan.id], false), null);
      const full = store.compose("verify", [doc.id], { tool: true });
      assert(Array.isArray(full.content) && full.content.some(b => b.type === "document"));
      for (const convert of [inputOf, promptBlocks]) {
        const { content } = store.compose("verify", [doc.id, scan.id], { tool: false, nativePdf: false });
        const blocks = convert(content);
        assert(blocks.some(b => b.type === "text" && String(b.text).includes("API_EXPORT_42") && String(b.text).includes("2/2")));
        assert(blocks.some(b => b.type === "image" && String(b.url ?? b.data).includes("iVBOR")));
        assert(!JSON.stringify(blocks).includes("не передано"));
      }
      assert.match(store.documentProblem([broken.id], false)!, /PDF/);
      assert.match(store.documentProblem([broken.id], true)!, /PDF/);
      assert.match(store.documentProblem(["not-an-id"], false)!, /недоступно/);
    });

    const root = path.join(lab, "app");
    const file = path.join(root, "export.ts");
    fs.mkdirSync(root);
    fs.writeFileSync(file, "v1");
    const link = path.join(lab, "alias");
    fs.symlinkSync(root, link, "junction");
    const booth = async () => {
      const first = multiSdk(), next = multiSdk();
      const alt: Engine = {
        id: "cx", title: "Test", account: "Mock", guardPct: 90, limits: async () => [],
        traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, projectRules: false },
        resolve: m => m === "mid" ? m : null, tierOf: () => "mid", tierModel: t => t === "mid" ? "mid" : null,
        models: async () => [{ id: "mid", title: "mid", hint: "", efforts: [] }], efforts: () => [], available: async () => ({ ok: true }), query: next.q,
      };
      const settings = fakeSettings({ roles: picks({ lead: { model: "tier:mid" }, ...workSpare(["cx/tier:mid"]) }), engines: { cx: { on: true } }, autoChainLimit: 10 });
      const ctl = new Control({ emit: () => {}, projects: () => [{ id: "doc:demo", name: "Demo", kind: "documents", status: "active", path: root }] as any[],
        liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => {}, settings: () => settings,
        query: first.q, engines: [claude({ query: first.q }), alt], attachments: store, persist: false, reportGapMs: 0,
        outboxFile: path.join(lab, "outbox.json"),
        engineLimits: () => [{ engine: "cx", title: "Test", account: "Mock", name: "CX", guardPct: 90,
          probe: { running: false, lastError: null, lastAt: null },
          groups: [{ group: "CX", models: ["cx/mid"], windows: [{ window: "5h", pct: 92, resetsAt: Date.now() + 3600000, at: Date.now(), label: "5h", ms: null, fresh: true, history: [] }] }] }],
      });
      ctrls.push(ctl);
      await ctl.models();
      return { ctl, first, next };
    };
    const { ctl, first, next } = await booth();
    const lead = ctl.sendJarvis("Check export", [doc.id]);
    await tick();
    const senior = first.sessions.at(-1)!;
    init(senior, "lead");
    const start = (task: string, writeFiles: string[]) => ctl.dispatchRun(lead, { project: "Demo", role: "work", task, attachments: [doc.id], writeFiles }, false);
    assert(start("EXPORT", ["export.ts"]).ok);
    const worker = [...ctl.runs.values()].find(r => r.kind === "worker")!;
    const agent = first.sessions.at(-1)!;
    init(agent, "worker");
    assert(start("Independent", ["docs.md"]).ok);
    const second = [...ctl.runs.values()].at(-1)!;
    const conflict = start("Conflict", ["export.ts"]);
    assert(conflict.ok);
    const blocked = [...ctl.runs.values()].at(-1)!;
    await tick();
    ok("Ожидание своего исполнителя: ведущему и в ленте назван общий файл, а не чужой ведущий", () => {
      assert.match(conflict.text, new RegExp(`ждёт: общий файл export\\.ts правит исполнитель Джарвиса — #/r/${worker.id}`));
      assert.doesNotMatch(conflict.text, /разных ведущих/);
      const line = blocked.items.flatMap(x => x.k === "note" && x.text.startsWith("Не стартует сам") ? [x.text] : []);
      assert.equal(line.length, 1);
      assert.match(line[0]!, /общий файл export\.ts/);
      assert.doesNotMatch(line[0]!, /помощника закроют/);
    });
    ok("J6. Параллельны независимые файлы, пересечение одного ведущего попадает в очередь. Ссылки и новые файлы нормализованы", () => {
      assert.equal(second.status, "working");
      assert.equal(blocked.status, "queued");
      assert.equal(placeKey(path.join(link, "src", "new.ts")), placeKey(path.join(root, "src", "new.ts")));
      assert.notEqual(placeKey(root), placeKey(root + "2"));
    });
    const guard = new WriteGuard();
    const target = { file_path: file };
    ok("J6. Конфликт чужой правки, ручное изменение, повторная сверка и освобождение без потери текста", () => {
      assert.equal(guard.check(worker, "a", "Read", target), null);
      assert.equal(guard.check(worker, "b", "Edit", target), null);
      assert.match(guard.check(second, "c", "Write", { file_path: path.join(link, "export.ts") })!, /Пересечение/);
      assert.equal(guard.check(second, "d", "Bash", { command: "npm run fix" }), null);
      assert.equal(guard.check(second, "e", "Read", target), null);
      fs.writeFileSync(file, "owner-change");
      assert.match(guard.check(worker, "b", "Edit", target, true)!, /изменился/);
      guard.release(worker);
      assert.match(guard.check(second, "f", "Write", target)!, /изменился/);
      assert.equal(fs.readFileSync(file, "utf8"), "owner-change");
      assert.equal(guard.check(second, "g", "Read", target), null);
      assert.equal(guard.check(second, "h", "Edit", target), null);
      guard.finished(second, "h", true);
      assert.equal(guard.check(worker, "i", "PowerShell", { command: "Get-Content -Raw export.ts" }), null);
      assert.equal(guard.check(second, "j#1", "Write", target), null);
      fs.writeFileSync(file, "other writer");
      guard.finished(second, "j", true);
      assert.match(guard.check(worker, "k", "Write", target)!, /изменился/);
      guard.begin(worker);
      fs.writeFileSync(file, "owner-change");
      assert.match(guard.check(worker, "l", "Edit", target)!, /изменился/);
    });
    // Случай 18.12: исполнители одного ведущего в своих рабочих копиях вне папки проекта и на разных файлах общей папки
    const copies = ["dh-a", "dh-b"].map(n => path.join(lab, "worktrees", n));
    const card = (n: number) => ({ file_path: path.join(copies[n]!, "card.md") });
    for (const dir of copies) fs.mkdirSync(dir, { recursive: true });
    for (const n of [0, 1]) fs.writeFileSync(card(n).file_path, "v1");
    ok("J6. Команда оболочки папку не держит: рабочие копии вне проекта, чтения и сборки идут рядом с записью соседа. Один файл у двоих и правка после чужой записи без перечитывания отклоняются", () => {
      const side = new WriteGuard();
      const sh = (r: typeof worker, command: string, name = "Bash") => side.check(r, "sh", name, { command });
      // Сосед на середине: правит файл проекта и файл своей рабочей копии, там же идёт его сборка
      assert.equal(side.check(worker, "w1", "Edit", target), null);
      assert.equal(side.check(worker, "w2", "Edit", card(0)), null);
      assert.equal(sh(worker, `cd "${copies[0]}" && npm run build`), null);
      // Второй исполнитель: своя рабочая копия, команды в общей папке и чтения
      for (const c of [`cd "${copies[1]}" && npm run build`, `git -C "${copies[1]}" commit -m card`, `git worktree add "${copies[1]}-2"`, "pnpm stack:versions", "node scripts/bencho-pull.ts", "npm run fix",
        "ls", `ls "${copies[0]}"`, "grep -rn export .", "rg export", "pnpm --version", "gh api repos/o/r/pulls", "git show HEAD", "git log -3", "git diff"])
        assert.equal(sh(second, c), null, c);
      for (const c of ["Get-ChildItem", `Get-ChildItem "${copies[0]}"`, "Select-String -Pattern export -Path export.ts", "node --version"]) assert.equal(sh(second, c, "PowerShell"), null, c);
      assert.equal(side.check(second, "s1", "Edit", card(1)), null);
      assert.equal(side.check(second, "s2", "Write", { file_path: path.join(root, "notes.md") }), null);
      // Настоящее пересечение: тот же файл проекта и тот же файл чужой рабочей копии
      assert.match(side.check(second, "s3", "Edit", target)!, /Пересечение правок: export\.ts/);
      assert.match(side.check(second, "s4", "Write", card(0))!, /Пересечение правок: card\.md/);
      // Сосед закончил правку, файл свободен. Его команда переписала файл после чужого чтения: запись без перечитывания не проходит
      side.finished(worker, "w2", true);
      assert.equal(side.check(second, "s5", "Read", card(0)), null);
      assert.equal(sh(worker, "npm run fix"), null);
      fs.writeFileSync(card(0).file_path, "formatted");
      side.finished(worker, "sh", true);
      assert.match(side.check(second, "s6", "Edit", card(0))!, /изменился/);
      assert.equal(side.check(second, "s7", "Read", card(0)), null);
      assert.equal(side.check(second, "s8", "Edit", card(0)), null);
    });
    ctl.stopRun(second.id);
    ctl.stopRun(blocked.id);
    ctl.sendRun(worker.id, "OWNER_CORRECTION Preserve the existing export API");
    await tick();
    const command = (id: string, failed: boolean) => {
      reply(agent, { type: "tool_use", id, name: "PowerShell", input: { command: "npm run check" } });
      agent.push({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, is_error: failed, content: "synthetic" }] } });
    };
    command("check1", true);
    reply(agent, say("Tests still fail. The requested fix is incomplete."));
    await endTurn(agent);
    agent.push({ crash: "idle closure" });
    await tick();
    ok("J4. Конец хода и падение простаивающего транспорта не превращают провал теста в успех", () => {
      assert.equal(worker.view().outcome?.state, "failed");
      assert.equal(worker.view().outcome?.evidence[0]?.tool, "check1");
      assert.throws(() => ctl.acceptResult(worker.id, worker.view().outcome!.id));
      const card = lead.items.findLast(it => it.k === "delegation" && it.runId === worker.id);
      assert(card?.k === "delegation" && card.outcome?.state === "failed");
    });
    const picked = ctl.resolveModel("tier:mid", "default");
    ctl["onQuota"]({ rejected: true, scope: "all", untilMs: Date.now() + 3600000, windows: [] }, picked);
    ctl.dispatchRun(lead, { project: "Demo", task: "NEXT_STEP", role: "work", continueOf: worker.id, writeFiles: ["export.ts"] }, false);
    const proposal = lead.items.findLast(it => it.k === "proposal");
    assert(proposal?.k === "proposal" && proposal.state === "open", "reserve must wait");
    assert.equal(next.sessions.length, 0);
    const resumed = ctl.answerProposal(lead.id, proposal.id, true)!;
    await tick();
    const continued = next.sessions.at(-1)!;
    const prompt = JSON.stringify(continued.contents);
    ok("J8. Дефект → уточнение → резерв 92% → одно одобрение. В итоговом запросе есть страница 2, уточнение и один отчёт", () => {
      assert.equal(next.sessions.length, 1);
      assert.match(prompt, /OWNER_CORRECTION/);
      assert.match(prompt, /API_EXPORT_42/);
      assert.equal(prompt.split("Tests still fail").length - 1, 1);
      assert.equal(resumed.taskId, worker.taskId);
      assert.equal(ctl.list().find(x => x.id === worker.id)?.outcome?.state, "stale");
    });
    init(continued, "second");
    reply(continued, say("Report without evidence"));
    await endTurn(continued);
    const result = resumed.view().outcome!;
    assert.equal(result.state, "unchecked");
    ctl.acceptResult(resumed.id, result.id);
    const copy = await booth();
    const baseline = copy.first.sessions.length + copy.next.sessions.length;
    const saved = [...ctl.runs.values()].map(snap);
    copy.ctl.restoreAll(saved);
    const restored = copy.ctl.get(resumed.id);
    ok("J8. Восстановление без запроса к модели, ручное принятие связано с версией. Последующая правка сбрасывает доверие", () => {
      assert.equal(copy.first.sessions.length + copy.next.sessions.length, baseline);
      assert.equal(restored.view().outcome?.state, "manual");
      assert.equal(restored.view().outcome?.accepted, resumed.view().outcome?.accepted);
      assert.equal(copy.ctl.list().find(v => v.id === resumed.id)?.taskStats?.runs, 2);
      fs.writeFileSync(file, "later owner edit");
      assert.equal(restored.review.current(restored, true)?.state, "stale");
      assert.throws(() => copy.ctl.acceptResult(restored.id, result.id));
    });
    if (restored.taskState) restored.taskState.criteria = ["npm run check"];
    restored.review.start(restored, "unknown", "Bash", { command: "npm run check" });
    restored.review.finish("unknown", false);
    assert.equal(restored.review.complete(restored).state, "unchecked");
    restored.review.start(restored, "ok", "Bash", { command: "npm run check" });
    restored.review.finish("ok", false, 0);
    ok("J4. Точный критерий подтверждён для актуальной версии, поздний результат и новый запрос его не наследуют", () => {
      assert.equal(restored.review.complete(restored).state, "verified");
      restored.review.finish("ok", true);
      assert.equal(restored.review.current(restored)?.state, "verified");
      restored.taskState!.version++;
      assert.equal(restored.review.current(restored)?.state, "stale");
      restored.taskState!.version--;
    });
    ok("Показ итога сверяет метки файла и читает содержимое, только когда они сменились. Решение читает содержимое всегда", () => {
      const now = versionOf(file);
      const shown = now.slice(0, now.lastIndexOf("-") + 1) + "прежнее";
      assert.equal(versionOf(file, shown), shown);
      assert.equal(versionOf(file), now);
      const look = () => {
        (restored.review as unknown as { lastRead?: unknown }).lastRead = undefined;
        return restored.review.current(restored)?.state;
      };
      assert.equal(look(), "verified");
      const text = fs.readFileSync(file, "utf8");
      fs.writeFileSync(file, text + " и правка");
      assert.notEqual(versionOf(file, shown), shown);
      assert.equal(look(), "stale");
      fs.writeFileSync(file, text);
      assert.equal(look(), "stale", "метки уже другие: прежний итог не возвращается сам");
    });
    const samples = path.join(lab, "samples");
    fs.mkdirSync(samples);
    fs.writeFileSync(path.join(samples, "new.json"), JSON.stringify(snap(restored)));
    fs.writeFileSync(path.join(samples, "old.json"), JSON.stringify(snap(worker)));
    fs.writeFileSync(path.join(samples, "corrupt.json"), "{");
    ok("J7. Выборка по задачам содержит один результат двух запусков, учитывает срок наблюдения и возврат по тому же критерию", () => {
      const { rows, skipped } = sampleJournals(samples, "doc:demo", "work");
      assert.equal(skipped, 1);
      assert.equal(rows.length, 2);
      assert.equal(quality(rows, Date.now(), 7).pending, 1);
      const later = Date.now() + 8 * 86400000;
      const summary = quality([...rows, ...rows], later, 7);
      assert.equal(summary.tasks, 1);
      assert.equal(summary.runs, 2);
      assert.equal(summary.withoutReopen, 1);
      const failed = rows.flatMap(r => r.history).find(e => e.state === "failed")!;
      rows[0]!.history.push({ ...failed, at: later - 6 * 86400000 });
      assert.equal(quality(rows, later, 7).repeatFailure, 1);
      assert.equal(quality(rows, later, 7).withoutReopen, 0);
    });
    measure();
  } finally {
    for (const c of ctrls) for (const r of c.runs.values()) r.stop();
    fs.rmSync(lab, { recursive: true, force: true });
  }
}

function measure() {
  ok("J7. Длинная работа, одинаковые чтения и ошибки. Ссылка на последний удачный шаг не переходит на исправленный ход", () => {
    const active = new TaskMeter();
    const failed = Array.from({ length: 60 }, () => ({ sig: "Bash\ncheck", out: "same error", ok: false }));
    const reads = failed.map(() => ({ sig: "Read\ndemo", out: "same section", ok: true }));
    const useful = reads.map((r, i) => ({ ...r, out: "section " + i }));
    assert.equal(loopSign(useful), null);
    assert.ok(loopSign(reads));
    active.result("a", useful.length, null, null);
    assert.equal(active.view().repeats, 0);
    active.result("a", failed.length, null, loopSign(failed), { wrap: false, lastOk: "step-2" });
    const next = new TaskMeter();
    next.restore(active.snapshot());
    next.result("a", 1, null, null, { wrap: true });
    assert.deepEqual(next.view().repeatHint, { step: "step-2" });
    assert.ok(!JSON.stringify(next.snapshot()).includes("same error"));
    next.result("a", useful.length, null, loopSign(useful));
    assert.equal(next.view().repeatHint, undefined);
    assert.equal(next.view().repeats, 1);
    assert.equal(next.view().steps, 181);
    const other = new TaskMeter();
    other.result("b", 60, null, loopSign(reads), { wrap: false, lastOk: "do not persist arbitrary contents" });
    assert.deepEqual(other.view().repeatHint, {});
    assert.equal(other.view().turns, 1);
  });
  const meter = new TaskMeter();
  const total = (n: number) => ({ inputTokens: n, cachedInputTokens: n / 2, outputTokens: n / 5, reasoningOutputTokens: n / 10 });
  meter.codex("session", total(100));
  const resumed = new TaskMeter();
  resumed.restore(meter.snapshot());
  resumed.process(true);
  resumed.codex("session", total(150));
  resumed.codex("session", total(150));
  ok("J7. Прирост 50 при 100 → 150 → 150, кэш и рассуждение не складываются повторно, время работы и ожидания отдельно", () => {
    assert.deepEqual(resumed.view().tokens, { input: 150, cached: 75, output: 30, reasoning: 15 });
    resumed.transition("queued", 10);
    resumed.transition("working", 20);
    resumed.transition("idle", 40);
    assert.equal(resumed.view().activeMs, 20);
    assert.equal(resumed.view().waitMs, 10);
    resumed.codex("session", total(20));
    assert.equal(resumed.view().incomplete, true);
    resumed.codex("session", total(150));
    assert.equal(resumed.view().tokens?.input, 150);
    assert.equal(new TaskMeter().view().tokens, null);
  });
}
