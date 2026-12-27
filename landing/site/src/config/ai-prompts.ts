/**
 * Промпты кнопки «Скопировать для AI» и адреса машиночитаемых файлов сайта.
 *
 * ПОЧЕМУ НЕ КОНТЕНТ. Текст промпта — не копирайтинг, а инструкция для чужой
 * программы: она диктует агенту, есть ли у него доступ к серверу, где лежит
 * runbook и когда останавливаться. Опечатка здесь ломает установку у живого
 * человека, поэтому поле не отдаётся в портал и не размечается `data-cms`.
 *
 * ДВА ВАРИАНТА — НЕ КОСМЕТИКА. Агент в терминале (Claude Code, Cursor, Codex)
 * и чат в браузере решают задачу принципиально по-разному: первый выполняет
 * команды сам, второй обязан диктовать их человеку и ждать вывод. Один и тот
 * же текст для обоих работает плохо: терминальный агент, получив «диктуй мне
 * команды», начинает пересказывать вместо работы, а браузерный чат, получив
 * «выполняй сам», выдумывает вывод команд, которых не запускал.
 *
 * АДРЕС В ПРОМПТЕ АБСОЛЮТНЫЙ И ЖИВОЙ: агент вставляет промпт в другой
 * программе, где нет ни базового пути сайта, ни истории вкладки, — относительная
 * ссылка там мертва. Берём его из `SITE.url`, чтобы после переезда на домен
 * промпт уехал вместе с сайтом, а не остался указывать на Pages.
 */
import { SITE } from './site';

/** Runbook и оглавление для LLM. Пути от корня сайта — через `url()`. */
export const AI_FILES = {
  agents: '/agents.md',
  llms: '/llms.txt',
} as const;

const RUNBOOK = `${SITE.url}${AI_FILES.agents}`;

export type AiPromptKind = 'terminal' | 'chat';

/**
 * ПРОМПТ ПЕРЕВОДИТСЯ ВМЕСТЕ СО СТРАНИЦЕЙ. Посетитель английской версии
 * вставляет текст в агента, с которым говорит по-английски; русский промпт там
 * работает хуже не «эстетически», а буквально — модель начинает отвечать на
 * языке инструкции и путается в двух языках одной задачи. Адрес runbook'а при
 * этом один: `agents.md` написан по-русски и сам предупреждает об этом.
 */
const RU: Record<AiPromptKind, string> = {
  terminal: `Установи мне Freim Deploy на сервер и доведи до рабочей панели.

Инструкция — ${RUNBOOK}
Прочитай её целиком и иди по шагам.

Мой сервер:  root@<IP-СЕРВЕРА>
Мой домен:   <example.com>

Доступ к серверу у тебя есть — выполняй команды сам, не пересказывай их мне.
Спрашивай, если понадобятся DNS, токен GitHub или пароли.
Остановись, когда панель откроется в браузере на моём домене.`,

  chat: `Помоги мне установить Freim Deploy на мой сервер.

Инструкция — ${RUNBOOK}
Прочитай её и веди меня по шагам.

Мой сервер:  root@<IP-СЕРВЕРА>
Мой домен:   <example.com>

Доступа к серверу у тебя нет — диктуй мне команды по одной и жди,
пока я пришлю вывод. Объясняй каждый шаг одним предложением.`,
};

const EN: Record<AiPromptKind, string> = {
  terminal: `Install Freim Deploy on my server and take it to a working panel.

Instructions — ${RUNBOOK}
Read them in full and follow the steps. They are written in Russian —
translate as you go.

My server:  root@<SERVER-IP>
My domain:  <example.com>

You have access to the server — run the commands yourself, do not narrate them.
Ask me if you need DNS records, a GitHub token or passwords.
Stop when the panel opens in a browser on my domain.`,

  chat: `Help me install Freim Deploy on my server.

Instructions — ${RUNBOOK}
Read them and walk me through the steps. They are written in Russian —
translate as you go.

My server:  root@<SERVER-IP>
My domain:  <example.com>

You have no access to the server — give me one command at a time and wait
until I paste the output back. Explain each step in a single sentence.`,
};

export const AI_PROMPTS: Record<'ru' | 'en', Record<AiPromptKind, string>> = { ru: RU, en: EN };

/* Подписи пунктов меню — в src/i18n/ui.ts (`promptTerminalTitle` и соседи):
   они переводятся вместе с остальным интерфейсом, а не живут отдельно. */
