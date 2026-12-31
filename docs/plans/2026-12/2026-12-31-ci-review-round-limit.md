# План: ліміт раундів CI-рев'ю PR

Спека: `docs/specs/2026-12/2026-12-31-ci-review-round-limit-design.md`. Точні тексти — §3 і §4 спеки.
Виконання: inline (`superpowers:executing-plans`): тексти готові, нових рішень немає. Один PR.

## Обмеження

- Обидва тексти стоять поза маркерами `detent:run`, щоб лишитися і в `AGENTS.md`.
- Слова `bounded` у конституції немає; правил рівно вісім; наявні тести не змінюються.

## На що дивитися в рев'ю

- Текст зникає після рендеру для `AGENTS.md`: тест на `renderRunText(…, 'agents')` в обох файлах.
- Скіл не вмикається на знахідки CI: тест на опис у frontmatter.
- Стара P1 з приміткою `carried` не зупиняє: тест на умову «new or old».

## Задача 1. Правило в конституції і скілі

Файли: `constitution/constitution.md`, `skills/cross-review/SKILL.md`, `src/content.test.ts`.

- [ ] Тести в `src/content.test.ts` (§6 спеки); `npx vitest run src/content.test.ts` — нові падають.
- [ ] Речення §3 одразу після `<!-- detent:run constitution end -->`; опис і розділ §4 у скілі.
- [ ] Той самий запуск — усе проходить. Коміт.

## Задача 2. README

Файл: `README.md`, розділ «AI PR review in GitHub», після першого абзацу (§5 спеки).

- [ ] Два речення, без чисел П-1. Гейт. Коміт.
