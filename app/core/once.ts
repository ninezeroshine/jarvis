// Сообщение, отправленное дважды, выполняется один раз: ответ мог не дойти до телефона (замок, обрыв связи), и панель шлёт
// его снова с тем же номером. Номер даёт поле ввода (sentKeep в web/src/lib/draft.ts).

const KEEP = 200;

// ponytail: помнит только эта жизнь ядра. Перезапуск ровно между отправкой и её повтором сообщение удвоит; понадобится —
// номер лечь может рядом с репликой в журнал запуска.
export class Once<T> {
  private readonly done = new Map<string, Promise<T>>();

  /** Повтор получает ответ первого раза, в том числе ещё идущего. Отказ не запоминается: сообщение не принято, и повтор — новая попытка. */
  run(id: unknown, act: () => Promise<T>): Promise<T> {
    if (typeof id !== "string" || !/^[\w-]{8,60}$/.test(id)) return act();
    const was = this.done.get(id);
    if (was) return was;
    const mine = act();
    this.done.set(id, mine);
    mine.catch(() => this.done.delete(id));
    if (this.done.size > KEEP) this.done.delete(this.done.keys().next().value!);
    return mine;
  }
}
