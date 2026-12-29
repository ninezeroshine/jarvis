// Состояние запуска на его странице: серверы MCP и контекст.
import type { RunView } from "../lib/types.ts";
import { ctxWindowOf } from "../lib/derive.ts";
import { ago, tok } from "../lib/format.ts";
import { useStore } from "../lib/store.ts";
import { ContextField } from "./meters.tsx";
import { useNow } from "./primitives.tsx";
import { SessionTools } from "./SessionTools.tsx";

/** Серверы MCP, которые подошли запуску, но не даны: имя и причина словами ядра (pickMcp в core/mcp.ts). */
export function RefusedMcp({ mcp }: { mcp?: string[] }) {
  const refused = (mcp ?? []).flatMap((x) => {
    const m = /^(.*?) \(не дан: (.*)\)$/.exec(x);
    return m ? [{ name: m[1]!, why: m[2]! }] : [];
  });
  if (!refused.length) return null;
  // Одна причина на всех (программа не принимает MCP владельца) видна сразу, разные — подсказкой
  const [first] = refused;
  const same = refused.every((x) => x.why === first!.why);
  return (
    <span className="chip" style={{ maxWidth: "100%" }} data-tip={same ? undefined : refused.map((x) => `${x.name}: ${x.why}`).join(" · ")}>
      <span className="clip">MCP не дан: {refused.map((x) => x.name).join(", ")}{same ? ` — ${first!.why}` : ""}</span>
    </span>
  );
}

/** Карточка «Контекст»: сколько занято из окна модели, вывод и последняя активность. */
export function ContextCard({ run }: { run: RunView }) {
  const window = useStore((s) => ctxWindowOf(run, s.snap));
  const now = useNow(5000);
  return (
    <>
      <section className="card">
        <details className="session-details">
          <summary>Контекст · {tok(run.ctx)}{window ? " из " + tok(window) : ""}</summary>
          <ContextField tokens={run.ctx} window={window} />
          <dl className="mini-stats" style={{ marginTop: 18 }}>
            <div><dt>вывод</dt><dd className="num">{tok(run.output)}</dd></div>
            <div><dt>активность</dt><dd>{ago(run.updatedAt, now)}</dd></div>
          </dl>
        </details>
        <SessionTools key={run.id} run={run} />
      </section>
      <SessionTools key={run.id + "-servers"} run={run} section="servers" />
    </>
  );
}
