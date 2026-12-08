# План обв'язки: рецензент, маркер, скіл для `diff-only`

Спека: `docs/specs/2026-12/2026-12-08-mcp-review-diff-only-design.md`. Ядро — коміт `9994721`,
огляд у кінці плану ядра. Виконання: inline (`superpowers:executing-plans`).

## Задача 1. Промпт і валідатор (`src/mcp/claude.ts`)

- Системний промпт режиму `diff`: речення про `diff-only` зі спеки.
- `validateReport`: процитований шлях будь-якого статусу; `verified` — кожен шлях `included` або
  `diff-only`, хоча б один `included`; рольові вимоги лише по `included`.
- Тести: `verified` лише з `diff-only` — відмова; `diff-only` + `included` потрібної ролі —
  проходить; `not-verified` з `diff-only` — проходить; `verified` з `missing` — відмова, як і
  було.

## Задача 2. Маркер і receipt (`src/review/protocol.ts`, `src/mcp/server.ts`)

- `successBody({ …, diffOnly? })`: `> 0` → ` (diff-only: N)` перед `fallback`.
- `server.ts` рахує `diff-only` записи coverage, передає в `successBody`, кладе `diffOnly` у
  receipt.
- Тести: `protocol` — без поля, 0 і 4; `server` — receipt і маркер з `diff-only`.

## Задача 3. Текст скіла й стара спека

- `src/install/blocks.ts`, «Codex MCP»: речення про `diff-only`; оновити тест, що пінить текст.
- `2026-11-09-install-readiness-design.md`, рядки 42, 172, 174: поправка з посиланням на спеку.
- У спеці «Реліз»: CHANGELOG у репозиторії немає, реліз — окремий коміт `chore(release)`.
