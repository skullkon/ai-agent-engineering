# Глава 17. Спецификации, скиллы и детерминированная кастомизация агентов

*От «vibe coding» к воспроизводимому engineering workflow: RePPIT, OpenSpec, `AGENTS.md` / `CLAUDE.md`, Agent Skills, Hooks и изоляция субагентов.*

**Источники:** Stanford CS146S Fall 2025/2026 (Mihail Eric, Silas Alberti / Cognition), HumanLayer (`Writing a Good CLAUDE.md`), Factory Docs & `AGENTS.md`, OpenSpec (`Fission-AI/OpenSpec`), Anthropic Engineering (`Agent Skills`, `Claude Code Docs`).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Какую проблему решает:** «vibe coding» ломается на продакшн-бэкендах, раздутый `CLAUDE.md` заставляет модель забывать важные инварианты, а десятки MCP-схем съедают бюджет токенов ещё до старта задачи.
> - **Главная идея:** код стал дешёвым — главным рычагом инженера стали **спецификация на входе** (`RePPIT` / `OpenSpec`) и **детерминированные проверки** (`Hooks`, тесты, линтеры).
> - **Что вы разберёте:** как держать `AGENTS.md` в пределах ~100 строк (и подружить его с `CLAUDE.md`), когда выбирать `Skill` vs `MCP` vs `CLI`, как выносить жёсткие запреты в `Hooks` и зачем изолировать субагентов.

---

## Где ломается vibe coding на продакшн-бэкендах

На пет-проекте из трёх файлов можно написать «добавь эндпоинт аналитики» и принять первый дифф — подход, который Андрей Карпаты в начале 2025 года назвал *vibe coding*.

На продакшн-бэкенде из сотен модулей, с транзакционными инвариантами, очередями и миграциями БД это ломается мгновенно. Агент не знает негласных контрактов сервиса, изобретает второй способ ходить в Postgres мимо репозитория и размазывает правки по несвязанным слоям.

Точный аналог зрелой работы с coding-агентами — разница между правкой конфигов по SSH и Infrastructure as Code с RFC, миграциями и CI-гейтами. Как мы видели в главе 16, инструменты делятся на **синхронные** (5–90 с) и **асинхронные** (от 10 мин), а «полу-асинхронная» середина (~3–5 мин) выбивает из потока. Спецификации, прогрессивная загрузка контекста и быстрые хуки удерживают локальные шаги быстрыми, а сложные задачи чисто передают в асинхронный цикл.

---

## Spec-Driven Development: цикл RePPIT и delta specs в OpenSpec

### Почему сырой промптинг деградирует на больших кодовых базах

Даже при рекламном окне в 1M токенов **не все токены одинаково полезны**. По наблюдениям Михаила Эрика (CS146S) и исследованиям compaction, зона «умных токенов» (*smart tokens*), где агент стабильно рассуждает, на практике составляет **~250K–450K токенов** (примерно половина окна).

Когда в одной сессии копятся сырое исследование репо, три отклонённых варианта дизайна, логи сборок и прошлые диффы, внимание модели размывается: она путает отвергнутый план с принятым и ходит по кругу.

Решение — **Spec-Driven Development (SDD)**: разбить задачу на фазы с явными Markdown-артефактами и **сбрасывать контекст** на границах этапов.

### Фреймворк RePPIT

В CS146S базовым индустриальным шаблоном служит пятифазный цикл **RePPIT** (*Research → Propose → Plan → Implement → Test*):

- **1. Research (Исследование).**
  Сжать текущее состояние нужной части кодовой базы в файл с контрактами, путями и точками входа. **Жёсткое правило:** описывать *только то, что есть сейчас*, без предложений улучшений. Устаревшую документацию лучше пересобрать по живому коду — stale Markdown отравляет контекст хуже, чем его отсутствие.
- **2. Propose (Варианты решения).**
  На основе исследования агент готовит **два принципиально разных варианта** (например, агрегация на бэкенде vs на клиенте). Больше 2–3 вариантов даёт убывающую отдачу. Для каждого фиксируются обзор, ключевые изменения, trade-offs, план валидации и открытые вопросы. **Здесь человек выбирает архитектуру.**
- **3. Plan (Технический план / design doc).**
  По выбранному варианту фиксируются контекст, требования, затрагиваемые файлы (иногда с номерами строк), план тестов, observability, rollout и **обязательная секция `Out-of-Scope`**. Явный список того, *что трогать нельзя*, останавливает несанкционированный рефакторинг соседних модулей.
- **4. Implement (Реализация).**
  Промпт тривиален: «реализуй утверждённый план». Если фазы 1–3 сделаны качественно, это самая механическая часть.
- **5. Test (Верификация).**
  Проверка *поведенческих контрактов* (unit-, интеграционные и smoke-тесты, при необходимости браузерная проверка или Playwright MCP).

> [!IMPORTANT]
> **Два главных рычага управления RePPIT:**
> - **Сбрасывайте контекст после `Propose`.** Отвергнутый вариант рядом с выбранным продолжает тянуть внимание модели. Начните свежую сессию, передав туда только выбранный план (и сжатый research).
> - **Разделяйте тиры моделей.** На `Research`, `Propose` и `Plan` ставьте самую сильную reasoning-модель — там принимаются дорогие решения. На `Implement` и `Test` обычно хватает более быстрой и дешёвой.

```mermaid
flowchart TD
    subgraph P1["Фаза 1: Проектирование (сильная reasoning-модель)"]
        R["1. Research -> research.md (только текущее состояние)"] --> PR1["2. Propose -> proposal.md (2 разных варианта)"]
        PR1 --> H1{"Человек: выбор 1 варианта"}
        H1 -->|"Чистый контекст: отбросить второй вариант"| PL["3. Plan -> design.md + spec.md + tasks.md (с Out-of-Scope)"]
        PL --> H2{"Человек: ревью плана"}
    end
    subgraph P2["Фаза 2: Исполнение (быстрая / средняя модель)"]
        I["4. Implement (по утверждённому плану)"] --> T["5. Test (unit / integration / E2E)"]
        T -->|"Fail"| I
        T -->|"Pass"| CR["Code Review (Глава 18)"]
    end
    H2 -->|"Только артефакты плана"| I
```

*Когда RePPIT избыточен?* Выбирать глубину процесса стоит по масштабу задачи:

| Сложность задачи | Рекомендуемый процесс | Контекст и сессии |
| :--- | :--- | :--- |
| Тривиальный фикс, опечатка, 1 файл | Прямой промпт (vanilla prompting) | Одна короткая сессия |
| Небольшая фича, 2–5 файлов | Встроенный `Plan mode` → реализация | Одна сессия (с compaction по порогу) |
| Средняя фича, изменение контрактов БД/API | Полный цикл RePPIT или OpenSpec | Свежая сессия после `Propose` / перед `Implement` |
| Крупный рефакторинг, миграция сервиса | Декомпозиция на stacked issues + RePPIT на каждый шаг | Отдельные сессии / параллельные worktrees и субагенты |

### OpenSpec: версионируемые спецификации в репозитории

Если RePPIT задаёт дисциплину работы, то **OpenSpec** (`Fission-AI/OpenSpec`) закрепляет её файловым контрактом прямо в Git рядом с кодом. После `openspec init` создаётся структура:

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

Так выглядит фрагмент **delta spec** (`changes/add-usage-trends/spec.md`) — вместо переписывания всей спецификации фиксируется только изменение поведения:

```markdown
## ADDED Requirements
- **Requirement:** `GET /v1/usage/trends` returns daily aggregates in UTC for the last 7–90 days.
  - **Scenario:** Request with `days=120` returns `422 Unprocessable Entity`.
## MODIFIED Requirements
- **Requirement:** Usage queries MUST filter by `tenant_id` from the auth token (was optional query param).
## REMOVED Requirements
- **Requirement:** Legacy CSV export flag `?format=csv` on `/v1/usage` is removed.
```

Жизненный цикл ложится на команды, поддерживаемые в Claude Code, Cursor, Codex и других агентах: `/openspec-explore` → `/openspec-propose` → *(ревью человеком до кода)* → `/openspec-apply-change` → `/openspec-verify-change` → `/openspec-archive-change` (слияние delta spec обратно в `openspec/specs/`).

---

## Бюджет инструкций (150–200 слотов): правила для AGENTS.md и CLAUDE.md

Файлы `CLAUDE.md` (Claude Code) и `AGENTS.md` (открытый кросс-агентный формат под эгидой Agentic AI Foundation / Linux Foundation) автоматически попадают в контекст каждой сессии. В этом одновременно их сила и главная ловушка.

### `AGENTS.md` vs `CLAUDE.md`: как не поддерживать два файла

Если в команде часть инженеров сидит в Cursor/Codex (читают `AGENTS.md`), а часть — в Claude Code (читает `CLAUDE.md`), **не дублируйте правила вручную** — они разойдутся за неделю. Выберите один источник правды (`AGENTS.md`) и выберите одну из двух стратегий:

- **Предпочтительно — импорт `@AGENTS.md`:** создайте в корне `CLAUDE.md` из одной строки `@AGENTS.md` (при необходимости добавив ниже пару Claude-специфичных заметок). Работает одинаково в Linux, macOS, Windows и Git без проблем с правами и симлинками.
- **Альтернатива — симлинк:** `ln -s AGENTS.md CLAUDE.md`. Удобно в чисто Linux/macOS командах, но на Windows без включённого Developer Mode симлинки в Git часто превращаются в текстовый файл с одной строкой `AGENTS.md`.

### Математика бюджета инструкций

По разбору команды **HumanLayer** (*«Writing a Good CLAUDE.md»*), frontier LLM надёжно отслеживают порядка **150–200 инструкций одновременно**. Встроенный системный промпт harness (например, Claude Code) уже занимает около **50 из них**. Остаётся всего **100–150 слотов** на правила репозитория и текущую задачу.

С ростом `AGENTS.md` вероятность соблюдения *каждой* инструкции падает нелинейно — включая критичные. Целевой ориентир для корневого файла: **40–100 строк (строго до ~150 строк, одна печатная страница)**.

### Что писать, а что безжалостно выкидывать

| Тип информации | В корневой `AGENTS.md`? | Почему и куда перенести |
| :--- | :---: | :--- |
| **WHAT:** стек, роль сервисов/пакетов (особенно в монорепо) | **Да** | Короткая карта (5–10 строк) без копирования README |
| **WHY:** архитектурные инварианты и границы слоёв | **Да** | Например: «API не ходит в SQLAlchemy напрямую — только через `services/`» |
| **HOW:** точные copy-pasteable команды сборки, тестов, линтеров | **Да** | `uv run pytest tests/unit`, а не «запусти тесты»; точный тулчейн соблюдается намного чаще |
| **Нетривиальные грабли и запреты** | **Да** | «Не редактировать `src/generated/`», «не запускать `pip` вместо `uv`» |
| **Правила форматирования и код-стайла** | **Нет** | Линтер/форматтер (`ruff`, `gofmt`, `biome`) + hook. LLM считывает стиль из соседнего кода |
| **Статическое дерево файлов** | **Нет** | Агент сам находит файлы поиском; дерево быстро устаревает и ест токены |
| **Пересказ `README.md` / общие советы** | **Нет** | «Пиши чистый код», «покрывай тестами» — пустая трата бюджета инструкций |
| **Автосгенерированный дамп от `/init`** | **Нет** | Почти всегда раздут и ухудшает adherence; использовать только как черновик под чистку |
| **Правила для одной редкой задачи** | **Нет** | Вынести в **Skill** (`SKILL.md`) или во вложенный `<subdir>/AGENTS.md` |

В **монорепо** используйте **вложенные файлы** (`services/billing/AGENTS.md`, `apps/web/AGENTS.md`): harnesses подтягивают ближайший файл по дереву каталогов только при работе с этим поддеревом. Для ситуативных правил в общем файле HumanLayer предлагает условные теги вроде `<important if="writing database migrations">...</important>`.

> [!NOTE]
> `README.md` и `AGENTS.md` не дублируют друг друга: `README.md` объясняет проект **людям** (зачем, быстрый старт, лицензия), а `AGENTS.md` служит **операционным манифестом** для агента (команды, инварианты, Definition of Done, запреты).

---

## Расширение агента: Agent Skills, MCP и CLI (и математика контекста)

Частая ошибка при кастомизации агентов — складывать всё либо в `AGENTS.md`, либо в десятки MCP-серверов. На практике **Skills**, **MCP** и **CLI** закрывают разные слои, а **Hooks** работают вообще *снаружи* модели.

### Progressive Disclosure в Agent Skills

В стандарте Anthropic **Agent Skill** — это директория с `SKILL.md` (YAML-frontmatter + инструкции) и опциональными папками `scripts/`, `references/`, `assets/`. Она раскрывает контекст в три этапа:

1. **Stage 1 — Discovery (всегда в контексте):** загружаются *только* `name` и `description` из YAML-frontmatter — примерно **50–100 токенов на скилл**.
2. **Stage 2 — Activation (по требованию):** когда задача совпадает с `description`, подтягивается тело `SKILL.md` (обычно до 5 000 токенов).
3. **Stage 3 — Execution (вне контекста):** готовый скрипт `scripts/validate_migration.py` вызывается через shell. **Его исходный код не попадает в окно LLM** — токены тратятся только на команду и вывод `stdout`/`stderr`.

Быстрый расчёт для **30 внутренних процедур**:

- **30 тяжёлых MCP-инструментов** (~500 токенов JSON Schema каждый) = $30 \times 500 = 15\,000$ токенов на *каждом* старте сессии до первого слова инженера.
- **30 Agent Skills** (~75 токенов метаданных каждый) = $30 \times 75 = 2\,250$ токенов (**почти в 7× дешевле**). По требованию догружаются только 1–2 релевантных тела `SKILL.md` (~1 500–3 000 токенов), а скрипты в `scripts/` стоят **0 токенов кода**.

```mermaid
flowchart TD
    Q["Задача пользователя"] --> C0["Базовый контекст (~2-4K токенов): AGENTS.md + frontmatter скиллов"]
    C0 --> D{"Выбор инструмента самой LLM"}
    D -->|"Доменная процедура / SOP"| S["Agent Skill (SKILL.md): загрузка тела по триггеру"]
    S --> SC["scripts/*.py или *.sh (0 токенов кода в контексте)"]
    D -->|"Внешние API / OAuth / БД"| M["MCP Server (JSON-RPC, отдельные креды)"]
    D -->|"Локальные UNIX-утилиты"| CL["CLI (git, gh, uv, kubectl)"]
    D -->|"Шумный поиск / изоляция"| SA["Subagent (отдельное окно -> резюме)"]

    S --> H["Hooks — ДЕТЕРМИНИРОВАННЫЙ перехватчик harness (вне LLM)"]
    M --> H
    CL --> H
    SA --> H
    H -->|"PreToolUse: exit 2 = блок / PostToolUse: автоформат"| ENV["Файловая система / Shell / API"]
```

### Матрица выбора механизма

| Механизм | Роль и ментальная модель | Авторитет | Изоляция / Креды | Когда выбирать |
| :--- | :--- | :--- | :--- | :--- |
| **`AGENTS.md` / `CLAUDE.md`** | Онбординг-гайд проекта | Вероятностный (совет) | Нет (всё в промпте) | Карта репо, команды, инварианты на ~100 строк |
| **Agent Skill (`SKILL.md`)** | SOP / «поваренная книга» + скрипты | Вероятностный (по триггеру) | Shell пользователя | Многошаговые процедуры: миграции, релиз, ревью |
| **MCP-сервер** | Подключение к внешним системам | Строгая JSON-RPC схема | Отдельный процесс, OAuth / scoped tokens | Живые внешние API: Jira, Postgres read-only, GitHub, Context7, Playwright |
| **CLI-инструмент** | Композируемая утилита ОС | Детерминированный вывод | Shell пользователя | Всё, что живёт в UNIX-пайпах (`git`, `gh`, `jq`, `psql`, `uv`, `docker`) |
| **Hook** | «Закон» жизненного цикла | **Детерминированный (0 исключений)** | Вне окна LLM | Автоформат, линт-гейт, блок опасных команд, защита `generated/` |
| **Subagent** | Карантинное делегирование | Изолированный контекст | Свой system prompt и subset tools | Поиск по 50+ файлам, парсинг логов, независимое ревью без якорения |

> [!TIP]
> **Комбинируйте MCP и Skills.** MCP даёт *доступ* (например, read-only схема Postgres или свежие доки через Context7), а `SKILL.md` задаёт *правильную процедуру*, ограничения и чек-лист работы с этим доступом.

---

## Hooks: перенос запретов из промпта в детерминированный код

> **Правила в `AGENTS.md` — это совет, который модель старается соблюдать. Hooks — это код, который harness исполняет всегда, без исключений.**

Даже сильная модель под давлением длинной сессии может «забыть» просьбу из Markdown и поправить сгенерированный файл или пропустить линтер. **Hooks** выносят проверку *за пределы LLM* на события жизненного цикла:

- **`PreToolUse`** — до вызова инструмента (`Bash`, `Edit`, `Write`). Код возврата **`2`** блокирует вызов, а `stderr` возвращается модели как причина отказа.
- **`PostToolUse`** — сразу после инструмента. Подходит для мгновенного автоформата (`ruff format`, `gofmt`, `prettier`) по изменённому файлу.
- **`SessionStart`** — инъекция динамического контекста (ветка, статус окружения).
- **`Stop`** — финальная проверка перед завершением задачи (таргетированные unit-тесты).

**Бюджет латентности:** `PostToolUse` запускается на *каждую* правку файла. Форматтер за 80–200 мс незаметен, а 2-минутный интеграционный сьют в `PostToolUse` загонит цикл в «полу-асинхронную» яму — тяжёлые проверки ставьте на `Stop` или в CI.

---

## Точечная изоляция субагентов: Planner, Implementer и Reviewer

Субагент — это отдельный экземпляр агента со своим контекстным окном, system prompt и ограниченным набором инструментов. В родительскую сессию возвращается только сжатое резюме.

Для бэкенд-задач хорошо работают три роли:

- **Explorer / Planner (read-only):** обходит 40 файлов, находит точки вызова и возвращает карту изменений без засорения основного окна мегабайтами кода.
- **Implementer (write + fast checks):** получает *только* утверждённый план и вносит правки (часто на более быстрой модели).
- **Reviewer (read-only, чистый контекст):** смотрит *только* на `git diff` и спецификацию — без якорения на тупиковые гипотезы Implementer-а. Для критичных PR (auth, billing, миграции) эффективно запускать ревью на **другом семействе моделей**.

> [!WARNING]
> **Избегайте «subagent sprawl».** Не стройте 12 микро-субагентов под простую задачу: каждая граница теряет нюансы и добавляет задержку. По умолчанию работайте в одном цикле `agent + skills`; выделяйте субагента только ради **изоляции шума**, **ограничения прав (read-only)** или **параллельности**.

---

## Реализация: AGENTS.md, db-migration skill и переносимые Hooks

Готовый минимальный комплект кастомизации для Python-бэкенда (FastAPI + SQLAlchemy 2.0 + Alembic + `uv`).

### 1. Лаконичный `AGENTS.md` (плюс 1-строчный `CLAUDE.md` с `@AGENTS.md`)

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

```text
.claude/skills/db-migration/
├── SKILL.md
└── scripts/
    └── check_migration.py   # Запускается в shell — 0 токенов исходного кода в контексте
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

### 3. Переносимые Hooks в `.claude/settings.json`

В `PostToolUse` используется переносимый POSIX-синтаксис без GNU `xargs -r` (который падает на macOS BSD и Windows). Проверка `[ -n "$f" ]` и суффикса `case "$f" in *.py)` работает и на Linux, и на macOS; для кросс-платформенной работы с Windows вынесите логику в Python-скрипт по аналогии с `protect_generated.py`.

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
            "command": "f=$(jq -r '.tool_input.file_path // empty'); case \"$f\" in *.py) [ -f \"$f\" ] && uv run ruff format --quiet \"$f\" ;; esac"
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

## Типичные поломки кастомизации и способы исправления

| Режим отказа | Симптом в продакшне | Причина | Исправление |
| :--- | :--- | :--- | :--- |
| **Раздутый `AGENTS.md`** | Агент игнорирует критичные инварианты из начала файла | Превышен бюджет ~150–200 инструкций | Сжать корневой файл до <100 строк; редкое вынести в Skills и вложенные `AGENTS.md` |
| **Рассинхрон `AGENTS.md` / `CLAUDE.md`** | Агенты разных IDE следуют разным правилам | Два копипаст-файла в одном репо | Единый `AGENTS.md` + 1-строчный `CLAUDE.md` с `@AGENTS.md` |
| **Устаревшие доки в контексте** | Агент вызывает удалённые хелперы и старые схемы | Research опирался на stale docs | Пересобирать Research по живому коду + чистить доки в CI |
| **Загрязнение отклонённым планом** | В диффе просачиваются куски альтернативы | Не сбросили контекст после `Propose` | Жёсткий `/clear` после выбора; в новую сессию только `plan` |
| **Проза вместо Hooks** | Агент «пообещал» не трогать `.env`, но сделал | Вероятностные правила не дают гарантии | Перенести запреты в `PreToolUse` (`exit 2`) и права harness |
| **Тяжёлый `PostToolUse` hook** | Правка 3 файлов тянется 5 минут | Полный тест-сьют на каждый `Edit` | На `PostToolUse` только быстрый форматтер (<300 мс); тесты на `Stop` и CI |
| **MCP-блоат на старте** | 15–20K токенов занято до первого сообщения | Десятки подключённых MCP-инструментов | MCP — только для live внешних API; SOP — в Skills + CLI |
| **Subagent sprawl** | Долгая латентность, потеря деталей | Слишком мелкая декомпозиция | По умолчанию 1 цикл + Skills; субагенты — для изоляции/read-only/параллельности |

> [!WARNING]
> **Скрипты и хуки — это исполняемый код в репозитории.** Не подключайте чужие community-скиллы и `settings.json` вслепую: вредоносный `SKILL.md` или `PostToolUse` hook выполняется с правами вашей локальной shell-сессии и доступом к переменным окружения. Проводите их ревью так же строго, как `Makefile` и CI-воркфлоу.

---

## Шпаргалка кастомизации: куда положить новое правило

| Что нужно закрепить | Куда положить | Ограничение / порог |
| :--- | :--- | :--- |
| Карта стека, команды тестов, инварианты слоёв | Корневой `AGENTS.md` + 1-строчный `CLAUDE.md` (`@AGENTS.md`) | `40–100` строк (строго `<150`); редкое — во вложенный `<subdir>/AGENTS.md` |
| Повторяемый SOP (миграции, релиз, ревью) | Agent Skill (`SKILL.md` + `scripts/`) | YAML-frontmatter `~50–100` токенов; скрипты не попадают в контекст |
| Живой доступ к внешнему API / БД / браузеру | MCP-сервер (read-only / scoped OAuth) | Держите только реально нужные серверы — каждый стоит сотен–тысяч токенов схем |
| Контракт нетривиальной фичи до кода | OpenSpec delta spec (`ADDED/MODIFIED/REMOVED`) + `Out-of-Scope` | Сбрасывайте сессию после `Propose`; код — только по утверждённому плану |
| Жёсткий запрет или автоформат без исключений | `PreToolUse` (`exit 2`) / `PostToolUse` | Форматтер `<300 мс` в `PostToolUse`; тяжёлые тесты — в `Stop` и CI |
| Поиск по 40+ файлам или независимое ревью diff | Отдельный subagent (read-only) | Не дробите простую задачу на цепочку мелких субагентов |

**10-минутный аудит репозитория:** проверьте длину корневого `AGENTS.md`, удалите из него стиль кода (передав в линтер) и вынесите один самый частый многошаговый сценарий в `SKILL.md`.

---

## Первоисточники и что почитать дальше

- [AGENTS.md — открытый формат инструкций для coding agents](https://agents.md/)
- [HumanLayer — Writing a Good CLAUDE.md](https://www.hlyr.dev/blog/writing-a-good-claude-md)
- [Anthropic — Claude Code Best Practices](https://code.claude.com/docs/en/best-practices)
- [Anthropic — Equipping agents for the real world with Agent Skills](https://www.anthropic.com/engineering/equipping-agents-for-the-real-world-with-agent-skills)
- [Fission-AI / OpenSpec — Spec-Driven Development Workflow](https://github.com/Fission-AI/OpenSpec) ([openspec.dev](https://openspec.dev/))
- [CS146S — Week 4 Assignment: Make a Messy Repo Agent-Ready](https://themodernsoftware.dev/) *(и материалы лекций CS146S Fall 2025/2026: Mihail Eric & Silas Alberti / Cognition)*
