// Экран, которому нужен снимок ядра, пока его нет: заготовка на время загрузки, а не вышло — причина и «Повторить».
import type { ReactNode } from "react";
import { retrySnapshot, useStore } from "../lib/store.ts";
import { LoadError } from "./primitives.tsx";

export function SnapshotWait({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  const error = useStore((s) => s.error);
  return error ? <LoadError className={className} title={title} error={error} onRetry={retrySnapshot} /> : <>{children}</>;
}
