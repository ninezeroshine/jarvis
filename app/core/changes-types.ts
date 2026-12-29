// Разбор изменений исполнителя: что ядро отдаёт панели. Без импортов Node — этот же файл читает панель.

export interface HunkLine {
  op: " " | "+" | "-";
  text: string;
  /** Номер строки в прежнем виде и в том, что оставил исполнитель. */
  old?: number;
  now?: number;
  /** Номер в файле, каким он лежит на диске сейчас; null — строки там уже нет, нет поля — не сверялось. */
  at?: number | null;
  /** Последняя строка файла без перевода в конце. */
  bare?: true;
}

export interface HunkView {
  id: string;
  lines: HunkLine[];
  /** Строк, которые не показаны: фрагмент слишком длинный. */
  cut?: number;
  /** Почему этот фрагмент вернуть нельзя. */
  why?: string;
}

export type ChangeKind = "create" | "modify" | "delete" | "rename";

export interface FileChange {
  id: string;
  /** Путь от папки запуска, вне её — полный. */
  path: string;
  full: string;
  /** Прежнее имя у переименованного. */
  from?: string;
  kind: ChangeKind;
  binary?: true;
  /** Содержимое ядро не читало: ключи, данные Jarvis, ссылка или место вне папки работы. */
  hidden?: true;
  add: number;
  del: number;
  hunks: HunkView[];
  /** Почему файл нельзя вернуть целиком. */
  why?: string;
  /** Что ещё надо знать: сменились переводы строк, файл правили после исполнителя. */
  notes: string[];
  /** Шаг ленты с правкой целиком, когда здесь только её начало. */
  step?: string;
}

export interface ReturnView {
  id: string;
  at: number;
  /** Что возвращено: «core/x.ts, строки 10–14». */
  label: string;
  /** Возврат прервался: сделан наполовину (отмена вернёт сделанное) или файл с тех пор изменили. */
  ended?: "half" | "changed";
}

export interface ChangesView {
  files: FileChange[];
  returns: ReturnView[];
  /** Почему возврат сейчас закрыт целиком: исполнитель работает или папку держит другой запуск. */
  closed?: string;
  /** Чего в этом списке может не быть. */
  notes: string[];
}

/** Что изменится на диске, если вернуть. stamp уходит обратно с подтверждением: файл за это время не сменился. */
export interface ReturnPreview {
  stamp: string;
  label: string;
  /** Файл будет удалён, создан заново или переименован обратно — словами. */
  what?: string;
  hunks: HunkView[];
}
