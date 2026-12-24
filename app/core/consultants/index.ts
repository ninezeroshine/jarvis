// Реестр консультантов. Новый консультант — файл или папка здесь с реализацией контракта Consultant
// (core/consult.ts) и строка в этом списке. Инструмент Джарвиса, настройки и панель строятся по списку
// и по способностям, которые консультант объявил в контракте.
import type { Consultant } from "../consult.ts";
import { neon } from "./neon/index.ts";

export const CONSULTANTS: readonly Consultant[] = [neon()];
