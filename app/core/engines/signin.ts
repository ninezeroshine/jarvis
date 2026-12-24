// Сбой входа в подписку — отдельный вид причины (auth): «повтори позже» тут не помогает, помогает вход. Слова одни у хода,
// готовности, карточки и служебного вызова — владелец видит одну и ту же просьбу, где бы сбой ни случился.

/** subscription — подписка, как её зовёт человек: «Claude», «ChatGPT», «Gemini». */
export const signInText = (subscription: string) => `Войди в ${subscription}: Настройки → Подписки`;

/** Ошибка «программа не вошла»: kind отличает её от прочих сбоев. detail — подробность или слова самой программы. */
export class SignInError extends Error {
  readonly kind = "auth" as const;
  constructor(subscription: string, detail = "") {
    super(`${signInText(subscription)}.${detail ? ` ${detail}` : ""}`);
  }
}
