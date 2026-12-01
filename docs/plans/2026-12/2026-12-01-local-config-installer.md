# Інтеграція локального дозволу в інсталятор Detent

**Мета.** Звичайний `detent install` доставляє скіли та підтримує точну локальну згоду Codex. `doctor` повторно звіряє локальний стан, `permissions revoke` вимикає проєктний допуск.

**Основа.** Core `5475b5c` пройшов наскрізне рев’ю. Повторно використовуємо наявні planner, protected runtime, writer і journal. TypeScript, Node >=20, Vitest. Виконання послідовними завданнями через subagent-driven development.

**Специфікація.** [Дизайн встановлення](../../specs/2026-11/2026-11-09-install-readiness-design.md) і [local-config-v1](../../specs/2026-11/2026-11-30-local-config-setup-amendment.md).

## Спільні вимоги

Один scope для локальних споживачів спільної конфігурації. Окремий список хостів задає діагностику. Поточна політика `local-config-v1`. Відомий deny має пріоритет. Статичний доказ шляхів і підтримки прив’язаний до версії. Інсталяція й діагностика не запускають рев’ю. Усі privileged входи походять із поточного локального стану та встановленого пакета. Proposal hash підтверджує збіг байтів, а пряма відповідь у терміналі підтверджує згоду. Зберігати захист від drift, права Claude/Antigravity та погоджені межі відновлення процесу.

## 1. Точна пропозиція для checkout journal

Файли `src/install/permission-proposal.ts` і `src/install/permission-proposal.test.ts`. Чиста функція `buildPermissionProposal(input: PermissionProposalInput): PermissionProposal` приймає перевірені caller `binding`, `root`, `expectedRevision: number | null` (null за відсутньої реєстрації), `capability`, `scope`, `generationPlan: ProtectedGenerationPlan`, `pin`, `ownedBlockHashes`, упорядковані `edits: readonly CheckoutEdit[]`, `observed: readonly { path: string; sha256: string | null }[]` для всіх залежних checkout файлів, включно з уже доставленими, і `options` з точними targets, hosts та superpowers. Результат містить `bytes: Buffer`, `sha256: string`, `steps: CheckoutStep[]`. Вивести descriptor з фіксованим порядком полів і ключів, schemaVersion 1, exact before/after hashes. Відсутність файла позначається null. У descriptor немає вмісту файлів і ознаки згоди. Перед записом `matchesPermissionProposal(saved: Buffer, expectedHash: string, current: PermissionProposal): boolean` звіряє digest і байти заново побудованої пропозиції. Окремого десеріалізатора довільного плану немає. Caller формує видимий diff із того самого свіжого плану, передає журналу ті самі edits і повторює повну перевірку під lock.

- [ ] Написати red-тести точного детермінованого формату і хешу (один literal fixture), відмови на стару revision/scope/runtime/байти, також для незмінюваного файла, та змінену або самостійно перехешовану пропозицію.
- [ ] Використати `parseCheckoutIntentInput`, `scopeHashFor` та `sha256`. Відхиляти дублікати й несталі шляхи через наявний контракт журналу. Scope має бути поточної політики, pin має відповідати Node зі scope. Немає I/O, згоди чи виконання proposal у цьому модулі.
- [ ] Цільові тести, gate, окремий коміт і рев’ю.

## 2. Звичайний install і одноразова згода

`src/commands/install.ts`, `src/cli.ts` і новий `src/install/local-permissions.ts` зв’язують наявний delivery plan із перевіреними Git/Node/reviewer paths, статичним support check та protected generation. Збій підтримки має exit 6 із доставленими файлами, якщо це сумісно зі станом checkout. Конфлікт плану має exit 4 до змін. Для відсутнього TTY зберігати proposal щодо **стану після доставки** та показувати точну apply-команду. Apply повторно будує proposal і відхиляє drift до запису. Повторне використання активної згоди вимагає того самого scope і свіжої локальної звірки. Нову пряму згоду отримує CLI, який показав exact diff і межі. Тести мають розрізняти відмову, EOF, no-TTY, stale proposal, restore після revoke, same-scope worktree, partial failure та recovery. Спершу pack-executable з підставним reviewer і власними fixture. Реальну комбінацію вмикати лише з підтвердженими передумовами специфікації.

Після згоди перевірити/опублікувати generation, відпустити package lock, узяти project writer lock та звірити proposal. Викликати `prepare`, `applyCheckoutJournal`, `verifyAndActivateCheckoutJournal` з реальними локальними перевірками Git index/ignore, canonical paths, receipt, runtime, binding і фактичних config bytes. Вибрати відповідний звичайний/restore/archive planner. Пізня відмова лишає pending та показує, чи config міг уже змінитися. Успішний локальний install повідомляє про необхідність нової сесії клієнта.

У відкладеній пропозиції UUID майбутньої generation є тільки підказкою для повторного планування. Після обмеженого читання пропозиції та звірки CLI-хешу прийняти лише валідний UUID і потрібні параметри вибору. Заново обчислити kind, попередню generation, pin, права, шляхи, зміни й фактичні before-хеші зі встановленого пакета та checkout. Відхилити розбіжність у повних байтах descriptor до запису. Тест має покрити першу інсталяцію зі свіжим UUID і відмову після зміни registry.

Під час власної публікації `publishPlanned` звіряє очікувану попередню generation під package lock. Під project lock звірити точну вже опубліковану generation і повторно зібрати checkout-частину пропозиції на цьому pin. Збережений kind `publish` описує погоджений перехід до публікації. Після власного успішного переходу не генерувати новий UUID і не підміняти цей kind результатом нового планування `reuse`.

Для поточного pending intent перевірити чинну згоду й точний scope та відтворити його кроки в початковому порядку. Before/after hashes беруться з чинного intent. Вміст відтворюється з встановленого пакета, підтверджених поточних байтів та локального планування і має збігтися з afterHash. Уже виконаний крок не зникає з плану через статус `unchanged`. Якщо весь план неможливо однозначно відтворити, повернути 6 зі станом pending. Перевірити відновлення після доставки та після запису TOML до checkpoint. Чинний active checkout з тим самим pin і свіжим локальним збігом не потребує нового журналу.

## 3. Doctor, revoke і приймання

`src/commands/doctor.ts`, `src/commands/permissions.ts`, router і тести. Doctor використовує ту саму свіжу локальну звірку, read-only exact generation з квитанції та версійований JSON згідно зі специфікацією. Native та live поля залежать від окремих доказів. Revoke знаходить однозначний проєкт, виконує `writer.revoke` перед cleanup, видаляє лише доведені approve і відмічає `cleaned` після звірки. Покрити offline sibling, пошкоджений config, повторне відкликання, недоступний старий reviewer і stale approval. Окремо перевірити packed CLI, чотири скіли, help/dry-run, Claude/Antigravity. Фактичне приймання у клієнті використовує свіжу погоджену пропозицію й окремі спостереження для кожного заявленого клієнта. Далі повний gate, smoke і фінальне cross-review гілки.
