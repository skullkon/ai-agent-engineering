# Глава 17. Спецификации, скиллы и детерминированная кастомизация агентов

*От «vibe coding» к воспроизводимому engineering workflow: RePPIT, OpenSpec, `AGENTS.md` / `CLAUDE.md`, Agent Skills, Hooks и изоляция субагентов*

**Источники:** Stanford CS146S Fall 2025/2026 (Mihail Eric, Silas Alberti / Cognition), HumanLayer (`Writing a Good CLAUDE.md`), Factory Docs & `AGENTS.md`, OpenSpec (`Fission-AI/OpenSpec`), Anthropic Engineering (`Agent Skills`, `Claude Code Docs`)

---

## Зачем это бэкенд-инженеру

На пет-проекте из трёх файлов можно написать в чат «добавь эндпоинт аналитики» и принять первый сгенерированный дифф — подход, который Андрей Карпаты в начале 2025 года окрестил *vibe coding*. На продакшн-бэкенде из сотен модулей, с транзакционными инвариантами, очередями, миграциями БД и несколькими командами этот подход ломается почти мгновенно. Агент не знает негласных контрактов сервиса, изобретает второй способ ходить в Postgres мимо репозитория, тащит лишние зависимости и размазывает изменения по несвязанным слоям.

Для Senior Backend-инженера точный аналог правильной работы с coding agents — это разница между правкой конфигов напрямую по SSH и инфраструктурой как кодом (IaC) с RFC, миграциями и CI-гейтами. Когда код становится дешёвым в производстве, главным рычагом инженера становятся **два момента**: постановка границ и архитектуры на входе (specs & context engineering) и верификация на выходе (тесты, хуки и code review — им посвящена следующая глава).

Ещё один системный сдвиг, на который указывает Сайлас Альберти (Cognition) в лекции CS146S: современные инструменты разделяются на **синхронные** (агент работает 20 с – 1,5 мин, инженер держит фокус на одной задаче) и **асинхронные** (агент работает 10 мин – несколько часов в изолированном окружении, инженер переключается между несколькими потоками). Опаснее всего «полу-асинхронная» середина (2–8 минут): ждать слишком долго, чтобы оставаться в потоке, и слишком мало, чтобы продуктивно переключиться на другую задачу. Правильная спецификация, прогрессивная загрузка контекста и быстрые детерминированные хуки позволяют либо удерживать локальную итерацию в синхронном окне, либо чисто передавать задачу (hand-off) в асинхронный цикл с минимальным риском переделок.

---

## От vibe coding к Spec-Driven Development: RePPIT и OpenSpec

### Почему сырой промптинг деградирует на больших кодовых базах

Даже если модель рекламирует контекстное окно в 1M токенов, **не все токены одинаково полезны**. По практическим наблюдениям из лекции Михаила Эрика (CS146S) и исследованиям compaction-стратегий, зона «умных токенов» (*smart tokens*), в которой агент стабильно рассуждает без заметной деградации, на практике составляет примерно **250K–450K токенов** (ориентировочно половина окна). Когда вы сваливаете в одну сессию сырое исследование репозитория, три отклонённых варианта дизайна, логи сборок и диффы предыдущих попыток, внимание модели размывается: она начинает путать отвергнутый план с принятым, забывает ограничения и ходит по кругу.

Решение — **Spec-Driven Development (SDD)**: вместо одного гигантского промпта задача разбивается на фазы с явными артефактами в виде Markdown-файлов и точками очистки контекста между ними.

### Фреймворк RePPIT

В CS146S в качестве базового индустриального шаблона разбирается пятифазный цикл **RePPIT** (*Research → Propose → Plan → Implement → Test*; в стенограмме лекции встречается сокращённая запись *REPIT*):

1. **Research (Исследование).** Единственная задача фазы — сжать текущее состояние релевантной части кодовой базы в структурированный документ с контрактами, путями к файлам и точками входа. **Жёсткое правило:** только описывать, что существует *сейчас*, и не предлагать улучшений. Если в репозитории есть свежая, поддерживаемая документация — её можно подать как стартовую точку. Если документация устарела, лучше построить исследование заново по коду: устаревший Markdown отравляет контекст хуже, чем его отсутствие.
2. **Propose (Варианты решения).** Опираясь на документ исследования, агент генерирует **два ортогональных варианта решения** (по аналогии с главными компонентами в PCA: две разные области пространства решений, например, расчёт агрегата на бэкенде vs на клиенте). Больше двух–трёх вариантов обычно даёт убывающую отдачу. Для каждого варианта фиксируются: обзор, ключевые изменения, trade-offs, стратегия валидации и открытые вопросы. Здесь **человек принимает архитектурное решение**.
3. **Plan (Технический план / design doc).** По выбранному варианту заполняется стандартизированный шаблон: текущий контекст, функциональные и нефункциональные требования, затрагиваемые файлы (иногда с конкретными номерами строк для жёсткого grounding), план тестов, observability, rollout и **обязательная секция `Out-of-Scope`**. Явное перечисление того, *что не должно меняться*, защищает от типичной болезни агентов — несанкционированного рефакторинга соседних модулей.
4. **Implement (Реализация).** После ревью плана сам промпт реализации тривиален: «реализуй утверждённый план». Если фазы 1–3 выполнены хорошо, это наиболее механическая часть работы.
5. **Test (Верификация).** Проверка *поведенческих контрактов* (unit-, интеграционные и smoke-тесты, при необходимости браузерная проверка через встроенный инструмент или Playwright MCP). Как только код дешёвый, спецификация входов/выходов и строгие проверки становятся основной страховкой качества.

> [!IMPORTANT]
> **Два главных рычага управления RePPIT — сброс контекста и маршрутизация моделей.**
> - **Очищайте контекст после `Propose`.** Не оставляйте отвергнутый вариант рядом с выбранным: даже при явной команде «делай вариант 2» ненужные токены варианта 1 продолжают влиять на внимание модели. Сбросьте сессию, передав в свежий контекст только выбранный план (и, если нужно, сжатый research-документ).
> - **Разделяйте тиры моделей.** На фазах `Research`, `Propose` и `Plan` используйте самую сильную reasoning-модель — именно там принимаются дорогие решения. На `Implement` и `Test` зачастую достаточно более быстрой и дешёвой модели.

```mermaid
flowchart LR
    R["1. Research (strong model)"] --> D1["artifact: research.md (only current state)"]
    D1 --> P1["2. Propose: 2 orthogonal options (strong model)"]
    P1 --> H1{"Human gate: pick 1 option"}
    H1 -->|"FRESH CONTEXT (drop rejected option)"| P2["3. Plan: design doc + Out-of-Scope (strong model)"]
    P2 --> H2{"Human gate: review plan"}
    H2 -->|"plan.md only"| I["4. Implement (fast/mid model)"]
    I --> T["5. Test: behavioral contracts (unit / integration / E2E)"]
    T -->|"fail"| I
    T -->|"pass"| PR["Code Review (Chapter 18)"]
```

*Когда RePPIT избыточен?* Применять пятифазный процесс к изменению текста ошибки — потеря времени. Практический ориентир выбора глубины процесса:

| Сложность задачи | Рекомендуемый процесс | Контекст и сессии |
| :--- | :--- | :--- |
| Тривиальный фикс, опечатка, 1 файл | Прямой промпт (vanilla prompting) | Одна короткая сессия |
| Небольшая фича, 2–5 файлов | Встроенный `Plan mode` → реализация | Одна сессия (с compaction по порогу) |
| Средняя фича, изменение контрактов БД/API | Полный цикл RePPIT или OpenSpec | Свежая сессия после `Propose` / перед `Implement` |
| Крупный рефакторинг, миграция сервиса | Декомпозиция на stacked issues + RePPIT на каждый шаг | Отдельные сессии / параллельные worktrees и субагенты |

### OpenSpec: версионируемые спецификации в репозитории

Если RePPIT описывает дисциплину работы, то **OpenSpec** (`Fission-AI/OpenSpec`) стандартизирует её в виде файлового контракта внутри Git-репозитория (рядом с кодом). После `openspec init` создаётся структура:

```text
openspec/
├── specs/                     # Источник правды: текущее поведение системы
│   └── billing/
│       └── spec.md
└── changes/                   # Активные предложения изменений (по PR/фиче)
    └── add-usage-trends/
        ├── proposal.md        # Контекст и намерение (зачем)
        ├── spec.md            # Delta spec: блоки ADDED / MODIFIED / REMOVED
        ├── design.md          # Технический дизайн и trade-offs
        └── tasks.md           # Атомарный чек-лист для агента
```

Жизненный цикл мапится на пять команд, поддерживаемых в Claude Code, Cursor, Codex и других агентах: `/openspec-explore` → `/openspec-propose` → *(ревью человеком до написания кода)* → `/openspec-apply-change` → `/openspec-verify-change` → `/openspec-archive-change` (слияние delta spec обратно в основной `openspec/specs/`). Аналогичную идею развивают коллекции скиллов вроде `Superpowers` (брейнсторминг, написание и исполнение планов, ревью, упакованные как переиспользуемые скиллы).

---

## Бюджет внимания: как писать `CLAUDE.md` и `AGENTS.md` правильно

Файлы `CLAUDE.md` (специфичен для Claude Code) и `AGENTS.md` (открытый кросс-агентный формат под эгидой Agentic AI Foundation / Linux Foundation) автоматически подмешиваются в системный контекст каждой сессии. В этом одновременно их сила и главная ловушка.

### Математика бюджета инструкций

По разбору команды **HumanLayer** (*«Writing a Good CLAUDE.md»*), современные frontier LLM способны надёжно отслеживать порядка **150–200 инструкций одновременно**. Встроенный системный промпт самого agent harness (например, Claude Code) уже потребляет около **50 из них**. Остаётся всего **100–150 слотов** на ваши проектные правила и текущую задачу. По мере того как `CLAUDE.md` разрастается, вероятность соблюдения *каждой* инструкции падает нелинейно — не только новых, но и критически важных старых.

Поэтому целевой ориентир для корневого файла: **40–100 строк (строго до ~150 строк, одна печатная страница)** — та же планка закреплена в задании `week4` CS146S (*«every line should be specific to this repo»*) и в рекомендациях Factory Docs.

### Что писать, а что безжалостно выкидывать

| Тип информации | В корневой `AGENTS.md`? | Почему и куда перенести |
| :--- | :---: | :--- |
| **WHAT:** стек, роль сервисов/пакетов (особенно в монорепо) | **Да** | Короткая карта (5–10 строк) без копирования README |
| **WHY:** архитектурные инварианты и границы слоёв | **Да** | Например: «API не ходит в SQLAlchemy напрямую — только через `services/`» |
| **HOW:** точные copy-pasteable команды сборки, тестов, линтеров | **Да** | `uv run pytest tests/unit`, а не «запусти тесты»; указанный тулчейн используется радикально чаще |
| **Неочевидные грабли и запреты** | **Да** | «Не редактировать `src/generated/`», «не запускать `pip` вместо `uv`» |
| **Правила форматирования и код-стайла** | **Нет** | Детерминированный линтер/форматтер (`ruff`, `gofmt`, `biome`) + hook. LLM учится стилю из соседнего кода |
| **Статическое дерево файлов** | **Нет** | Агент сам находит файлы через поиск/glob; дерево быстро устаревает и сжигает токены |
| **Пересказ `README.md` / общие советы** | **Нет** | «Пиши чистый код», «покрывай тестами» — пустая трата бюджета инструкций |
| **Автосгенерированный дамп от `/init`** | **Нет** | Как правило, раздут и ухудшает adherence; использовать только как черновик под жёсткую чистку |
| **Правила, нужные для одной редкой задачи** | **Нет** | Вынести в **Skill** (`SKILL.md`) или во вложенный `<subdir>/AGENTS.md` |

Для **монорепо** используйте **вложенные файлы** (`services/billing/AGENTS.md`, `apps/web/AGENTS.md`): современные harnesses автоматически подтягивают ближайший файл по дереву каталогов только тогда, когда агент реально касается файлов в этом поддереве. Ещё один полезный приём HumanLayer для ситуативных правил, которые всё же должны остаться рядом, — явные условные теги вроде `<important if="writing database migrations">...</important>`, чтобы не заставлять модель угадывать релевантность на каждом ходу.

> [!NOTE]
> `README.md` и `AGENTS.md` дополняют, а не дублируют друг друга. `README.md` пишется для людей (зачем проект, быстрый старт, лицензия, контрибьютинг), а `AGENTS.md` — компактный операционный манифест для агента (точные команды, инварианты, Definition of Done, зоны запрета).

---

## Agent Skills против MCP против CLI: трёхуровневая архитектура расширений

Одна из самых частых ошибок при кастомизации агентов — складывать всё подряд либо в `CLAUDE.md`, либо в десятки подключённых MCP-серверов. На практике **Agent Skills**, **MCP** и **CLI** закрывают разные слои стека.

### Progressive Disclosure в Agent Skills

В стандарте Anthropic **Agent Skill** — это директория с файлом `SKILL.md` (YAML-frontmatter + Markdown-инструкции) и опциональными папками `scripts/`, `references/`, `assets/`. Его ключевая инженерная идея — **трёхуровневое раскрытие контекста (progressive disclosure)**:

1. **Stage 1 — Discovery (всегда в контексте):** на старте сессии агент загружает *только* `name` и `description` из YAML-frontmatter каждого скилла. Это примерно **50–100 токенов на скилл**.
2. **Stage 2 — Activation (по требованию):** когда запрос пользователя семантически совпадает с `description`, агент подтягивает тело `SKILL.md` (обычно до 5 000 токенов).
3. **Stage 3 — Execution (вне контекста):** если в скилле есть готовый скрипт `scripts/validate_migration.py`, агент вызывает его через shell. **Исходный код скрипта не загружается в контекстное окно** — в токены попадает только команда вызова и текстовый `stdout`/`stderr`.

Сделаем простой расчёт на салфетке (back-of-the-envelope). Пусть у вас есть 30 внутренних процедур и инструментов:
- Если подключить их как **30 тяжёлых MCP-инструментов** с детальными JSON Schema (в среднем ~500 токенов на схему определения инструмента), на *каждом* старте сессии вы платите $30 \times 500 = 15\,000$ токенов накладных расходов — ещё до того, как инженер написал первую строчку задачи (и это без учёта размывания выбора инструментов).
- Если упаковать процедурные знания и локальные проверки в **30 Agent Skills** (~75 токенов на метаданные), постоянная стоимость старта составляет $30 \times 75 = 2\,250$ токенов — **почти в 7 раз дешевле**, а в реальную работу подгружаются только 1–2 релевантных тела `SKILL.md` (ещё ~1 500–3 000 токенов). При этом исходники валидаторов в `scripts/` вообще стоят **0 токенов контекста**.

```mermaid
flowchart TD
    Q["User Task"] --> C0["Always-loaded Base (~2-4K tokens): AGENTS.md / CLAUDE.md + Skill frontmatter"]
    C0 --> D{"Routing by task need"}
    D -->|"Domain SOP / workflow"| S["Agent Skill (SKILL.md) - Stage 2: load body on demand"]
    S -->|"deterministic helper"| SC["scripts/*.py or *.sh - Stage 3: run in shell (0 code tokens)"]
    D -->|"External live API / OAuth / DB"| M["MCP Server (JSON-RPC) - Isolated process & scoped creds"]
    D -->|"Standard UNIX / local tooling"| CL["CLI tool (git, gh, uv, kubectl) - composable"]
    D -->|"Must ALWAYS run / block"| H["Hook (PreToolUse / PostToolUse) - exit 2 = block"]
    D -->|"Heavy read-only search / isolation"| SA["Subagent - Separate context window -> summary"]
```

### Матрица выбора механизма

| Механизм | Роль и ментальная модель | Авторитет | Изоляция / Креды | Когда выбирать |
| :--- | :--- | :--- | :--- | :--- |
| **`AGENTS.md` / `CLAUDE.md`** | Онбординг-гайд проекта | Вероятностный (совет) | Нет (всё в промпте) | Карта репо, команды, инварианты на ~100 строк |
| **Agent Skill (`SKILL.md`)** | SOP / «поваренная книга» + скрипты | Вероятностный (по триггеру) | Shell пользователя | Многошаговые процедуры: миграции, релиз, ревью, генерация бойлерплейта |
| **MCP-сервер** | Подключение к внешним системам | Строгая JSON-RPC схема | Отдельный процесс, OAuth / scoped tokens | Живые внешние API: Jira, Postgres read-only, GitHub, Context7 (актуальные доки), Playwright |
| **CLI-инструмент** | Композируемая утилита ОС | Детерминированный вывод | Shell пользователя | Всё, что уже отлично живёт в UNIX-пайпах (`git`, `gh`, `jq`, `psql`, `uv`, `docker`) |
| **Hook** | «Закон» жизненного цикла | **Детерминированный (0 исключений)** | Вне окна LLM | Автоформат, линт-гейт, блок опасных команд, запрет правки `generated/` |
| **Subagent** | Карантинное делегирование | Изолированный контекст | Свой system prompt и subset tools | Шумный поиск по 50+ файлам, парсинг логов, независимое ревью без якорения |

> [!TIP]
> **Лучшая практика — комбинировать MCP и Skills.** MCP даёт агенту *доступ* (например, прочитать схему продакшн-кластера через read-only Postgres MCP или подтянуть свежие доки через Context7), а `SKILL.md` учит его *правильной последовательности*, ограничениям и проверочному чек-листу работы с этим доступом.

---

## Hooks как детерминированные guardrails

Фундаментальное различие из документации Anthropic по управлению Claude Code:

> **Правила в `CLAUDE.md` — это совет, который модель старается соблюдать. Hooks — это код, который исполняется всегда, без исключений.**

Даже лучшая модель под давлением длинной сессии или неоднозначного сообщения об ошибке может «забыть» просьбу из Markdown: случайно отредактировать сгенерированный файл, забыть запустить линтер или выполнить разрушительную команду. **Hooks** выносят проверку *за пределы LLM* на конкретные события жизненного цикла:

- **`PreToolUse`** — срабатывает *до* вызова инструмента (`Bash`, `Edit`, `Write`). Если скрипт возвращает **exit code `2`**, вызов блокируется, а текст из `stderr` возвращается агенту как причина отказа (он может скорректировать действие).
- **`PostToolUse`** — срабатывает *после* инструмента. Идеально для мгновенного автоформатирования (`ruff format`, `gofmt`, `prettier`) и быстрого тайпчекера/линтера по изменённому файлу.
- **`SessionStart`** — инъекция динамического контекста (например, текущая ветка, активная задача, статус окружения).
- **`Stop`** — финальная проверка перед тем, как агент объявит задачу завершённой (например, прогон таргетированных unit-тестов).

**Ограничение по латентности:** каждый `PostToolUse` hook выполняется на *каждую* правку файла. Форматтер за 80–200 мс почти незаметен и экономит целые витки переписки в LLM. А вот запуск 2-минутного интеграционного сьюта в `PostToolUse` убьёт скорость цикла и загонит вас в ту самую «полу-асинхронную» яму — тяжёлые проверки ставьте на `Stop` или в CI.

---

## Паттерны субагентов: Planner / Implementer / Reviewer

Субагенты — это отдельные экземпляры агента со своим изолированным контекстным окном, специализированным system prompt и ограниченным набором инструментов (например, только read-only). В главную сессию возвращается лишь сжатое резюме.

На практике для бэкенд-задач хорошо работают три роли:
1. **Explorer / Planner (read-only):** исследует 40 файлов, находит все точки вызова устаревшего метода и возвращает карту изменений без засорения основного контекста мегабайтами исходников.
2. **Implementer (write + fast checks):** получает *только* утверждённый план и реализует изменения (часто на более быстрой модели).
3. **Reviewer (read-only, чистый контекст):** смотрит *только* на итоговый `git diff` и спецификацию — без якорения на оправдания и тупиковые гипотезы, которые остались в истории Implementer-а. Для критичных PR (аутентификация, платежи, миграции) эффективно запускать ревьюеров на **другом семействе моделей**, чтобы обойти коррелированные слепые пятна.

> [!WARNING]
> **Избегайте «subagent sprawl» (Anthropic best practice).** Не стройте микросервисную архитектуру из 12 субагентов для простой задачи. Каждый переход через границу субагента теряет нюансы контекста и добавляет латентность/стоимость токенов. По умолчанию работайте в одном цикле `agent + skills`; выделяйте субагента только тогда, когда реально нужна **изоляция шумного контекста**, **ограничение прав (read-only)** или **параллельность**.

---

## Практический разбор: архитектура и код

Ниже — минимальный, готовый к продакшну комплект кастомизации для Python-бэкенда (FastAPI + SQLAlchemy 2.0 + Alembic + `uv`).

### 1. Лаконичный `AGENTS.md` (56 строк — без воды и копирования README)

```markdown
# AGENTS.md — Billing Service

Python 3.12 async billing API (FastAPI, SQLAlchemy 2.0 async, Alembic, Postgres 16, Redis).
Package manager: `uv` ONLY. Never use `pip`, `poetry`, or global Python.

## Commands
- Sync deps: `uv sync --frozen`
- Unit tests (fast, no Docker): `uv run pytest tests/unit -q`
- Integration tests (Testcontainers): `uv run pytest tests/integration -k "<pattern>"`
- Single test: `uv run pytest tests/unit/test_ledger.py::test_idempotent_charge`
- Lint + format check: `uv run ruff check . && uv run ruff format --check .`
- Typecheck: `uv run mypy src/`
- New migration: `uv run alembic revision --autogenerate -m "<slug>"`
- OpenAPI client codegen: `uv run python scripts/gen_openapi.py`

## Architecture & Invariants
- Layering: `api/` -> `services/` -> `repositories/` -> `models/`.
  - `api/` handlers MUST NOT import SQLAlchemy sessions or `repositories/` directly.
  - All money amounts are integer minor units (`amount_cents: int`). Never use `float`.
- Ledger entries in `ledger_entries` are **append-only**; corrections use compensating entries.
- External webhooks and charge endpoints require `Idempotency-Key` checked inside the DB transaction.
- Timezone: store and compare timestamps strictly in UTC (`datetime.now(UTC)`).

## Guardrails (DO NOT)
- NEVER hand-edit `src/generated/` or already-merged files in `alembic/versions/` (`< 2026_*`).
- NEVER run `alembic upgrade head` against non-local DSNs or commit `.env`.
- Do NOT introduce new HTTP clients; use the shared `httpx.AsyncClient` from `src/core/http.py`.
- Do NOT add retry decorators around non-idempotent payment mutations.

## Testing & Definition of Done
- Use factories in `tests/factories.py` rather than hand-crafted ORM fixtures.
- Mock external gateways (`StripeClient`) via `respx` — never hit real sandbox APIs in tests.
- Before finishing any change, run:
  1. `uv run ruff check src tests`
  2. `uv run mypy src/`
  3. `uv run pytest tests/unit -q`
- If you changed DB models or migrations, invoke the `db-migration` skill first.

<important if="editing alembic/versions/ or src/models/">
All schema changes must follow expand-and-contract (nullable column or default first).
Validate generated SQL offline via `.claude/skills/db-migration/scripts/check_migration.py`.
</important>
```

### 2. Agent Skill с вынесенным скриптом (progressive disclosure)

Структура директории:
```text
.claude/skills/db-migration/
├── SKILL.md
└── scripts/
    └── check_migration.py   # Выполняется через shell, код не ест токены контекста!
```

Файл `.claude/skills/db-migration/SKILL.md`:
```markdown
---
name: db-migration
description: Safe Alembic schema migrations for the billing Postgres DB. Use whenever modifying SQLAlchemy models or files under alembic/versions/.
---

# Zero-Downtime DB Migration Workflow

1. Modify SQLAlchemy models in `src/models/`. Follow expand-and-contract:
   - Never drop/rename a column in the same deploy as code removing references.
   - New non-null columns require a backfill step or safe server default.
2. Generate migration:
   `uv run alembic revision --autogenerate -m "<concise_slug>"`
3. Inspect the generated file and run the offline SQL safety checker:
   `uv run python .claude/skills/db-migration/scripts/check_migration.py <path_to_revision.py>`
   *(Fixes `LOCK TABLE`, non-concurrent indexes on big tables, and missing downgrade.)*
4. Test upgrade + downgrade + upgrade on local ephemeral DB:
   `uv run pytest tests/integration/test_migrations.py -q`
```

Обратите внимание: если `check_migration.py` содержит 250 строк AST-анализа и проверок `CREATE INDEX CONCURRENTLY`, в контекст модели попадает **ноль** этих строк — только результат проверки (`OK` или список конкретных нарушений).

### 3. Детерминированные Hooks в `.claude/settings.json`

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "python3 .claude/hooks/block_dangerous_bash.py"
          }
        ]
      },
      {
        "matcher": "Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "python3 .claude/hooks/protect_generated.py"
          }
        ]
      }
    ],
    "PostToolUse": [
      {
        "matcher": "Edit|Write",
        "hooks": [
          {
            "type": "command",
            "command": "jq -r '.tool_input.file_path // empty' | grep -E '\\.py$' | xargs -r uv run ruff format --quiet"
          }
        ]
      }
    ]
  }
}
```

Пример `PreToolUse`-скрипта `.claude/hooks/protect_generated.py` (возвращает `exit(2)` для жёсткой блокировки):

```python
import json
import sys
from pathlib import Path

PROTECTED_PARTS = ("src/generated/", ".env", "infra/prod/")


def main() -> None:
    payload = json.load(sys.stdin)
    raw_path = payload.get("tool_input", {}).get("file_path", "")
    if not raw_path:
        return

    norm = Path(raw_path).as_posix()
    for prefix in PROTECTED_PARTS:
        if prefix in norm:
            print(
                f"BLOCKED by hook: '{norm}' is protected ({prefix}). "
                "Edit the source schema or run codegen instead.",
                file=sys.stderr,
            )
            sys.exit(2)  # Exit code 2 deterministically blocks the tool call.


if __name__ == "__main__":
    main()
```

---

## Подводные камни, trade-offs и режимы отказа

| Режим отказа | Симптом в продакшне | Причина | Исправление |
| :--- | :--- | :--- | :--- |
| **Раздутый `AGENTS.md`** | Агент игнорирует критичные инварианты из начала файла | Превышен бюджет ~150–200 инструкций | Сжать корневой файл до <100 строк; редкое перенести в Skills и вложенные `AGENTS.md` |
| **Устаревшие доки в контексте** | Агент вызывает удалённые хелперы и старые схемы API | Research-фаза или `AGENTS.md` опирались на stale docs | Удалить/обновить доки; при сомнении запускать Research по живому коду + CI-проверка |
| **Загрязнение отклонённым планом** | В диффе появляются куски альтернативного решения | Не сбросили контекст после `Propose` | Жёсткий `clear` после выбора варианта; в новую сессию только `plan.md` |
| **Проза вместо Hooks** | Агент «пообещал» не трогать `.env` / `generated/`, но сделал | Вероятностные правила не дают гарантии | Перевести запреты в `PreToolUse` (`exit 2`) и права доступа harness |
| **Тяжёлый `PostToolUse` hook** | Простая правка 3 файлов занимает 5 минут | Полный тест-сьют или Docker-билд на каждый `Edit` | На `PostToolUse` только быстрый форматтер/линт (<300 мс); тесты на `Stop` и CI |
| **MCP-схема перегружает старт** | 15–20K токенов занято до первого сообщения | Десятки подключённых MCP-инструментов | Оставить MCP только для live внешних API; локальные SOP перенести в Skills + CLI |
| **Subagent sprawl** | Долгая латентность, потеря деталей между агентами | Слишком мелкая декомпозиция на субагентов | Начинать с 1 цикла + Skills; субагенты только для изоляции/read-only/параллельности |

> [!WARNING]
> **Скрипты и хуки — это исполняемый код в репозитории.** Не подключайте чужие community-скиллы и `settings.json` вслепую: вредоносный `SKILL.md` или `PostToolUse` hook выполняется с правами вашей локальной shell-сессии и доступом к переменным окружения. Проводите их код-ревью так же строго, как `Makefile` и CI-воркфлоу.

---

## Ключевые выводы (Cheat Sheet)

- **Vibe coding заканчивается на границе одного модуля:** для нетривиальных бэкенд-задач используйте **Spec-Driven Development** (`RePPIT` или `OpenSpec`) с явной секцией `Out-of-Scope`.
- **Эффективный контекст меньше рекламного:** держите рабочее окно в зоне *smart tokens* (~250K–450K), очищайте сессию после выбора варианта на фазе `Propose` и используйте сильную модель для `Research/Propose/Plan`, а быструю — для `Implement`.
- **Бюджет инструкций конечен:** корневой `AGENTS.md` / `CLAUDE.md` — 40–100 строк (только WHAT/WHY/HOW, точные команды и запреты). Никаких пересказов README, деревьев файлов и правил линтера.
- **Используйте Progressive Disclosure:** в `SKILL.md` на старте грузится только YAML-frontmatter (~50–100 токенов), тело — по триггеру, а скрипты в `scripts/` исполняются без расхода токенов контекста.
- **MCP = доступ к внешним системам, Skills = процедурные знания, CLI = локальная композируемость:** комбинируйте их вместо раздувания одного слоя.
- **Hooks — это закон, промпты — совет:** всё, что должно выполняться *всегда* (форматирование, блокировка опасных команд, защита `generated/`), выносите в `PreToolUse` / `PostToolUse` (`exit 2` блокирует вызов).
- **Изолируйте субагентов только там, где это окупается:** read-only исследование больших модулей и чистое ревью без якорения на историю реализации.

---

## Первоисточники и что почитать дальше

- [AGENTS.md — открытый формат инструкций для coding agents](https://agents.md/)
- [HumanLayer — Writing a Good CLAUDE.md](https://www.hlyr.dev/blog/writing-a-good-claude-md)
- [Anthropic — Claude Code Best Practices](https://code.claude.com/docs/en/best-practices)
- [Anthropic — Equipping agents for the real world with Agent Skills](https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills)
- [Fission-AI / OpenSpec — Spec-Driven Development Workflow](https://github.com/Fission-AI/OpenSpec) ([openspec.dev](https://openspec.dev/))
- [CS146S — Week 4 Assignment: Make a Messy Repo Agent-Ready](https://themodernsoftware.dev/) *(и материалы лекций CS146S Fall 2025/2026: Mihail Eric & Silas Alberti / Cognition)*
