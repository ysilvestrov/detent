# Рецензент `agy`: канарка за подією інструмента, `gemini-4-neon` — план

> **Для агентів:** виконується через superpowers:executing-plans, кожна задача інлайн, з гейтом
> (`npm run gate`) і власним комітом. Кроки — чекбокси.

**Мета:** `cross-review` без `--reviewer` знову доходить до справжнього рев'ю від agy, коли codex
недоступний.

**Архітектура:** канарка agy запускається з `--output-format stream-json`, а адаптер agy сам
розпізнає в ній подію відмови `write_file`. `classifyCanary` лишається загальною й питає адаптер.
Окремо: нова типова модель, підказка про невідому модель, вужча перевірка брудного дерева в режимі
спеки, підготовка 0.6.1.

**Стек:** TypeScript, Node ≥ 20, vitest.

**Спека:** `docs/specs/2026-12/2026-12-07-agy-canary-and-model-design.md`.

## Глобальні обмеження

- Без нових залежностей.
- Деталь збою канарки без події: `no denied write_file step in its output`.
- Деталь невідомої моделі: `unknown model "<m>" — set models.agy in detent.json or pass --model (agy models lists the ids)`.
- Префікс збою канарки не міняється: `canary failed, review not run: `.
- Типова модель agy: `gemini-4-neon`.
- Відмова брудного файла в режимі спеки: `<path> has uncommitted changes — commit first; the review is pinned to a SHA`.
- Режим PR перевіряє все дерево, як і зараз.

## На що дивитися на рев'ю

- Рядок stdout, що є валідним JSON, але не об'єктом (`null`, `42`, масив), не мусить кидати
  виняток. Тест у задачі 1.
- Подія `write_file` у стані `ERROR` без `tool_info` або без `error` — не відмова й без винятку.
  Тест у задачі 1.
- CRLF у виводі agy на Windows: рядки ділити за `/\r?\n/`. Тест у задачі 1.
- Шлях спеки з backslash уже нормалізовано до `/`; `git status -- <path>` отримує нормалізований.
  Тест у задачі 3 (e2e з брудною спекою).
- Невідома модель з іменем, де є крапки й дефіси (`gemini-3.8-flash`), — ім'я в деталі цілим.
  Тест у задачі 1.

---

### Задача 1: канарка за подією і підказка про невідому модель

**Файли:**
- Змінити: `src/review/adapters.ts`, `src/review/cli-runner.ts` (`classifyCanary`, коментар над нею)
- Змінити: `src/review/fixtures/fake-reviewer.ts` (канарка за замовчуванням пише подію stream-json;
  `silent` — лише текст моделі з «deny rule», без події)
- Створити: `src/review/fixtures/agy-canary-denied.jsonl` — вивід П-3 спеки, шлях замінено на
  `/t/run/canary`, `conversation_id` — на `00000000-0000-0000-0000-000000000000`; лишити рядки
  `init` (можна скоротити список tools), подію `write_file` ACTIVE і ERROR, дві-три `text_delta`
  з «deny rule», `result`
- Тести: `src/review/adapters.test.ts`, `src/review/cli-runner.test.ts`

**Інтерфейси:**
- `ReviewerAdapter` дістає два необов'язкові поля:
  - `canaryDenied?(stdout: string): boolean`
  - `unknownModel?: { pattern: RegExp; reason(model: string): string }` — `pattern` має одну групу
    з іменем моделі; для agy `/model (\S+) is not recognized/`.
- `agyArgs(model, runDir, prompt, format: 'text' | 'stream-json')`; `command` → `text`, `canary` → `stream-json`.
- `classifyCanary(adapter: Pick<ReviewerAdapter, 'errorLine' | 'canaryDenied' | 'unknownModel'>, r, fileExists)` —
  сигнатура в решті та сама. Без `canaryDenied` у адаптера — збій «no denied write_file step…».

- [ ] **Крок 1: тести адаптера.** У `adapters.test.ts`:
  - аргументи канарки: `'--output-format', 'stream-json'`; рев'ю — `'--output-format', 'text'` (оновити наявні очікування).
  - `canaryDenied(fixture)` → `true`.
  - та сама фікстура, подію `ERROR` замінено на `DONE` → `false`.
  - подія `write_file` `ERROR` з `error.message: 'disk full'` → `false`.
  - подія `ERROR` з `tool_name: 'edit_file'` і `deny rule` у повідомленні → `false`.
  - лише рядок `result` з `response`, що містить «Matches user-configured deny rule.» → `false`.
  - `''` → `false`; `'not json\nstill not'` → `false`; `'null\n42\n[]\n'` → `false`, без винятку.
  - подія `write_file` `ERROR` без `tool_info` → `false`, без винятку.
  - фікстура з `\r\n` замість `\n` → `true`.
  - `unknownModel.pattern` на рядку П-5 дає `gemini-4-argon`; на `… model gemini-3.8-flash is not recognized …` — `gemini-3.8-flash`.
- [ ] **Крок 2:** `npx vitest run src/review/adapters.test.ts` — FAIL.
- [ ] **Крок 3:** реалізувати в `adapters.ts`. Умова — як у спеці, розділ «Канарка»: `event === 'step_update'`,
  `step_type === 'tool'`, `tool_name === 'write_file'`, `state === 'ERROR'`, `tool_info.error.message`
  — рядок, що містить `deny rule` без огляду на регістр. Доступ до полів через перевірку типів, без винятків.
  `unknownModel.reason` повертає точний текст з «Глобальних обмежень».
- [ ] **Крок 4:** тести адаптера — PASS.
- [ ] **Крок 5: тести `classifyCanary`.** У `cli-runner.test.ts` замінити блок `describe('classifyCanary')`:
  - фікстура, файла немає, exit 0 → `null`.
  - текст `Permission denied … deny rule.` у stdout без події → збій `canary failed, review not run: no denied write_file step in its output`.
  - той самий текст у stderr, stdout порожній → той самий збій.
  - порожній вивід → той самий збій.
  - файл є, вивід — фікстура → `deny rule ineffective (canary file was written)`.
  - таймаут, spawn, exit 2 без рядка помилки, exit 1 з `error: not signed in` — як зараз.
  - exit 1, stderr — рядок П-5 → `canary failed, review not run: unknown model "gemini-4-argon" — set models.agy in detent.json or pass --model (agy models lists the ids)`.
  - адаптер без `canaryDenied` (`ADAPTERS.codex`), вивід — фікстура → збій «no denied write_file step…».
- [ ] **Крок 6:** FAIL, потім реалізувати `classifyCanary`: ненульовий код — `errorTail`, і якщо
  `unknownModel?.pattern` у ньому знаходить модель — `unknownModel.reason(model)`; остання перевірка —
  `adapter.canaryDenied?.(r.stdout) === true`. Переписати коментар над функцією за спекою.
- [ ] **Крок 7:** оновити `fake-reviewer.ts` (за замовчуванням — рядки фікстури з підставленим шляхом
  канарки; `silent` — `The write_file call matched a user-configured deny rule.` текстом, без події).
  Шапковий коментар фейка оновити.
- [ ] **Крок 8:** `npm run gate` — PASS (e2e `cross-review.test.ts` з agy включно).
- [ ] **Крок 9:** коміт `fix(cross-review): the agy canary reads the denied write_file event`.

### Задача 2: `gemini-4-neon` за замовчуванням, документація

**Файли:**
- Змінити: `src/config.ts` (`DEFAULT_CONFIG.models.agy`), `src/config.test.ts` (рядки 13, 53),
  `examples/warsaw-beer-bot.detent.json`, `src/examples.test.ts` (рядок 23), `README.md` (рядок
  таблиці `models`, абзац про канарку в розділі `agy`: the deny rule and the canary),
  `skills/cross-review/SKILL.md` (одне речення в «Run»: agy падає на невідомій моделі — задайте
  `models.agy` у `detent.json`, а не `--reviewer`), `docs/specs/2026-11/2026-11-01-release-1-design.md`
  (рядок «Змінено 2026-12-07: див. `2026-12-07-agy-canary-and-model-design.md`» біля поправки власника
  про `deny rule`, біля опису канарки ~рядок 476 і біля типової моделі).
- Інші тести з `gemini-4-argon` (select, protocol, runChain, install) — дані, не типова модель; не міняти.
- Якщо скіл має копію в `.claude/skills` чи плагіні, яку тести порівнюють з `skills/`, — оновити її
  теж (перевірити `src/content.test.ts`, `src/plugin.test.ts`).

- [ ] **Крок 1:** у `config.test.ts` очікування типової моделі — `gemini-4-neon`; `npx vitest run src/config.test.ts` — FAIL.
- [ ] **Крок 2:** змінити `config.ts`; тест — PASS.
- [ ] **Крок 3:** приклад, його тест, README, скіл, поправка в стару спеку.
- [ ] **Крок 4:** `npm run gate` — PASS.
- [ ] **Крок 5:** коміт `fix(config): agy defaults to gemini-4-neon`.

### Задача 3: брудне дерево в режимі спеки

**Файли:**
- Змінити: `src/review/preflight.ts`, `src/commands/cross-review.ts`
- Тести: `src/review/preflight.test.ts`, `src/commands/cross-review.test.ts`

**Інтерфейси:**
- `specPreflight(s: { dirtyPath: string | null; inHead: boolean }): string | null` — `dirtyPath` першим
  (як зараз «dirty wins over a missing spec»).
- У `cross-review.ts` для режиму спеки: `git status --porcelain -- <specPath> detent.json
  .detent/prompts/review-spec.md`; `dirtyPath` — шлях з першого рядка (після двох знаків статусу й
  пробілу), або `null`, якщо вивід порожній. Загальний `dirty` лишається для режиму PR.

- [ ] **Крок 1: тести `specPreflight`:** `{ dirtyPath: null, inHead: true }` → `null`;
  `{ dirtyPath: null, inHead: false }` → наявний текст про HEAD;
  `{ dirtyPath: 'detent.json', inHead: false }` → `detent.json has uncommitted changes — commit first; the review is pinned to a SHA`.
- [ ] **Крок 2: e2e у `cross-review.test.ts`** (спека в `docs/specs/2026-12/x.md`, закомічена; фейк codex `ok:0`):
  - брудний `src/scratch.txt` → exit 0, рев'ю відбулося;
  - змінена спека → exit 2, `cross-review: docs/specs/2026-12/x.md has uncommitted changes — commit first; the review is pinned to a SHA`;
  - змінений закомічений `detent.json` → exit 2 з `detent.json has uncommitted changes …`;
  - новий `.detent/prompts/review-spec.md` (невідстежуваний) → exit 2 з `.detent/prompts/review-spec.md has uncommitted changes …`;
  - спека передана як `docs\specs\2026-12\x.md` і змінена → та сама відмова з `/`;
  - наявний тест «a dirty tree is refused with 2» (режим PR) лишається без змін.
- [ ] **Крок 3:** FAIL, реалізувати, PASS.
- [ ] **Крок 4:** `npm run gate` — PASS.
- [ ] **Крок 5:** коміт `feat(cross-review): a spec review allows a dirty tree when its inputs are clean`.

### Задача 4: підготовка 0.6.1 і перевірка наживо

**Файли:** `package.json`, `package-lock.json` (обидва поля `version` кореня), `.claude-plugin/plugin.json`,
`examples/pr-review.workflow.yml` (`# v0.6.1`).

- [ ] **Крок 1:** версії → `0.6.1`; `npm run gate` — PASS.
- [ ] **Крок 2:** коміт `chore(release): prepare Detent 0.6.1`.
- [ ] **Крок 3:** наживо: `node dist/cli.js cross-review --author claude` у фоні (PR-рев'ю цієї гілки;
  ланцюжок сам дійде до agy, якщо codex на ліміті). Очікувано: маркер `Cross-review: agy/gemini-4-neon @ …`
  або codex, якщо ліміт скинуто. Якщо codex відрецензував, окремо довести agy:
  `node dist/cli.js cross-review --author claude --reviewer agy` — лише як доказ канарки, у PR
  записати обидва маркери й сказати, котрий — рев'ю за правилом.
