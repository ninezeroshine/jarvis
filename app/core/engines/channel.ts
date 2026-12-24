// Очередь сообщений сессии движка наружу, к Run: адаптер кладёт сообщения по мере событий программы, Run читает их
// итератором. Итератор кончается штатно или ошибкой — её Run показывает как падение сессии.
export class Channel<T> {
  private items: T[] = [];
  private wake: (() => void) | null = null;
  private state: "open" | "done" | Error = "open";
  push(m: T) {
    if (this.state !== "open") return;
    this.items.push(m);
    this.wake?.();
  }
  end(error?: Error) {
    if (this.state !== "open") return;
    this.state = error ?? "done";
    this.wake?.();
  }
  async *[Symbol.asyncIterator](): AsyncIterator<T> {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.state !== "open") {
        if (this.state !== "done") throw this.state;
        return;
      }
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}
