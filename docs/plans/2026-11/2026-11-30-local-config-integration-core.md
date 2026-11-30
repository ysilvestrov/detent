# Продуктова локальна політика Codex: план core

> **Для агентів:** виконувати через `superpowers:subagent-driven-development`, по одному завданню. Автор коду — недорогий субагент; координатор перевіряє результат. Кроки нижче відмічаються після фактичного виконання.

**Мета:** підготувати чинний protected core до `local-config-v1`, не видаючи локальне планування за native-доказ і не переносячи стару згоду мовчки.

**Архітектура:** повторно використати scope-v3, protected writer, archive/restoration і checkout journal на d81aa15. Три завдання додають policy boundary, локальні planner-входи й явно локальну provenance journal verification/receipt. CLI install/doctor/revoke й доставку скілів інтегрувати окремим harness-планом після наскрізного рев’ю цього етапу.

**Технології:** TypeScript, Node >=20, Vitest; без нових runtime-залежностей.

**Специфікація:** [базовий дизайн](../../specs/2026-11/2026-11-09-install-readiness-design.md), [поправка local-config](../../specs/2026-11/2026-11-30-local-config-setup-amendment.md), [проба](../../probes/2026-11/2026-11-30-local-config-mcp-repeat.md).

## Загальні обмеження

- Робоча гілка вже ізольована: codex/install-readiness-implementation. Не створювати PR до завершення всіх етапів.
- Зберегти scope domain `detent-cross-review-scope-v3` та порядок preimage; нова policy змінює hash без зміни інших прав.
- Нова згода має `setupPolicy=local-config-v1`, consumerScope=codex-local-project; старі standard-contract/prototype/probe записи її не авторизують.
- Schema1 manual registration зберігає чинну read-only сумісність. Known retired schema2 читається лише настільки, наскільки потрібно для точного cleanup/нової явної згоди; невідомі policy не вгадувати.
- Локальна конфігурація не є effective/native proof. Strong readiness не підвищувати через planner чи scope; припущення профілю — умова згоди, не attestation.
- Зберегти committed-only/family/no-tools/provider/model/path/Git identity guards, fresh consent після revoke, cutoff і archive ownership, межі process recovery.
- Claude/Antigravity доставка й shell-права не змінюються цим core-етапом.
- Не запускати моделі, native config reader чи live install у цьому етапі. Наявний synthetic budget вичерпаний. Всі тести — у власних fixtures; не додавати recursive cleanup.

## Фокус рев’ю

1. Та сама binding/capability з legacy policy не дає допуску за новою policy — тести завдання1.
2. Локальний namespace не називається native proof; застарілий/чужий fragment не отримує own ownership — тести завдання2.
3. Retired scope можна відкликати без перетворення його receipts на свіжу згоду — тести завдання1.
4. Canceled archive з node/pin іншої generation не підміняється ширшим об’єктом paths — тести завдання2.
5. Root-specific revoke/cutoff і manual-schema1 admission лишаються чинними після додавання нової policy — тести завдання1 та наявний gate.

## Завдання 1: policy, збереження старих доказів і допуск

**Файли:** src/runtime/project-record.ts, src/runtime/project-writer.ts, src/mcp/registration.ts, src/install/checkout-journal.ts та відповідні тести; fixture helpers у наявних core tests лише там, де вони створюють поточну, а не навмисно legacy-політику.

**Входи:** Scope, scopeHashFor(binding,capability,scope), parseProtectedRecord, ProjectWriter.prepare/revoke/cleaned, readAdmission.

**Виходи:** `CURRENT_SETUP_POLICY = 'local-config-v1'`; підтримані збережені policy `local-config-v1 | standard-contract-v2`. ScopeHashFor лишається чистою функцією для перевірки обох відомих історій. Новий writer prepare/активація й schema2 admission підтримують лише поточну policy. Journal допускає current intent policy до **першого** edit, включно з mkdir/temp/rename; scope визначається exact pin/hash чинного intent. Відмова лише на checkpoint після запису запізніла. Legacy policy допускається до parse/точного revoke/cleanup, але не авторизує новий runtime. Незнайомі policy відхиляються. Нова згода замінює відповідний scope через штатний prepare, без автоматичної міграції. Завдання3 додасть receipt provenance до цих переходів; до завершення всього етапу CLI не вмикається.

- [x] Написати red-тести точних scope-векторів. Для наявного POSIX fixture local-config-v1 очікує `50d70c64fdb03d681bba19a3a7d17d27c5ef2faef58c809e4feac14805647a47`, Windows fixture — `dcaca23af7de8e0e900805aea53d5c6a3aec8b3d58cd29bb945c3d5b6c7c37d1`. Старі v2 вектори залишити як окремі історичні значення. Зміна readiness targets не змінює hash.
- [x] Написати тести: current local record parse roundtrip; той самий version/digest/binding зі старою v2 scope відхиляється readAdmission; writer.prepare зі старою policy не публікує нову згоду навіть зі свіжим receipt; завершений legacy pending intent не активується обхідним прямим writer.activate; невідома local-config-probe-v1 відхиляється.
- [x] Написати red-тест прямого applyCheckoutJournal зі збереженим legacy pending intent: перед конфігурацією є delivery edit, обидва файли та revision мають лишитися точними попередніми значеннями, callback і filesystem publication не викликаються. Policy gate працює до будь-якого edit, не тільки перед approve.
- [x] Написати lifecycle-тест: retired v2 record → revoke/cleaned → fresh current receipt і intent → local activation/admission. Без fresh receipt відновлення відхилене; cutoff/старі ownership bytes збережені. Manual schema1 admission regression не змінювати.
- [x] Запустити targeted Vitest для project-record/project-writer/registration/checkout-journal, переконатися у red нових сценаріїв.
- [x] Реалізувати описаний policy boundary. Не додавати позитивного native verifier, нових прав або migration flag. Оновлювати лише fixtures поточної policy; навмисні legacy fixtures не перетворювати на current.
- [x] Запустити targeted tests, тоді `npm run gate`. При успіху — окремий commit `feat: bind local Codex setup to explicit project consent`.
- [x] Незалежне spec/quality рев’ю діапазону завдання; виправляти лише підтверджені зауваження з bounded fix loop за чинною процедурою.

## Завдання 2: явно локальні planner-входи й archive pin

**Файли:** src/install/codex-config.ts, src/install/codex-config.test.ts. Немає доставки файлів чи змін CLI.

**Входи:** чинний парсер/inspectConfig, planCodexConfig, planCodexConfigRestoration, planCodexConfigFromArchive та protected ownership/history.

**Виходи:** експортовані локальні planner-входи з явним `source: 'local-file'` у результаті:

- `planLocalCodexConfig(input: Omit<Input,'namespace'>): LocalConfigPlan`;
- `planLocalCodexConfigRestoration(input: Omit<RestorationInput,'namespace'>): LocalConfigPlan`;
- `planLocalCodexConfigFromArchive(input: { current: Buffer|null; tracked:boolean; archive:CheckoutCleanup; paths:Pick<ServerPin,'entrypoint'|'registration'> }): LocalConfigPlan`.

Для нових функцій експортувати придатні для caller named input aliases. `LocalConfigPlan = ConfigPlan & { source:'local-file' }`: source описує джерело планування, не факт післязаписної перевірки. Namespace визначає сам парсер тих самих current bytes: block absent → absent, відокремлений managed block → detent, неоднозначність/foreign detent namespace → чинний conflict. Старі функції й їхній native-observation контракт лишаються для існуючих callers; спільний parser не дублюється. Нові callers не передають `namespace='detent'` як вигаданий native-доказ.

- [x] Red-тести нового local setup з порожнім current та зі сторонніми ключами/коментарями: source точно local-file, збереження foreign bytes, unchanged після повторного планування з exact owned hash.
- [x] Red-тести tracked config, foreign detent namespace, неоднозначні markers, modified own fragment і missing/невірний receipt: відмова зі збереженням current; source не перетворює відмову на право запису.
- [x] Red-тест local mode=revoke: прибирає тільки власний approve, зберігає server/foreign bytes/comments; повторний revoke повертає unchanged із точними байтами.
- [x] Red-тест explicit restoration після revoke: звичайний local setup не повертає approve, named restoration повертає лише точний попередній fragment; попередній native proof не вигадується.
- [x] Виправити перенесений Minor: planCodexConfigFromArchive копіює лише named entrypoint/registration із paths; надлишковий runtime object ServerPin не може підмінити node з archive. Тест передає ширший paths із іншим node й перевіряє використання archive node та точний захищений block hash.
- [x] Red-тести local archive restoration: скасований fragment не видається за verified receipt; інший node/owned hash або entrypoint, виведений з іншої generation, лишає conflict/needs-action. Сам planner не отримує generation окремо; повний generation/pin guard лишається writer-інваріантом. Cutoff/history не послаблюються.
- [x] Запустити `npx vitest run src/install/codex-config.test.ts`, підтвердити red нових API, реалізувати wrappers на чинному parser, далі targeted green і `npm run gate`.
- [x] Окремий commit `feat: distinguish local Codex configuration planning`; незалежне task review з включеним перенесеним Minor.

## Завдання 3: локальні journal verification та receipt provenance

**Файли:** src/install/checkout-journal.ts, src/runtime/project-record.ts, src/runtime/project-writer.ts та відповідні тести/fixture-child. Журнал і guards не переписувати, змінюється контракт його обов’язкових callbacks та виду післязаписної перевірки.

**Входи:** current scope із завдання1, local planner із завдання2, exact journal image/transactionId/root/config hashes, чинні receipt/hash/archive codecs.

**Виходи:** `LocalCheckoutTarget = { phase:'before-config'|'after-config'; root:string; transactionId:string; configHash:string|null }`, `LocalCheckoutVerification = { kind:'local-file'; root:string; transactionId:string; configHash:string|null }`. Обов’язкові before/after callbacks отримують target і повертають LocalCheckoutVerification (sync/async для apply, async для verifyAndActivate). Повернення Boolean або native-origin discriminant відхиляється. Kind/root/id/hash результату звіряються з тим самим captured journal image; target не дає callback права змінити план. Фактичний caller зобов’язаний перевірити local ownership/config, Git index/ignore/binding, generation і static paths; harness реалізує ці реальні I/O-перевірки, а не повертає true.

Before-config target.configHash береться з фактично захопленого поточного config image (`file?.hash ?? null`), а не завжди з original beforeHash. Після publication без checkpoint і при completed recovery це вже afterHash. After-config перевіряє захоплений завершений image з afterHash. Callback не може перезаписати captured target чи змінити очікуваний стан.

`ProjectWriter.activate` отримує `kind:'local-file'` разом із transactionId/assertCheckoutCurrent і переносить підтверджений вид у нову receipt як `verificationKind:'local-file'`. Поле receipt необов’язкове лише для читання історії: його відсутність не доповнюється null/undefined/default і не називається native proof. Active receipt для local-config-v1 scope має обов’язково містити цей kind. Intent уже прив’язаний до scopeHash; planned intent не одержує поля, яке удавало б завершену перевірку.

Ця вимога стосується нового pending→active publication. Чинний read-only `activate(expected, root)` для вже active current checkout із валідною local receipt лишається ідемпотентним за тією самою revision: новий proof чи receipt не публікується.

- [ ] Red-тести typed before/after callbacks: exact local kind/root/transactionId/configHash приймаються; Boolean, native kind, інший root/id/hash — відмова. До config publication лишаються точні before bytes; після невдалої postwrite перевірки intent лишається pending, активна receipt не публікується.
- [ ] Точні recovery fixtures: resumed-before зі старим config, already-written-uncheckpointed із after bytes і completed intent. У кожному target.configHash відповідає captured current image; callback зі stale original beforeHash після вже виконаного publication відхиляється, без нового перезапису.
- [ ] Red-тест нового current pending→active publication без kind або з невідомим kind відхиляється. Нова local receipt має verificationKind local-file. parseProtectedRecord відхиляє active local scope/receipt без цього виду; native/strong readiness при цьому не заявляється. Окремий existing-active тест підтверджує read-only activate без нового proof/revision.
- [ ] Red-тест legacy receipt без поля: parse зберігає канонічний object shape і попередній checkoutReceiptHash; legacy intent.previousReceiptHash та archive links лишаються валідними. Наявний невідомий kind відхиляється. Orphan/retired receipt без kind придатна лише для ownership/cleanup за попередніми guards.
- [ ] Зберегти тести captured whole-plan image, race/ancestor identity, process-stop/reopen, cutoff/другого cancellation та old-node/archive pin. Оновлювати callback fixtures на явний local результат тільки для current policy; legacy negative tests зберегти.
- [ ] Запустити targeted project-record/project-writer/checkout-journal tests, підтвердити red; реалізувати мінімальну зміну типів/codec/guard, потім green та `npm run gate`.
- [ ] Окремий commit `feat: retain local verification provenance through checkout activation`; незалежне spec/quality review.

## Завершення етапу й наступний harness

- [ ] Наскрізне рев’ю трьох завдань як одного механізму, без повторного рев’ю незмінених foundation етапів. Перевірити, що нова policy не відкриває grant сама по собі, жоден local source не підвищує native statuses, legacy cleanup можливий без legacy authorization, а legacy journal не пише до відмови.
- [ ] Зафіксувати відхилення/рішення й виконати потрібні fix checks. Після green рев’ю написати harness-план на фактичних API.
- [ ] Harness охопить installer proposal/один terminal consent/публікацію й journal delivery, fresh local postwrite proof, doctor/versioned JSON, scoped revoke, доставку чотирьох skills і packed acceptance з регресіями Claude/Antigravity. Конкретні interfaces до завершення цього core не вигадувати.
- [ ] Частковий PR не відкривати. Після всього harness: rebase origin/main, повний gate+smoke, фінальне cross-family PR review через погоджену встановлену Claude CLI/Anthropic без стороннього fallback; PR відкривається, merge виконує власник.

## Самоперевірка плану

Це лише core-продовження, а не твердження про готовий installer. Всі п’ять review-focus ризиків мають тестове завдання. Policy/hash/legacy admission та journal pre-edit gate належать завданню1, local namespace/ownership/archive projection — завданню2, типізована післязаписна перевірка й receipt provenance — завданню3. Доставка/JSON/живі клієнти не видаються за реалізовані. Оцінка L та погоджені межі не змінені. Перед dispatch звірити остаточну approved поправку й builder verdict; якщо вони змінюють ці межі, оновити план до коду.
