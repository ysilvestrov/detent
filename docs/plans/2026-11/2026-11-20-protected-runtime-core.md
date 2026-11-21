# Захищена копія пакета та проєктний запис Detent

> Виконання через superpowers:subagent-driven-development. Код кожного завдання пише окремий дешевший субагент, інтегратор перевіряє тести й замовляє свіже рев’ю.

**Мета.** Дати інсталятору можливість опублікувати перевірену копію пакета, записати worktree перед зміною його config і вимкнути допуск у всьому репозиторії одним записом.

**Архітектура.** Один lock серіалізує спільний реєстр пакетів, другий — усі зміни запису окремого проєкту незалежно від версії та checkout. MCP читає один атомарно замінений JSON без lock. Запис містить scope, джерело підтвердження, список checkout і залишок роботи після revoke.

**Стек.** TypeScript, Node ≥20, стандартні fs/path/crypto, Vitest. **Основа.** Merged PR #32, `df5ade2a89775a83152ab8c466251ab95905006e`, гілка `codex/install-readiness-implementation`. **Специфікація.** `docs/specs/2026-11/2026-11-09-install-readiness-design.md`, розділи про встановлений пакет, worktrees, згоду і транзакції. Попереднє виділення layout описане в `docs/plans/2026-11/2026-11-09-install-readiness-harness.md`.

## Межі та перевірки

- `dataRoot` означає абсолютний канонічний каталог Detent, наприклад `%LOCALAPPDATA%/detent`. Ядро працює з уже створеним каталогом. Підтвердження прав запису реального хоста, вибір OS location і створення цього каталогу належать інсталятору. У тестах усі записи лише в унікальні тимчасові каталоги.
- Старі `withRuntimeLock`, `verifyRuntime`, project layout і їхні тести зберігають поведінку PR #32. Новий API внутрішній для пакета. CLI/MCP tool не отримують команди запису, довільного layout, користувацьких шляхів призначення чи прапорця погодження. Додаткових runtime dependencies немає.
- До кожного запису потрібні канонічний root і повторна перевірка предків, типу, reparse/symlink та кількості hardlinks регулярних файлів, включно з lock, registry, тимчасовим файлом та призначенням безпосередньо перед rename. Використовувати native realpath як у `src/commands/mcp.ts`, включно з Windows 8.3. Для нового компонента перевіряти наявного предка. Помилки доступу й невизначений тип зупиняють операцію. Співпраця writer-процесів спирається на локальну ФС і спільний простір PID. Захист предків від сторонніх записів до реального grant має довести harness.
- Усі тести діють через зазначені API. Для міжпроцесної конкуренції дозволені лише локальні Node/Git fixture-процеси. Без real host config, провайдерів, мережі та рекурсивного видалення. Коміт кожного завдання після зеленого `npm run gate`.

## П’ять питань рев’ю

1. Чи можуть живий owner, повторно використаний PID або два одночасні recoverer допустити двох writer? Task 1 перевіряє граничний час, смерть дочірнього процесу та одночасне відновлення.
2. Чи може підмінений шлях або неповна generation потрапити у registry? Task 2 перевіряє aliases, hardlinks, перервану публікацію, repair та окрему версію.
3. Чи дозволить запис v2 підмінити host, права або reviewer під попереднім hash? Task 3 перевіряє фіксований вектор hash, сувору schema та обидва формати reader.
4. Чи повернеться старий допуск offline checkout після revoke і нового setup іншого checkout? Task 4 перевіряє cutoff, cleanup inventory та вибіркове повторне ввімкнення.
5. Чи може застарілий writer або пізнє завершення спроби активувати запис після revoke? Task 4 зіштовхує очікувану revision зі свіжим snapshot і читає admission під зайнятим lock.

### Task 1. Обмежений час очікування й володіння lock

**Створити** `src/runtime/protected-lock.ts`, `src/runtime/protected-lock.test.ts`. **Споживає** `safeComponent`, `sha256` з contract. **Надає**

```ts
type LockTarget = { kind: 'packages' } | { kind: 'project', projectId: string };
type Locked<T> = { status: 'ok', value: T } | { status: 'busy' };
interface WriterLease { assertOwned(): void }
withProtectedLock<T>(dataRoot: string, target: LockTarget,
  action: (lease: WriterLease) => T | Promise<T>): Promise<Locked<T>>
protectedPath(dataRoot: string, relativePath: string): string
```

У `protectedPath` допускати тільки побудовані ядром відносні шляхи; абсолютні шляхи, traversal, ADS та неоднозначні Windows-компоненти відхиляти до resolve. Результат лишається під канонічним dataRoot. Ключ проєкту та імена слотів не читаються з checkout.

- [ ] RED. `npm test -- src/runtime/protected-lock.test.ts`. Один owner утримує lock через await. Для того ж target другий callback не викликається, результат точно `{status:'busy'}` за deadline 5000 ms (точну межу перевірити керованим монотонним годинником). Інший проєкт і packages незалежні. Після resolve/reject збережений lease відхиляє `assertOwned()`; наступний writer заходить. Старий mtime живого owner, живий PID з чужим token та невідома відповідь перевірки PID не дають підстав для reclaim. Зміна owner bytes під callback зберігає чужий запис.
- [ ] RED. Завершити fixture-процес після сигналу «lock отримано», дочекатися його exit. Запустити двох конкурентів на цей target і через barrier перевірити, що їхні callback не перекриваються. Після першого успішного recovery змоделювати повторну видачу старого PID живому процесу: збережений abandoned веде до того самого наступного слоту. Такий самий живий PID у held лишає lock зайнятим. Перевірити порожній каталог слоту, порожній/пошкоджений owner, symlink/hardlink в owner path, чужий root alias та некоректний projectId; перші три потребують явного перевіреного repair.
- [ ] GREEN. Для packages використовувати ключ `locks/packages`, для проєкту `locks/projects/<projectId>`. Приймати projectId у формі 64 lowercase hex (обчислення в Task 3). Deadline від входу за `performance.now()`, повторювати спробу через таймер до залишку, після deadline callback не запускати. Тривалість самого callback цим строком не обмежена.
- [ ] Публікувати повністю заповнений каталог lock атомарним rename з унікального sibling-каталогу. Єдиний чинний запис у ньому — `owner.json` з точними полями `{pid,token,state}`: додатний цілий PID, випадковий UUID, початковий state `held`. Перед спробою claim перевіряти вже наявний каталог; порожня/пошкоджена структура потребує repair. Непорожній каталог живого owner захищає від одночасного rename конкурентного claim. Звільнення — перемістити власний перевірений held-каталог у власне унікальне ім’я, потім прибрати тільки власний файл і порожній каталог. Те саме для непотрібної staging-копії. Для невідповідності owner — помилка й збереження чужого стану.
- [ ] Для відновлення held потрібні точний результат `ESRCH` для local PID, повторне читання того самого held owner/token та перевірка шляхів. Тоді записати той самий PID/token зі станом `abandoned` через власний wx temp і atomic rename поверх owner.json, з повторною перевіркою перед rename. Конкуренти, які підтвердили смерть того самого owner, публікують ідентичний кінцевий стан; якщо owner змінився, перечитати в межах початкового deadline. Живий PID або невідомий результат для held лишає lock зайнятим; лише після deadline повернути busy. Пошкоджена структура/alias потребує перевіреного repair.
- [ ] Стан abandoned зберігає раніше підтверджене завершення owner. Перейти до `<початковий ключ>.after-<ownerUUID>` без нової перевірки цього PID. При кількох збоях щоразу брати початковий ключ і token поточного abandoned, не нарощувати попереднє ім’я. Покинутий слот лишається на місці; обидва recoverer змагаються за один наступний слот через rename. Звичайне звільнення дозволяє повторно зайняти поточний слот. Перевіряти ownership перед мутацією й закривати lease у finally.
- [ ] Запустити цільовий тест і gate. Коміт `feat: serialize protected writers with bounded locks`.

### Task 2. Публікація пакета у захищеному layout

**Змінити** `src/runtime/store.ts`. **Створити** `src/runtime/protected-store.test.ts`. **Споживає** Task 1, наявні `verifyRuntimeAtLayout`, `RuntimeStore.publish`, contract/registry codecs. **Надає**

```ts
withProtectedPackageLock<T>(dataRoot: string,
  action: (store: RuntimeStore) => T | Promise<T>): Promise<Locked<T>>
verifyProtectedRuntime(dataRoot: string, contract: RuntimeContract): string | null
```

- [ ] RED. `npm test -- src/runtime/protected-store.test.ts`. Порівняти повне дерево першої копії зі snapshot, точний шлях `packages/<version>/<digest>/<generation>`, повторне використання generation та окремий запис іншої версії. Зіпсувати байти першої, перевірити нову generation і наявність старої. Перервати до rename реєстру: попередній повний snapshot читається, повтор публікує чи повторно використовує лише повну копію. Перевірити заборону publish після виходу з callback.
- [ ] RED. Alias у root/registry/generation, hardlink в inventory та підміна тимчасового шляху перед rename дають помилку, сторонні байти й останній registry цілі. На Windows fixture root створювати через `realpathSync.native`; перевіряти однаковий повний шлях у writer та reader. Окремо зафіксувати відмову при передачі alias як захищеного root.
- [ ] GREEN. Винести наявне тіло publish у внутрішній store для layout з перевіркою чинності lease; project-адаптер передає чинні path-check і lifetime callback. Protected-адаптер передає `protectedPath` та lease Task 1. Один код копіювання, перевірки байтів, вибору generation й atomic registry update для обох. Protected registry — `packages/registry.json`, чинна schemaVersion 1. Пакетний lock охоплює весь registry. Перевірити наявний вміст registry під lock, виключно створити sibling temp, перед rename повторити перевірку попередніх байтів і шляхів. Помилка або orphan generation не перемикають registry; generation не видаляються.
- [ ] Запустити обидва store suites, незмінний contract suite та gate. Перевірити порожній diff чинних runtime тестів. Коміт `feat: publish verified generations outside the project`.

### Task 3. Формат проєктного запису і читання admission

**Створити** `src/runtime/project-record.ts`, `src/runtime/project-record.test.ts`. **Змінити** `readAdmission` у `src/mcp/registration.ts`. Новий модуль імпортує типи v1 і наявний `parseRegistration` з `../mcp/registration.js`, а `sha256` із contract. Codec та його exports лишаються на чинному місці. **Надає** з `src/runtime/project-record.ts`

```ts
type CodexHost = 'codex-cli' | 'codex-desktop';
type ProjectBinding = Pick<ProjectRegistration, 'mainRoot' | 'gitCommonDir' | 'gitExecutable'>;
type Scope = { hosts: CodexHost[], nodeExecutable: string };
type ConsentSource = 'interactive-user' | 'native-host-approval';
type ScopeRecord = RuntimeIdentity & Scope & { scopeHash: string, source: ConsentSource };
type ProtectedRecord = Omit<ProjectRegistration, 'schemaVersion'> & {
  schemaVersion: 2, scopes: ScopeRecord[], cleanupPending: string[], revokedAt: number | null
};
projectIdFor(binding: ProjectBinding): string
scopeHashFor(binding: ProjectBinding, capability: Capability, scope: Scope): string
parseProtectedRecord(value: unknown): ProtectedRecord
parseProtectedAdmission(value: unknown): ProjectRegistration
```

- [ ] RED. `npm test -- src/runtime/project-record.test.ts src/mcp/registration.test.ts`. Зафіксувати literal hash із незалежно заданого канонічного JSON fixture. Зміна host, Node, Git, repo, моделі, reviewer path чи version/digest змінює hash. Дублікати, зайві поля, невідомий host/source, hash mismatch, відсутній scope активного checkout, некоректний cutoff або cleanup root відхиляються. Реальна тимчасова Git fixture проходить через `readAdmission` із v2 та точним pin. V1 читається як раніше.
- [ ] GREEN. `projectIdFor`, `scopeHashFor` і `parseProtectedRecord` — чисті функції. Вони перевіряють абсолютний шлях і його нормалізоване написання та кодують регістр за платформою; жодних filesystem lookup, realpath або Git-процесів. Канонічне написання на вході є обов’язком викликача: інсталятор встановлює його через native realpath до початкового grant, а admission окремо перевіряє Git identity для поточного запиту. Збережений offline шлях проходить ту саму перевірку написання. ProjectId — sha256 UTF-8 JSON-масиву `[mainRoot,gitCommonDir]`, lower-case на win32; executable виключено з ключа lock. Hash scope — sha256 JSON-масиву `["detent-cross-review-scope-v1",projectId,gitExecutable,nodeExecutable,version,digest,hosts,reviewers]`. Paths кодувати тим самим правилом platform case, hosts сортувати, reviewer кодувати як відсортовані за id трійки `[id,executable,model ?? null]`. Визначення scope v1 фіксує один tool cross_review/approve, eligibility main+перевірені worktrees, committed spec/code й авторизовану reviewer CLI. Зміна прав потребує нової версії цього визначення. SHA описує scope; hash конкретного proposal з file diff належить harness.
- [ ] Повторно використати точну v1-перевірку admission-полів через явну проєкцію, перевіривши точні верхні ключі v2 до проєкції. Для v2 projectId відповідає binding, scope унікальний за version/digest, посилається на capability, hash збігається з перерахованим. Дозволено відсутній scope лише для capability без active checkout. Offline inventory проходить структурну перевірку без доступу до відсутніх каталогів. Cleanup roots унікальні й належать inventory, `revokedAt` — null або ціла revision у [1, revision]. Disabled v2 має тільки pending checkout й порожні scopes. Джерело фіксує подію уже перевіреного зовнішнього каналу.
- [ ] У `readAdmission` прочитати один JSON snapshot. Лише для schema 2 виконати `await import('../runtime/project-record.js')` із цим фіксованим літералом відносно встановленого модуля. Модуль reader уже ініціалізований на момент виклику, тому його codec доступний новому модулю без циклу статичної ініціалізації. Після await перевірити `remaining(options)`; помилка імпорту, deadline або невалідна schema припиняють admission. `parseProtectedRecord` і `parseProtectedAdmission` використовують одну повну перевірку v2; перший повертає весь запис для writer, другий повертає лише вже перевірену явну v1-проєкцію для чинних Git-перевірок. Для v1 використовувати наявний `parseRegistration` без завантаження нового модуля. Старі pinned MCP, що розуміють лише v1, відхилять v2. Product setup допускає до спільного v2 запису тільки сумісні runtime; старі ручні v1 bindings не перезаписувати і не імпортувати як згоду. Оновлення такого setup потребує явного нового погодження в harness.
- [ ] Запустити обидві suites та gate. Коміт `feat: validate protected project scope and admission records`.

### Task 4. Атомарний writer, відкликання та незавершені зміни

На вході у callback під project lock writer фіксує сирі байти й валідований snapshot транзакції. `read()` повертає захисну копію цього стану. До кожного переходу, зокрема ідемпотентного, та перед rename повторно звіряються поточні байти з цим snapshot; зовнішня правка з тією самою revision означає conflict, а не прийняття нової бази. Після власного commit база транзакції оновлюється.

- [ ] RED. Змінити валідний JSON на диску без збільшення revision після `read()` і перед мутацією або ідемпотентним повтором. Очікувати conflict, зберегти точні сторонні байти й попередній snapshot; зміна поверненого `read()` об'єкта не змінює базу writer.

**Створити** `src/runtime/project-writer.ts`, `src/runtime/project-writer.test.ts`. **Споживає** lock та перевірку шляхів Task 1, `projectIdFor`, `scopeHashFor`, `parseProtectedRecord` і типи захищеного запису з `./project-record.js` Task 3. Тип `Capability` імпортувати з `../mcp/registration.js`. В інтеграційному тесті можна отримати pinned package через Task 2. **Надає**

```ts
projectRegistrationPath(dataRoot: string, binding: ProjectBinding): string
withProjectWriter<T>(dataRoot: string, binding: ProjectBinding,
  action: (writer: ProjectWriter) => T | Promise<T>): Promise<Locked<T>>
interface ProjectWriter {
  read(): ProtectedRecord | null;
  prepare(expected: number | null, root: string, capability: Capability,
    scope: Scope, freshConsent?: ConsentSource): ProtectedRecord;
  activate(expected: number, root: string): ProtectedRecord;
  revoke(expected: number): ProtectedRecord;
  cleaned(expected: number, root: string): ProtectedRecord;
}
```

- [ ] RED. `npm test -- src/runtime/project-writer.test.ts`. Перевірити послідовність absent → pending → active, зокрема перший setup з linked checkout. Переривання між prepare, fixture config write й activate зберігає pending; справжній reader відхиляє цей checkout. Перевірити дві версії, повтор того самого prepare та collision одного version/digest зі зміненим scope. Застаріла expected revision, v1/зіпсований файл або підміна шляху припиняють операцію без перезапису.
- [ ] RED. Під утримуваним writer lock прочитати старий active admission. Перед revoke зробити зареєстрований linked checkout недоступним, перемістивши його fixture-каталог під інше ім’я. Revoke публікує disabled snapshot попри відсутність початкового шляху; наступне читання admission для доступного checkout відхилене. Після crash до будь-якої cleanup перевірити точні enabled=false, cutoff та всі pending/active roots у cleanup. Після cleanup доступного worktree початковий шлях недоступного лишається в inventory і cleanupPending. Після нового погодження й активації лише одного checkout інший лишається pending. Спроба активувати стару revision та повторно використати відкликаний scope заборонені.
- [ ] RED. Підготувати active main і linked з різними pins. Перемістити fixture Git executable. Для binding з новим Git шлях реєстрації та project lock ті самі (конкурентний writer отримує busy); `read()` повертає старий запис. Навіть із freshConsent новий `prepare` при enabled дає conflict і зберігає байти. Через binding з новим Git відкликати старий запис за відсутнього старого executable: disabled snapshot зберігає старий шлях, обидва checkout pending, scopes порожні. Без freshConsent повторний setup відхилений. Зі свіжою згодою prepare записує новий Git і тільки новий scope; після activate main старий linked pin лишається pending у cleanupPending. Перевірити незмінну revision для повторів prepare на ідентичному pending, activate на вже active та revoke на вже disabled; кожен такий повтор із застарілою expected revision дає conflict.
- [ ] GREEN. Під project lock читати `projects/<projectId>/registration.json`; null лише при ENOENT, `expected:null` означає «відсутній». Незмінна проєктна identity — пара mainRoot/gitCommonDir із правилами path comparison Task 3. Для кожної мутації звірити поточну revision, у тому числі перед поверненням ідемпотентного результату, і попередній sha256 точних байтів. Кожен перехід будує й повністю валідує наступний snapshot, перевіряє lease, записує `registration.<uuid>.tmp` через wx у тому самому каталозі, повторно перевіряє попередній hash/шляхи/lease і виконує rename. Ревізії починаються з 1, монотонно зростають лише при зміні, переповнення відхиляти. Повернуті об’єкти не дають змоги змінити запис без writer. Conflict (revision/hash/binding/scope), unsupported schema та unsafe path розрізняти в повідомленнях; busy має тип Task 1.
- [ ] Шлях Git входить у scopeHash. `read`, `revoke` та облік cleanup використовують дані збереженого запису: для тієї самої проєктної identity ці операції можливі зі зміненим шляхом Git у caller binding і не відкривають старий executable. Увімкнений запис з іншою Git path дає conflict для prepare/activate. Єдиний перехід між двома шляхами Git в уже наявному записі — prepare з freshConsent після явного revoke (disabled, revokedAt встановлено, scopes порожні та всі checkout pending). У цьому prepare обчислити scopeHash за новим binding та записати новий Git і новий scope разом. Залишити попередній cutoff, інші pins і cleanup inventory; відновлення окремого checkout підпорядковане звичайним перевіркам.
- [ ] `prepare` обчислює configPath як `<root>/.codex/config.toml`. Для нової реєстрації або зміненого scope потрібен freshConsent з боку авторизованого виклику; повторний той самий scope потребує збереженого точного hash у enabled записі. Перший setup створює main pending і, коли root інший, linked pending. До кожного майбутнього запису config його checkout має бути pending; для незміненого вже pending стану повтор ідемпотентний. Заміна capability/scope під таким самим version/digest переводить усі checkout з цим pin у pending. Інші pins зберігаються. `activate` переводить поточний pending у active лише з валідним scope в enabled record; для вже active з тими самими передумовами повертає поточний snapshot. Harness викликає її під тим самим lock після перевірки конкретного записаного config, Git membership і відповідності effective native config. При повторному setup цього root успішна activation також закриває його попереднє cleanup.
- [ ] `revoke` в одній заміні переводить усі checkout у pending, скидає scopes, вимикає record, зберігає capabilities та весь inventory, ставить `revokedAt` рівним новій revision, усі roots у cleanupPending. Повтор revoke уже вимкненого record повертає той самий cutoff та залишок cleanup. `cleaned` знімає один root лише після перевіреного прибирання власного grant зовнішнім викликачем, inventory лишається. Новий prepare з явною згодою може ввімкнути запис і додати рівно свій scope; решта checkout залишаються pending. Усі записи перевіряють expected revision, включно з повторними.
- [ ] Запустити цільову suite, усі runtime/MCP тести, `npm run gate` і `npm run smoke`. Коміт `feat: publish worktree state and revoke project admission atomically`.

## Передача до плану інсталятора

Після Task 4 інтегратор проводить наскрізне рев’ю всієї гілки та фіксує результати. Наступний план пишеться за фактичними API й висновками рев’ю. Core та подальший harness утворюють один поведінковий PR; гілка лишається відкритою до завершення обох планів.

Harness має вивести binding та scope з перевірених Git/пакета/хоста, довести захист фактичних executable, registration, config та їхніх предків, одержати згоду через інтерактивного користувача або вузько погоджену native операцію, перевірити proposal і свіжий effective config. Ці перевірки передують наданню прав; записи writer, hash та рядок джерела самі по собі не доводять погодження. Пакет перевіряється до проєктної транзакції. Під project lock інсталятор звіряє передумови, публікує pending, змінює config, перевіряє ефективний стан і активує checkout. Busy залишає grant без змін.

Для відновлення проєктного запису достатньо pending/cleanupPending і cutoff; reader бачить цілий старий або новий snapshot. Окремий журнал зміни файлів checkout (скілів, керованих блоків, ignore і TOML), повторна перевірка старого/нового вмісту та безпечне продовження після збою входять у наступний план разом із renderer, install/permissions/doctor, native proof і live acceptance. Recovery не видає нової згоди автоматично.

## Уточнення після наскрізного рев’ю 2026-11-21

Path-based identity і v1 projection не доводять physical metadata та Node поточного процесу. Одна fix wave доповнює schema v2 обов’язковим gitCommonIdentity {dev,ino} (десяткові bigint strings), scope preimage detent-cross-review-scope-v2 з exact canonical paths, фізичною per-call перевіркою metadata й фактичного Node. ProjectId лишається path-based lock key; не є доказом reuse. Pure codecs і read/revoke offline лишаються без stat. Не встановлені продуктом development v2 без identity відхиляються без автоматичної міграції, manual v1 незмінний. Детальні API/приймання зафіксовані в whole-core-fix-brief.md цієї робочої області.

Наступний harness не може виводити host identity з clientInfo чи environment. Перед grant доводиться native enforcement обраного набору consumers спільного TOML. Первинна Desktop activation потребує незалежного effective proof; pending review не запускається для отримання власного дозволу. За відсутності доказу needs-action/6. Completed call після безпечної activation встановлює in-session статус. Це уточнення зберігає owner section і заборону недоведеного ready.
