# План ядра: розподіл пакета MCP-рев'ю за бюджетом, статус `diff-only`

Спека: `docs/specs/2026-12/2026-12-08-mcp-review-diff-only-design.md` (затверджено 2026-12-08).
Ядро — лише `src/mcp/input.ts` і `src/mcp/input.test.ts`. Промпт, валідатор, маркер, receipt,
текст скіла й поправка старої спеки — план обв'язки, після огляду ядра.
Виконання: inline (`superpowers:executing-plans`), кожна задача — з гейтом і окремим комітом.

## Задача 1. Перевірка blob окремо від бюджету; діф без вмісту видалень

- `tree()` читає `ls-tree -r -l -z`; `TreeEntry` отримує `size: number` (для blob).
- Нова `verifiedText(entry)`: symlink/submodule → наявна помилка; `size > VERIFY_MAX_BYTES`
  (8 МіБ) → `blob too large to verify: <path> (<n> bytes)`; читання з буфером 8 МіБ; перевірки
  NUL, UTF-8, LFS з наявними текстами помилок. Кеш за oid.
- `git diff` отримує `--irreversible-delete` і буфер 8 МіБ.
- Порядок помилок не змінюється: name-status → config → декодування діфу → перевірка blob.
- Тести: видалення 1,1 МБ дає діф із заголовком без вмісту; blob > 8 МіБ дає нову помилку.

## Задача 2. Облік обов'язкової частини і помилка з трьома складниками

- `Payload` веде список секцій `{ label, bytes, text }`; `add` більше не кидає, ліміт перевіряє
  `assertRequired(reserve)`: якщо сума + резерв > 1 МіБ —
  `review payload exceeds 1 MiB: required part is <n> bytes; largest: <a> (<n>), <b> (<n>), <c> (<n>)`.
- `manifestSection(coverage)` — одна функція для резерву й для `finish()`.
- Режим `spec`: усе обов'язкове, та сама помилка.
- Тест: великий `contextPaths` → точний рядок помилки.

## Задача 3. Кандидати, сортування, `diff-only`

- `ReviewCoverage.status` += `'diff-only'`.
- Режим `diff`: обов'язкова частина (діф, guidance, `contextPaths`, `reviewContext`), потім
  кандидати (`changed head blob`, `renamed head blob`, `deleted path`, `rename source`), сортовані
  за байтами тексту, шляхом, роллю; (шлях, oid) уже в пакеті → нуль; жадібний розподіл із
  резервом на manifest, де всі кандидати `diff-only`.
- Переписати тести, чиї очікування змінює спека: «bounds cumulative full head blobs» (тепер
  точний розклад `included`/`diff-only`), «rejects the full text patch when an attribute…» (тепер
  проходить, діф повний), «rejects empty diff and payloads over one MiB» (новий текст помилки).
- Тести: пропорції П-1 у зменшеному масштабі; детермінований `inputSha256` і порядок за шляхом;
  змінений `AGENTS.md` коштує нуль; малий видалений файл `included` один раз; binary, що став би
  `diff-only`, дає помилку binary; межа — обов'язкова частина + резерв рівно 1 МіБ.

## Задача 4. Ширший діф для `diff-only`

- Для `diff-only` з роллю `changed head blob` / `renamed head blob`, у порядку розподілу:
  `git diff -U40 --find-renames … <mergeBase> <head> -- <paths>` з буфером = залишок бюджету;
  переповнення буфера → пропуск. Секція
  `===== wider diff context (-U40, diff-only file): <path> (untrusted Git data) =====`.
- Тести: base ~1,1 МБ + мала зміна → `diff-only`, ширша секція є; ширший діф більший за
  залишок → секції немає, без помилки.

## Огляд ядра

Прочитати `input.ts` цілком проти розділу «Розподіл бюджету» спеки, записати знахідки в кінець
цього файла, далі — план обв'язки.
