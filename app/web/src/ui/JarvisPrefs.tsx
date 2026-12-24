// Короткая панель настроек в шапке Джарвиса (главный экран и боковая панель): записи реестра с quick — роль самого
// Джарвиса со ссылкой на остальные роли, порог старшей модели, утренний обход — и ссылка «Все настройки».
// Остальное — на странице #/settings (views/Settings.tsx). Что попадает сюда, решает поле quick в реестре.
import { AnimatePresence, motion } from "motion/react";
import { ArrowRight } from "lucide-react";
import type { Settings } from "../lib/types.ts";
import { useModels } from "../lib/control.ts";
import { href } from "../lib/router.ts";
import { ease } from "./primitives.tsx";
import { SETTINGS, saver } from "./settings/registry.tsx";
import { SettingRow } from "./settings/SettingRow.tsx";

const QUICK = SETTINGS.filter((d) => d.quick).sort((a, b) => a.quick! - b.quick!);

export function JarvisPrefs({ open, settings: s, onSaved, compact }: { open: boolean; settings: Settings | null; onSaved?: (s: Settings) => void; compact?: boolean }) {
  const models = useModels();
  return (
    <AnimatePresence initial={false}>
      {open && s && (
        <motion.div className="jbar-extra" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }}>
          {QUICK.map((d) => (
            <SettingRow key={d.id} def={d} c={{ s, models, save: saver(onSaved), onSaved, compact }} layout="inline" />
          ))}
          <div className="jbar-sub">
            <a className="btn btn-ghost btn-sm jbar-all" href={href.settings()}>
              Все настройки <ArrowRight size={12} />
            </a>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
