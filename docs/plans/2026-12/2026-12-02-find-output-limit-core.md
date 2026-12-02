# План ядра: ліміт виходу пошуку й транспорт

Спека: `docs/specs/2026-12/2026-12-02-find-output-limit-design.md`. Виконання: executing-plans, TDD.
Гейт: `npm run gate`. Периферія (`scripts/eval`, рядок `run`, README) — окремий план після рев'ю ядра.

## Задача 1. Транспорт

- Файли: `src/pr-review/transport.ts` (+ тест), `src/pr-review/openai.ts`, `src/pr-review/replay.ts`.
- `MODEL_DEADLINE_MS = 900_000`; `class DeadlineError extends Error`; `makeModelFetch(deadlineMs?): typeof fetch`; `modelFetch`.
- `callStructured`: типовий `fetchFn` — `modelFetch`; `DeadlineError` стає `NonRetryableError('<name> did not answer within 15 min')`; гілка 429/5xx її не ковтає. `fetchOnce` реплею бере `modelFetch`.
- Тести на локальному HTTP-сервері: тіло й заголовки запиту; багатобайтовий символ на межі шматків; 400 з тілом; 307 без переходу; межа до заголовків; межа під час тіла 200 і 503 — по одному запиту; обрив до заголовків — 3 запити; обрив тіла 200 — 3 у CI, 1 з `onResponse` і один запис.

## Задача 2. Причина збою

- `openai.ts`: `describeCompletion({ finishReason, usage, refusal, limit }): string`; `callStructured` повертає ще й `detail`; `find.ts` додає його до обох помилок Pass-1.
- Тести: `length`; без `usage`; `refusal`; ворожий `finish_reason`; обрізаний JSON; невідповідна схема.

## Задача 3. Ліміт і ключ

- `find.ts`: `FIND_MAX_COMPLETION_TOKENS = 32000`, перекриває `deps.maxCompletionTokens`. `config.ts`: `findMaxTokens`. `review.ts`, `replay.ts` передають ключ; змінна реплею сильніша.
- Тести: конфіг (1, 32000, 0, -1, 1.5, "8000", 2^53); тіло запиту в CI й реплеї; суддя 8000.

## Review Focus

- Відповідь 204/304 не має тіла: не падає винятком конструктора `Response`.
- Незвична схема URL: зрозуміла помилка, не зависання.
