// Резервы (core/route.ts): меню с отметками по порядку и строка маршрута — на какой модели пойдёт ход или запуск и почему
// не на выбранной. Одни и те же во вкладке Джарвиса и помощника, в окне новой сессии и в настройках. Модели — из списка
// ядра (/api/models): новые модели других программ встают сюда сами; уровень и пригодность проверяет ядро при каждом ходе.
import { ArrowRightLeft, Hourglass, LifeBuoy, OctagonX } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { ModelOption, RouteView } from "../lib/types.ts";
import { modelBadge, shortModelLabel } from "../lib/control.ts";
import { hhmm, modelName, whenShort } from "../lib/format.ts";
import { goneOption } from "../lib/tierpick.ts";
import { SelectMenu, type MenuOption } from "./primitives.tsx";

/** Сколько резервов принимает ядро (FALLBACKS_MAX в core/roles.ts). */
export const FALLBACKS_MAX = 4;

/**
 * Пункты меню резервов: модели из списка ядра, кроме выбранной и «по умолчанию». forLead — резерв вкладки: годятся только
 * модели без причины недоступности ведущему (leadWhy). Отмеченные — с номером в очереди; сохранённая ссылка, которой нет
 * в списке (программу выключили), остаётся пунктом словами, чтобы её можно было снять.
 */
export function fallbackOptions(models: readonly ModelOption[], chosen: string, picked: readonly string[], forLead: boolean): MenuOption[] {
  const list = models.filter((m) => m.value !== "default" && m.value !== chosen && (!forLead || !m.leadWhy));
  const lost = picked.filter((v) => !list.some((m) => m.value === v)).map((v): ModelOption => models.find((m) => m.value === v) ?? goneOption(models, v));
  return [...list, ...lost].map((m) => {
    const at = picked.indexOf(m.value);
    return { value: m.value, label: m.label, hint: m.hint, badge: at >= 0 ? `${at + 1}-й` : m.leadWhy ? m.group : modelBadge(m) };
  });
}

/** Подпись кнопки: «Резерв: <модель>, <модель>» или «Без резерва». */
export function fallbacksLabel(models: readonly ModelOption[], picked: readonly string[]): string {
  if (!picked.length) return "Без резерва";
  // У ссылки на уровень подпись «Рабочая — сейчас Sol»: в кнопке — модель уровня сейчас, слово уровня у разных программ одинаковое
  const name = (v: string) => {
    const m = models.find((x) => x.value === v);
    return m ? (m.ref ? (m.label.split(" — сейчас ")[1] ?? shortModelLabel(m)) : m.label) : modelName(v);
  };
  return `Резерв: ${picked.map(name).join(", ")}`;
}

/**
 * Меню резервов. live — набор меняется на каждое переключение (окно новой сессии); без него набор правится черновиком и
 * сохраняется одним вызовом onSave при закрытии меню (вкладка, настройки): каждая правка профиля — строка в разговоре.
 * Пятая отметка не встаёт — подвал говорит про предел.
 */
export function FallbackMenu(p: {
  models: readonly ModelOption[];
  chosen: string;
  value: readonly string[];
  forLead: boolean;
  ariaLabel: string;
  /** false — ядро набор не приняло: меню возвращается к сохранённому, иначе кнопка обещала бы резерв, которого нет. */
  onSave: (next: string[]) => void | Promise<boolean>;
  live?: boolean;
  side?: "auto" | "up" | "down";
  align?: "left" | "right";
  className?: string;
}) {
  const key = p.value.join("\n");
  const [draft, setDraft] = useState<string[]>([...p.value]);
  useEffect(() => setDraft([...p.value]), [key]); // eslint-disable-line react-hooks/exhaustive-deps
  const cur = p.live ? [...p.value] : draft;
  const options = useMemo(() => fallbackOptions(p.models, p.chosen, cur, p.forLead), [p.models, p.chosen, cur.join("\n"), p.forLead]); // eslint-disable-line react-hooks/exhaustive-deps
  const full = cur.length >= FALLBACKS_MAX;
  const save = async () => {
    if (draft.join("\n") !== key && (await p.onSave(draft)) === false) setDraft([...p.value]);
  };
  const pick = (next: string[]) => {
    if (next.length > FALLBACKS_MAX) return;
    if (p.live) void p.onSave(next);
    else setDraft(next);
  };
  return (
    <SelectMenu
      values={cur}
      onValues={pick}
      onClose={p.live ? undefined : () => void save()}
      label={fallbacksLabel(p.models, cur)}
      icon={<LifeBuoy size={13} />}
      ariaLabel={p.ariaLabel}
      tip="Если у выбранной модели кончилась квота, ход идёт на первый подходящий резерв. Резерв уровень не повышает"
      side={p.side}
      align={p.align}
      width={320}
      className={`fb-menu ${p.className ?? ""}`}
      options={options}
      footer={
        <span className={full ? "amber" : "faint"}>
          {full ? `Не больше ${FALLBACKS_MAX} резервов: сними отметку, чтобы поставить другую.` : "Порядок отметок — порядок резервов. Модель выше уровнем, чем выбор, ядро пропустит."}
        </span>
      }
    />
  );
}

/** Срок сброса словами: «около 14:30» сегодня, «около пт 01:00» дальше. */
const resetAt = (t: number) => `около ${t - Date.now() < 18 * 3600e3 ? hhmm(t) : whenShort(t)}`;

/**
 * Строка маршрута рядом с выбранной моделью. Идёт выбор — строки нет. Резерв — «Идёт на <модель>: <почему> · выбор
 * откроется около …». Ждёт сброса — коралловая «Ждёт сброса …». Отказ — коралловая с причиной ядра. waitWords — как
 * назвать ожидание: у вкладки ход ждёт, у нового запуска старт не состоится.
 */
export function RouteLine({ route, waitWords = "Ждёт сброса", className }: { route: RouteView | null | undefined; waitWords?: string; className?: string }) {
  if (!route?.why) return null;
  const cls = `route-line ${className ?? ""}`;
  if (!route.model)
    return (
      <span className={`${cls} is-bad`} role="status">
        <OctagonX size={12} aria-hidden /> <span>Не пойдёт: {route.why}</span>
      </span>
    );
  const until = route.until ? ` · выбор откроется ${resetAt(route.until)}` : "";
  // Ожидание: модель та же, что выбор (ядро ждёт её сброса); у резерва причина — про выбор, модель — резерв
  if (route.waiting)
    return (
      <span className={`${cls} is-bad`} role="status">
        <Hourglass size={12} aria-hidden />
        <span>
          {waitWords}
          {route.until ? ` ${resetAt(route.until)}` : ""}: {route.why}
        </span>
      </span>
    );
  return (
    <span className={cls} role="status" data-tip={`Выбранная модель недоступна: ${route.why}. Ход идёт на резерв из твоего списка${until}`}>
      <ArrowRightLeft size={12} aria-hidden />
      <span>
        Идёт на {route.label ?? route.model}: {route.why}
        {until}
      </span>
    </span>
  );
}
