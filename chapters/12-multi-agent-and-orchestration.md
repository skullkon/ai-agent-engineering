# Глава 12. Мультиагентные системы, фреймворки и оркестрация

*Когда один агент упирается в потолок контекста и времени, а когда добавление второго агента лишь умножает счёт за токены и каскадные сбои — инженерный разбор топологий, протокола A2A, изоляции через git worktree и durable execution.*

**Источники:** CS329Z Lecture 5 (Frameworks, Harnesses & Temporal), CS329Z `lecture5.ipynb`, CS329Z Lecture 8 (Multi-Agent Systems), Cemri et al. (NeurIPS 2025, MAST), Kim et al. (2025, Scaling Agent Systems), Magentic-One, OpenHands SDK, Google A2A Spec.

---

## Зачем это бэкенд-инженеру

В классическом бэкенде вопрос «монолит или микросервисы» решается не модой, а **границами отказа, пропускной способностью и стоимостью координации**. Разнесение функции по трём сервисам по gRPC сразу вводит сериализацию, сетевые таймауты, ретраи, распределённые транзакции и потерю сквозной трассируемости. Если домены действительно независимы — вы выигрываете в изоляции и параллелизме. Если шаги жёстко связаны общим состоянием (ACID-инвариантами) — вы просто превратили локальный вызов функции в распределённый баг.

С мультиагентными LLM-системами (MAS) действует ровно тот же закон — только «сеть» здесь вероятностная, а каждое «RPC-сообщение» стоит реальных денег за токены и добавляет латентность порядка секунд:

- **Изоляция контекста** аналогична ограничению размера heap/working set воркера: субагент читает 50 файлов, а оркестратору возвращает 10 строк резюме вместо загрязнения общего окна (`context rot`).
- **Параллельный fan-out / fan-in** снижает wall-clock latency на независимых подзадачах так же, как `asyncio.gather` над несколькими I/O-вызовами.
- **Гетерогенные права и модели** повторяют принцип наименьших привилегий и тир-роутинг: дешёвая быстрая модель сканирует логи в режиме `read-only`, дорогая reasoning-модель принимает решение об изменении схемы.
- **Durable execution** (Temporal) решает ту же проблему, что Saga/WAL/outbox-паттерн: если агент выполняется 20 минут и падает воркер на 19-м шаге из-за `503 Service Unavailable`, система обязана продолжить с сохранённой точки, не повторяя дорогостоящие LLM-вызовы и не дублируя side effects.

![Multi-Agent Orchestration Patterns](../assets/images/05-multi-agent-patterns.png)
*Иллюстрация: базовые топологии мультиагентной оркестрации — Orchestrator-Worker (централизованный планировщик с делегированием), Swarm/Handoffs (передача управления между специализированными агентами) и Hybrid (иерархическая комбинация обоих подходов).*

---

## Single-Agent vs Multi-Agent: матрица решений и экономика

Главная инженерная ошибка при проектировании агентных систем — начинать с команды из пяти ролевых агентов («Архитектор», «Кодер», «Ревьюер», «Тестировщик», «PM») там, где один цикл ReAct с хорошими инструментами справляется быстрее, дешевле и надёжнее.

### Когда разбиение окупается, а когда вредит

| Критерий | Один агент (Single-Agent, SAS) | Мультиагент (Multi-Agent, MAS) | Бэкенд-аналогия |
|---|---|---|---|
| **Структура задачи** | Последовательная: шаг $t+1$ зависит от полного состояния после шага $t$ | Декомпозируемая: независимые ветки чтения, поиска или верификации | Транзакция vs MapReduce / fan-out |
| **Объём контекста** | Умещается в эффективную зону внимания без деградации | Исследовательская фаза генерирует шум (логи, HTML, диффы), который нельзя тащить дальше | Локальный стек vs изолированный worker process |
| **Права доступа (RBAC)** | Единый набор инструментов и секретов | Разделение: `researcher` только читает, `deployer` пишет после gate-проверки | Принцип least privilege / отдельные service accounts |
| **Экономика моделей** | Одна модель на все шаги | Дешёвые модели на triage/extraction, frontier-модель на синтез и ревью | Гетерогенный пул воркеров (CPU vs GPU) |
| **Wall-clock latency** | Линейная по числу шагов | Ускоряется при параллельном fan-out независимых веток | Последовательный SQL vs параллельные shard-запросы |
| **Риск каскада ошибок** | Локализуется в одном цикле | Ошибки передаются и усиливаются при handoffs без центральной проверки | Retry storm и partial failure в RPC-цепочке |

### Экономика токенов и умножение ошибок (back-of-the-envelope)

Пусть одиночный агент решает задачу за $K$ итераций, где средний размер промпта на шаге составляет $C$ токенов, а выход — $O$. В мультиагентной схеме из $N$ агентов появляется **налог на координацию** (`coordination tax`): каждый делегированный вызов дублирует системный промпт $S$, сериализованный контекст/переданный отчёт $H$, и добавляет шаги оркестратора $K_{\text{orch}}$:

$$\text{Tokens}_{\text{MAS}} \approx \sum_{i=1}^{N} K_i \cdot (S_i + C_i + H_i + O_i) + K_{\text{orch}} \cdot (S_{\text{orch}} + N \cdot R)$$

Для наглядности: если задача требует анализа 3 независимых микросервисов (по 25k токенов диффов/кода каждый), один агент к 3-му шагу тащит 75k+ токенов в каждом запросе. При 6 ходах это $\sim 450\text{k}$ входных токенов. Три параллельных субагента с изолированным контекстом потребят по $\sim 25\text{k} \times 3 = 75\text{k}$ (всего 225k), вернут оркестратору по 1k токенов резюме, и оркестратор выполнит 1 шаг синтеза ($\sim 6\text{k}$) — суммарно $\sim 231\text{k}$ токенов и втрое меньшая wall-clock latency.

Обратный случай — **простая последовательная задача** (рефакторинг одного модуля на 500 строк). Здесь один агент тратит ~40k токенов, а три агента («планировщик → кодер → ревьюер»), пересылающие друг другу полные выдержки кода, легко съедают **3×–5× токенов** (при \$3–\$15 за миллион входных токенов цена попытки быстро улетает в десятки центов или доллары) без прироста точности.

Вдобавок включается **компаундинг вероятности отказа**: если каждый из $M$ последовательных агентов срабатывает корректно с вероятностью $p = 0.90$, то цепочка из $M = 5$ звеньев без верификации и ретраев успешно завершится лишь с вероятностью:

$$P_{\text{success}} = p^M = 0.90^5 \approx 0.59$$

Потеря 41% надёжности возникает просто из-за длины цепочки передачи ответственности.

---

## Топологии оркестрации и протоколы взаимодействия

На практике выделяют три рабочие топологии:

1. **Orchestrator-Worker (Centralized / Agent-as-Tool).** Центральный оркестратор декомпозирует задачу, вызывает специализированных воркеров как обычные функции/инструменты (`tool calls`) и собирает результаты. Воркеры не знают друг о друге — их контекст полностью изолирован, а весь control flow и верификация остаются в одной точке. Лучший выбор по умолчанию для production.
2. **Swarm / Handoffs (Decentralized).** Агенты передают управление друг другу напрямую (например, `triage_agent -> billing_agent -> refund_agent`). В отличие от *Agent-as-Tool* (где результат возвращается родителю), при *handoff* целевой агент получает историю разговора и становится новым владельцем сессии. Удобно для маршрутизации диалогов, но сложнее для аудита и контроля бесконечных циклов (`A -> B -> A`).
3. **Hybrid.** Оркестратор управляет верхнеуровневыми фазами и проверяет инварианты, а внутри отдельной фазы группа агентов (например, исследовательский pod) общается напрямую или через общую шину сообщений.

### Паттерны коммуникации: handoffs, Message Board и A2A

Помимо прямого вызова субагентов внутри одного процесса, системы используют два межсервисных механизма:

- **Shared Message Board (Pub/Sub).** Популяризован в системах вроде MetaGPT: агенты публикуют типизированные артефакты (спецификацию API, схему БД, дифф, отчёт тестов) на общую доску, а подписчики реагируют на интересующие события. В бэкенде это полный аналог event-driven архитектуры поверх Kafka/NATS: снижает связность, но требует жёстких схем контрактов и защиты от широковещательного шума.
- **Протокол Google A2A (Agent2Agent).** Открытый стандарт взаимодействия независимых агентов разных вендоров и команд по HTTP/JSON-RPC 2.0 и SSE (Server-Sent Events). В отличие от MCP (подключение *инструментов и источников данных* к агенту), A2A стандартизирует общение *агент ↔ агент* как чёрных ящиков без раскрытия внутренних промптов и памяти.

Два ключевых примитива A2A:
1. **Agent Card** — машиночитаемый JSON-манифест по стандартному URI (RFC 8615): `https://<server_domain>/.well-known/agent-card.json`. В нём агент объявляет имя, версию, endpoint, поддерживаемые модальности, схемы аутентификации и список `skills`.
2. **Task Lifecycle** — стандартизированная конечная машина состояния удалённой задачи:

```mermaid
flowchart LR
    Sub["submitted (принята)"] --> Work["working (в работе)"]
    Work --> Inp["input-required (нужно уточнение)"]
    Work --> Auth["auth-required (нужен токен/права)"]
    Inp --> Work
    Auth --> Work
    Work --> Done["completed (артефакты готовы)"]
    Work --> Fail["failed (ошибка)"]
    Work --> Canc["canceled (отменена клиентом)"]
    Sub --> Rej["rejected (отклонена агентом)"]
```

Терминальные состояния (`completed`, `failed`, `canceled`, `rejected`) автоматически закрывают SSE-поток обновлений. Для бэкенд-инженера это привычная асинхронная модель long-running job с понятными контрактами для таймаутов, поллинга и human-in-the-loop (`input-required`).

---

## Инфраструктура координации: Ledgers, память и git worktree

Как только агенты работают параллельно дольше пары минут, узким местом становятся не модели, а **структура разделяемого состояния**.

### Dual-Loop: Task Ledger и Progress Ledger (Magentic-One)

В длинных задачах план быстро «растворяется» в растущей ленте сообщений. Подход Microsoft Research **Magentic-One** решает это разделением состояния оркестратора на два явных реестра:

- **Task Ledger (внешний цикл планирования):** структурированный документ, переживающий перепланирование. Содержит 5 полей: известные факты (*Given Facts*), что нужно найти (*Facts to Look Up*), что вычислить (*Facts to Derive*), рабочие гипотезы (*Educated Guesses*) и пошаговый план. При срыве стратегии оркестратор правит реестр на месте, а не пересобирает картину мира из пересказа чата.
- **Progress Ledger (внутренний цикл исполнения):** короткая рефлексивная запись на каждом микро-шаге: выполнена ли цель? Не зациклилась ли команда? Есть ли реальный прогресс? Какому агенту передать ход и с какой точной инструкцией?

Аналогия из СУБД: Task Ledger — это **целевой план запроса и схема**, а Progress Ledger — **курсор исполнения и счетчик итераций watchdog-а**.

### Изоляция параллельных coding-агентов через `git worktree`

Попытка запустить трёх coding-агентов в одном рабочем каталоге гарантированно заканчивается гонкой перезаписей файлов, перепутанных `git diff` и сломанных индексов. Решение — **`git worktree`**, который создаёт дополнительные рабочие директории, разделяющие общую объектную базу `.git` без полного переклонирования репозитория:

```bash
# Создание изолированных веток и рабочих каталогов для двух параллельных агентов
git worktree add -b feat/auth-refresh ../repo-auth main
git worktree add -b feat/billing-retry ../repo-billing main

# После мержа или отказа — аккуратная очистка
git worktree remove ../repo-auth
git worktree prune
```

> [!WARNING]
> Файловая изоляция через `git worktree` — это лишь **первый из трёх слоёв**. В реальной разработке параллельные агенты сталкиваются ещё на двух уровнях:
> 1. **Файлы и конфиги:** неотслеживаемые `.env` и локальные конфиги не попадают в новый worktree автоматически (используйте шаблон копирования или `.worktreeinclude`).
> 2. **Процессы и порты:** если оба агента поднимут dev-сервер на `:3000`, второй упадёт с `EADDRINUSE` — назначайте порты динамически через env (`PORT=3001`, `3002`).
> 3. **Состояние и БД:** самый коварный баг — одновременный запуск миграций против одной локальной PostgreSQL. Используйте отдельные SQLite-файлы, эфемерные контейнеры или мгновенное ветвление БД (DB branching).

Финальный обязательный шаг конвейера — **свежий контекст для ревью**: не позволяйте агенту, написавшему дифф в worktree, самому же его аппрувить. Отдельная сессия ревьюера (с чистым контекстом) запускает тесты и проверяет дифф до слияния в `main`.

---

## Почему мультиагентные системы ломаются: таксономия MAST и законы масштабирования

Исследования 2025–2026 годов остудили эйфорию вокруг «роевого интеллекта» и дали количественную базу для архитектурных решений.

### Таксономия сбоев MAST (Cemri et al., NeurIPS 2025)

В работе *«Why Do Multi-Agent LLM Systems Fail?»* (`arXiv:2503.13657`) авторы проанализировали реальные трассы популярных MAS-фреймворков (ChatDev, MetaGPT, Magentic-One, OpenManus и др.) и зафиксировали долю неуспехов от **41% до 86.7%**. Все сбои свелись к 14 режимам в **3 категориях**:

| Категория MAST | Доля сбоев | Характерные режимы отказа | Бэкенд-смысл |
|---|---|---|---|
| **1. System Design / Specification** | ~41.8% – 44.2% | `FM-1.1` нарушение задачи, `FM-1.2` нарушение роли, `FM-1.3` повторение шагов, `FM-1.4` потеря истории, `FM-1.5` отсутствие условия остановки | Плохое проектирование границ сервисов, отсутствие TTL/max_steps и контрактов |
| **2. Inter-Agent Misalignment** | ~32.3% – 36.9% | `FM-2.1` сброс диалога, `FM-2.2` отказ уточнить неясность (~6.8%), `FM-2.3` уход от темы / derailment (~7.4%) | Рассинхрон протокола, потеря корреляции и семантический дрифт при передаче |
| **3. Task Verification & Termination** | ~21.3% – 23.5% | `FM-3.1` преждевременное завершение (~6.2%), `FM-3.2` нет/неполная проверка (~8.2%), `FM-3.3` ложное подтверждение успеха (~9.1%) | Нет интеграционных тестов, «оптимистичный» self-report вместо детерминированного ассерта |

Ключевой вывод авторов: **проблема архитектурная, а не только в «интеллекте» модели**. Переход на более мощную frontier-модель не чинит отсутствие stop-условий, потерю истории или ложную верификацию.

### Законы масштабирования агентных систем (Kim et al., 2025)

В крупном контролируемом исследовании *«Towards a Science of Scaling Agent Systems»* (`arXiv:2512.08296`, Google Research, DeepMind, MIT; 180+ конфигураций, расширено до 260 по 6 бенчмаркам и 3 семействам моделей — OpenAI, Google, Anthropic) сравнили 5 топологий (*Single-Agent*, *Independent*, *Centralized*, *Decentralized*, *Hybrid*):

- **Параллелизуемые задачи (Finance-Agent):** централизованная координация даёт взрывной прирост — до **+80.8% / +80.9%** относительно single-agent baseline, потому что анализ выручки, издержек и рыночных факторов действительно независим.
- **Динамический веб-поиск (BrowseComp-Plus):** децентрализованная координация даёт умеренный плюс (**+9.2%** против +0.2%).
- **Последовательные задачи с зависимым состоянием (PlanCraft):** любая мультиагентная схема **ухудшает** результат на **-39% … -70%**. Коммуникационное трение и рассинхрон общего инвентаря разрушают цепочку шагов.
- **Усиление ошибок (Error Amplification):** в независимых (непроверяемых) группах ошибки усиливаются в **17.2×**, тогда как централизованный оркестратор с проверкой сдерживает коэффициент до **4.4×**.
- **Насыщение способностей (~45%):** как только одиночный агент перешагивает порог ~45% точности на задаче, добавление агентов начинает давать убывающую или отрицательную отдачу ($\beta = -0.408, p < 0.001$).
- **Предсказуемость архитектуры:** модель на основе метрик сложности задачи и оверхеда координации верно предсказывает оптимальную топологию в **87%** отложенных конфигураций.

> [!IMPORTANT]
> Практическое правило из Kim et al.: если **базовый single-agent уже надёжно решает >45% задачи** и шаги зависят от единого мутируемого состояния, не добавляйте второго агента — улучшайте инструменты, контекст и верификацию одного агента.

---

## Фреймворки, harness-ы и durable orchestration

На лекции CS329Z L5 весь стек инструментов удобно раскладывается на **ось контроля**: слева — прямой вызов LLM API (контроль полностью у программы), посередине — *Workflow / Compound AI System* (**DSPy**, **LangGraph**), справа — *Agent Harness*, где control flow принадлежит модели (**mini-SWE-agent**, **Pi**, **OpenHands**). Поверх всей оси идут два сквозных слоя надёжности: **Temporal** (durable execution) и **Observability** (Langfuse, MLflow, LangSmith, OpenTelemetry).

### Минимальные harness-ы и «налог на harness» (Harness Tax)

Сравнение четырёх реальных open-source harness-ов из CS329Z L5 показывает радикально разные инженерные компромиссы:

| Harness | Инструменты | История / Память | Модель исполнения и фишки |
|---|---|---|---|
| **mini-SWE-agent** | Только `bash` | Полностью линейный список сообщений | ~100 строк Python; каждый шаг — независимый `subprocess.run` (stateless shell) |
| **Pi (`pi-coding-agent`)** | 4 инструмента: `read`, `write`, `edit`, `bash` | Дерево сообщений (можно ветвиться назад) | Системный промпт `<1000` токенов; нет permission system, plan mode и субагентов |
| **OpenHands** | Терминал, редактор, браузер и др. | Append-only event stream (JSON-файл на событие) | Персистентная `tmux`-сессия; детектор зацикливания (стоп после 4 повторов `action+obs`) |
| **OpenClaw** | Каналы чата + cron | Markdown-файлы (`AGENTS.md`, `MEMORY.md`) | Долгоживущий Gateway, heartbeat каждые 30 мин (`NO_REPLY`), ночная консолидация памяти |

В исследовании **HarnessTax** (`arena.ai/blog/coding-agents-harness-tax`) одинаковые модели запускали в разных обёртках (Pi, Codex, Claude Code) на Terminal-Bench. Вывод отрезвляет: **успешность различалась слабо (обычно ±2–5 п.п.), а стоимость прогона расходилась в 1.5×–2.1× (и выше в отдельных сценариях)**. Например, на слайдах CS329Z L5 для Claude Haiku 4.5 на Terminal-Bench 2 минимальный `Pi` показал 47.8% при \$0.25 за прогон, тогда как `Codex` — 31.1% (\$0.21), а `Claude Code` — 41.1% (\$0.25). Причина «налога» — гигантские системные промпты и десятки схем неиспользуемых инструментов, пересылаемых на каждом шаге цикла.

### Оркестрация и наблюдаемость: DSPy, LangGraph, Temporal, OpenTelemetry

- **DSPy** рассматривает LLM-вызовы как типизированные функции (`Signature`) и компонуемые модули (`Predict`, `ChainOfThought`, `ReAct`, `RLM`). Главная сила — **оптимизаторы промптов** (например, `GEPA`), которые по датасету и метрике автоматически переписывают инструкции под конкретную модель. В демо CS329Z L5 модель `Gemma 3 12B` на извлечении событий из писем выросла с **`55.0%` до `100.0%`** на тестовой выборке из 20 писем после оптимизации с рефлексией от `gpt-5.4-nano` (бюджет 100 вызовов метрики).
- **LangGraph** задаёт агентный workflow как направленный граф над типизированным разделяемым состоянием (`StateGraph`): узлы читают/возвращают дельту состояния, условные рёбра определяют маршрутизацию на обычном Python, а checkpointer сохраняет снимок после каждого шага — это даёт **time-travel debugging** и паузу для **human-in-the-loop** (`interrupt`).
- **Temporal** — промышленный стандарт *durable execution*. Он разделяет код на **Workflow** (строго детерминированный координатор без I/O и прямых LLM-вызовов) и **Activities** (единицы работы с побочными эффектами — вызов LLM, API календаря, БД). Сервер ведёт персистентную историю событий и очереди задач (*Task Queues*). Если воркер умер во время `workflow.sleep(20)` или LLM ответил `503`, Temporal автоматически перезапустит упавшую Activity по `RetryPolicy`, а при восстановлении воркера проиграет историю (*event replay*), **не вызывая заново уже завершённые LLM-шаги**. Внешние события (например, подтверждение человека для опасного tool call) доставляются через **Signals** (`@workflow.signal`), не блокируя ресурсы воркера на часы или дни.
- **Observability (OpenTelemetry + Langfuse / MLflow / LangSmith).** Без сквозных трейсов невозможно диагностировать MAST-сбои. Стандарт `gen_ai` semantic conventions в OpenTelemetry добавляет к спанам атрибуты модели, токенов, стоимости и tool calls — на них опираются self-hosted **Langfuse**, **MLflow** и **LangSmith**.

```mermaid
flowchart LR
    Client["Клиент / API"] -->|"start_workflow"| Server["Temporal Server (Event History + Queues)"]
    Server -->|"Workflow Task"| WWorker["Workflow Worker (Детерминированный граф)"]
    WWorker -->|"Activity Task"| AWorker["Activity Worker (DSPy / LLM / Tools)"]
    AWorker -->|"Retry при 429/503"| LLM["LLM API / Внешний сервис"]
    AWorker -.->|"OTel gen_ai spans"| Obs["Langfuse / MLflow / LangSmith"]
    WWorker -.->|"Checkpoint / Timer"| Server
```

---

## Практический разбор: архитектура и код

Ниже — три компактных фрагмента, адаптированных из `lecture5.ipynb` (CS329Z L5), показывающих одну и ту же задачу (извлечение события из письма и запись в `tinycal`) на трёх уровнях абстракции.

### 1. DSPy: типизированная сигнатура и автооптимизация (GEPA)

```python
import datetime as dt
import dspy

class ExtractEvent(dspy.Signature):
    """Extract event details from an email."""
    email: str = dspy.InputField()
    event_name: str | None = dspy.OutputField()
    date: dt.date | None = dspy.OutputField()
    start: dt.time | None = dspy.OutputField(desc="24-hour clock")
    duration_minutes: int | None = dspy.OutputField(desc="duration in minutes, if known")

def event_metric(gold, pred, trace=None, pred_name=None, pred_trace=None):
    checks = {
        "date": str(pred.date) == gold.date,
        "start": str(pred.start)[:5] == gold.start,
        "duration_minutes": pred.duration_minutes == gold.duration_minutes,
    }
    score = float(all(checks.values()))
    wrong = [f"{k}: expected {getattr(gold, k)!r}, got {getattr(pred, k)!r}" for k, ok in checks.items() if not ok]
    feedback = "All fields correct." if not wrong else "Wrong -> " + "; ".join(wrong)
    return dspy.Prediction(score=score, feedback=feedback)

# Малая модель с той же сигнатурой + оптимизация инструкций по обратной связи от сильной модели
small_lm = dspy.LM("openrouter/google/gemma-3-12b-it", max_tokens=1024, temperature=0.0)
extract_small = dspy.Predict(ExtractEvent)
extract_small.set_lm(small_lm)

gepa = dspy.GEPA(metric=event_metric, max_metric_calls=100, reflection_lm=dspy_llm, num_threads=8)
extract_optimized = gepa.compile(extract_small, trainset=trainset)
```

Обратите внимание: `event_metric` возвращает не только числовой `score`, но и текстовый `feedback` — именно по нему `reflection_lm` диагностирует ошибки парсинга дат (`MM/DD/YYYY`) и пропущенной длительности, переписывая системную инструкцию.

### 2. LangGraph: граф состояний с условной маршрутизацией

```python
from typing import Literal, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.checkpoint.memory import InMemorySaver

class CalendarState(TypedDict):
    email: str
    details: EventDetails | None  # Pydantic-модель, аналогичная ExtractEvent
    emoji: str
    status: str

def extract_node(state: CalendarState):
    return {"details": extract_llm.invoke(state["email"])}

def route(state: CalendarState) -> Literal["pick_emoji", "__end__"]:
    d = state["details"]
    # Детерминированное ветвление в Python — не тратим токены на роутер-агента
    return "pick_emoji" if d and d.event_name and d.date and d.start else END

builder = StateGraph(CalendarState)
builder.add_node("extract", extract_node)
builder.add_node("pick_emoji", pick_emoji_node)
builder.add_node("add_to_calendar", add_to_calendar_node)
builder.add_edge(START, "extract")
builder.add_conditional_edges("extract", route)
builder.add_edge("pick_emoji", "add_to_calendar")
builder.add_edge("add_to_calendar", END)

# В production вместо InMemorySaver подключается PostgresSaver; для approve ставится interrupt()
calendar_graph = builder.compile(checkpointer=InMemorySaver())
```

### 3. Temporal: долговечный workflow с ретраями и серверным таймером

```python
from datetime import timedelta
from temporalio import activity, workflow
from temporalio.common import RetryPolicy

RETRY = RetryPolicy(initial_interval=timedelta(seconds=1), maximum_attempts=5)

@activity.defn
def extract_event(email: str) -> dict | None:
    d = extract_cot(email=email)  # Повторное использование DSPy-модуля внутри Activity
    if d.event_name is None or d.date is None or d.start is None:
        return None
    return {"title": d.event_name, "date": str(d.date), "start": str(d.start)[:5],
            "duration_minutes": d.duration_minutes}

@activity.defn(name="select_emoji")
def flaky_select_emoji(title: str) -> str:
    if activity.info().attempt < 3:
        raise RuntimeError("503 Service Unavailable")  # Сервер сам сделает retry
    return emoji_cot(event_name=title).emoji

@workflow.defn(sandboxed=False)
class ReminderWorkflow:
    @workflow.run
    async def run(self, email: str, delay_seconds: int) -> str:
        details = await workflow.execute_activity(
            extract_event, email, start_to_close_timeout=timedelta(minutes=1), retry_policy=RETRY
        )
        if details is None:
            return "no event found in email"
        emoji = await workflow.execute_activity(
            flaky_select_emoji, details["title"],
            start_to_close_timeout=timedelta(minutes=1), retry_policy=RETRY,
        )
        await workflow.execute_activity(
            add_to_calendar, args=[details, emoji],
            start_to_close_timeout=timedelta(minutes=1), retry_policy=RETRY,
        )
        await workflow.sleep(delay_seconds)  # Переживает падение и рестарт воркера
        return f"Reminder! ({email})"
```

При перезапуске упавшего воркера во время `workflow.sleep(delay_seconds)` Temporal восстановит состояние из журнала: ни `extract_event`, ни `add_to_calendar` **не выполнятся повторно** — в календаре останется ровно одна запись. Для production-кода операции записи (`add_to_calendar`) дополнительно защищают ключом идемпотентности (на случай, если воркер упал *после* коммита во внешнюю БД, но *до* отправки подтверждения серверу Temporal).

---

## Подводные камни, trade-offs и режимы отказа

| Подход | Сильная сторона | Главный компромисс / риск | Когда выбирать |
|---|---|---|---|
| **Минимальный harness** (`mini-SWE-agent`, `Pi`, ~100–500 LOC) | Нулевой harness tax, полный контроль промпта, простая отладка | Нет встроенной персистентности, очередей, ретраев и HITL | CLI-агенты, прототипы, R&D, кастомные coding-инструменты |
| **DSPy** | Типизированные контракты и автоматическая оптимизация промптов (`GEPA`) | Скрывает финальный промпт за адаптером — всегда проверяйте `inspect_history()` | Классификация, извлечение, сложные RAG-цепочки с чёткой метрикой |
| **LangGraph** | Явный граф состояний, условные рёбра, checkpointer и `interrupt()` | Тяжёлые зависимости и риск размыть границу «workflow vs agent» | Внутренние оркестрации с циклами, ветвлением и паузами на человека |
| **Temporal** | Настоящий durable execution, replay, таймеры на месяцы, изоляция воркеров | Требует строгого детерминизма в Workflow и отдельной инфраструктуры | Долгоживущие фоновые агенты, платёжные/внешние side effects, жёсткий SLO |

> [!TIP]
> Не выбирайте «или DSPy, или LangGraph, или Temporal» — в CS329Z L5 они показаны как **ортогональные слои**: DSPy реализует и оптимизирует отдельные LLM-шаги, LangGraph или чистый Python описывают граф переходов, а Temporal гарантирует выживаемость всего процесса в распределённой среде.

> [!WARNING]
> **Скрытая ловушка абстракций:** чем выше уровень фреймворка, тем дальше вы от реального HTTP-запроса к LLM. Если вы не смотрите на трейсы (`inspect_history()`, Langfuse, OpenTelemetry), вы не увидите, что «магический» субагент отправляет по 30k токенов неиспользуемых tool schemas на каждом ходу или впадает в цикл `FM-1.3` (step repetition) и сжигает бюджет.

---

## Ключевые выводы (Cheat Sheet)

- **Начинайте с одного агента.** По Kim et al. (2025), на последовательных задачах с общим состоянием мультиагентность снижает качество на **39%–70%**, а при baseline `>45%` даёт убывающую отдачу. Разбивайте на MAS только ради изоляции контекста, параллельного fan-out (до **+80.9%** на decomposable задачах) или разделения прав/моделей.
- **Предпочитайте Orchestrator-Worker (централизованный контроль).** Непроверяемые независимые агенты усиливают ошибки в **17.2×** против **4.4×** у централизованной схемы. Всегда ставьте жёсткие бюджеты шагов (`max_steps`), таймауты и детерминированные условия остановки.
- **Используйте явные реестры и протоколы вместо «общего чата».** Task Ledger + Progress Ledger (Magentic-One) предотвращают дрифт цели, а протокол **Google A2A** (`/.well-known/agent-card.json` + конечный автомат задач `submitted -> working -> completed`) стандартизирует интеграцию независимых агентов.
- **Изолируйте параллельных coding-агентов на всех трёх уровнях:** файлы и ветки (`git worktree`), процессы/порты (динамические `PORT`), состояние и БД (отдельные SQLite/контейнеры или DB branching). Ревью всегда проводите в свежем контексте.
- **Следите за MAST-сбоями и Harness Tax.** Более 40% сбоев MAS — это архитектурные ошибки спецификации, а выбор жирной обёртки легко удваивает счёт за токены без прироста pass rate.
- **Разделяйте интеллект и надёжность.** Детерминированную логику пишите на обычном Python, LLM-шаги типизируйте (DSPy/Pydantic), долгие и критичные процессы оборачивайте в **Temporal** (детерминированный Workflow + идемпотентные Activities с `RetryPolicy`) и покрывайте всё **OpenTelemetry `gen_ai`** трейсами.

---

## Первоисточники и что почитать дальше

- [Stanford CS329Z: Engineering AI Agents (Lecture 5 & Lecture 8)](https://cs329z.stanford.edu/) — лекции о фреймворках, harness-ах, Temporal и мультиагентных системах.
- [Cemri et al., «Why Do Multi-Agent LLM Systems Fail?» (MAST, NeurIPS 2025, arXiv:2503.13657)](https://arxiv.org/abs/2503.13657) — эмпирическая таксономия из 14 режимов отказа мультиагентных систем.
- [Kim et al., «Towards a Science of Scaling Agent Systems» (arXiv:2512.08296)](https://arxiv.org/abs/2512.08296) — законы масштабирования топологий на Finance-Agent, BrowseComp-Plus, PlanCraft и Workbench.
- [Fourney et al., «Magentic-One: A Generalist Multi-Agent System» (Microsoft Research, arXiv:2411.04468)](https://arxiv.org/abs/2411.04468) — архитектура Task Ledger и Progress Ledger.
- [Google Agent2Agent (A2A) Protocol Specification](https://a2a-protocol.org/) — стандарт Agent Card (`/.well-known/agent-card.json`) и жизненный цикл задач.
- [mini-SWE-agent (GitHub)](https://github.com/SWE-agent/mini-swe-agent) — минималистичный bash-harness на ~100 строк Python.
- [OpenHands Software Agent SDK (arXiv:2511.03690)](https://arxiv.org/abs/2511.03690) — event-stream архитектура и модульный SDK V1.
- [HarnessTax: How Much Does the Harness Matter for Coding Agents? (Arena Blog)](https://arena.ai/blog/coding-agents-harness-tax) — сравнение стоимости и точности Pi, Codex и Claude Code на Terminal-Bench.
- [DSPy Documentation](https://dspy.ai/) — сигнатуры, модули, `ReAct`, `RLM` и оптимизаторы (`GEPA`).
- [LangGraph (GitHub)](https://github.com/langchain-ai/langgraph) — графы состояний, checkpointers и human-in-the-loop.
- [Temporal Platform Documentation](https://docs.temporal.io/) — durable execution, Workflows, Activities, Task Queues и Replay.
- [OpenTelemetry GenAI Semantic Conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/) и [Langfuse Documentation](https://langfuse.com/docs) — стандартизированная трассировка LLM и агентных циклов.
