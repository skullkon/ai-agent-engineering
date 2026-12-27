# Глава 12. Мультиагентные системы, фреймворки и оркестрация

*Когда один агент упирается в потолок контекста и времени, а когда второй агент лишь умножает счёт за токены и каскадные сбои — две части: теория мультиагентных систем (Часть A) и стек оркестрации с durable execution (Часть B).*

**Источники:** CS329Z Lecture 5 (Frameworks, Harnesses & Temporal), CS329Z `lecture5.ipynb`, CS329Z Lecture 8 (Multi-Agent Systems), Cemri et al. (NeurIPS 2025, MAST), Kim et al. (2025, Scaling Agent Systems), Magentic-One, OpenHands SDK, Google A2A Spec.

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Часть A (Мультиагентные системы):** добавляйте агентов только ради *параллелизма*, *изоляции контекста* или *разделения прав*. На последовательных задачах с общим состоянием они ухудшают точность на **`39–70%`**.
> - **Часть B (Оркестрация и durable execution):** как превратить агентный код в отказоустойчивый продакшен-сервис с помощью **DSPy** (оптимизация шагов), **LangGraph** (граф состояний), **Temporal** (replay/retries/timers) и **OpenTelemetry**.
> - **Главный эмпирический факт:** `>40%` сбоев MAS — это ошибки спецификации и границ (MAST), а жирный фреймворк легко удваивает счёт за токены (*Harness Tax*) без прироста качества.
> - **Ориентир на практике:** начинайте с одного агента и централизованного контроля (`Orchestrator-Worker`); в проде оборачивайте долгие side-effects в Temporal.

---

## Почему второй агент — это сетевой вызов с вероятностным отказом

В бэкенде спор «монолит или микросервисы» решают не модой, а **границами отказа и ценой координации**. Разбиение функции на три gRPC-сервиса сразу добавляет сериализацию, таймауты, ретраи и распределённые сбои. В мультиагентных системах (**MAS**) действует ровно тот же закон — только «сеть» вероятностная, а каждое «RPC-сообщение» стоит реальных денег за токены и секунд ожидания:

- **Изоляция контекста** — ограничение working set воркера (субагент читает 50 файлов, а родителю отдаёт 10 строк резюме).
- **Параллельный fan-out / fan-in** — аналог `asyncio.gather` над независимыми ветками.
- **Гетерогенные права и модели** — принцип наименьших привилегий (`read-only` ресерчер vs `deployer` после approval).
- **Durable execution** (*Temporal*) — аналог WAL/Saga: если воркер упал на 19-м шаге 20-минутного процесса, система продолжает с сохранённой точки, не повторяя дорогие вызовы и не дублируя side effects.

---

## Часть A. Мультиагентные системы

### Single-Agent vs Multi-Agent: матрица решений и точная арифметика токенов

Самая частая ошибка — начинать с «команды» из пяти ролевых агентов там, где один цикл справляется быстрее, дешевле и надёжнее.

| Критерий | Один агент (SAS) | Мультиагент (MAS) | Бэкенд-аналогия |
| :--- | :--- | :--- | :--- |
| **Структура задачи** | Последовательная (зависимое состояние) | Декомпозируемая (независимые ветки) | Транзакция vs MapReduce |
| **Объём контекста** | Умещается без деградации | Шум поиска нельзя тащить дальше | Локальный стек vs отдельный воркер |
| **Права (RBAC)** | Единый набор секретов | `researcher` (read) vs `deployer` (write) | Least privilege / service accounts |
| **Модели** | Одна модель на всё | Дешёвые на triage, frontier на синтез | CPU- vs GPU-пул воркеров |
| **Latency** | Линейная по шагам | Ускоряется при параллельном fan-out | Последовательный SQL vs shards |
| **Каскад ошибок** | Внутри одного цикла | Усиливается при handoffs без проверки | Retry storm в RPC-цепочке |

#### Экономика токенов (`coordination tax`) и умножение ошибок

Формула расхода для $N$ субагентов и оркестратора:

$$\text{Tokens}_{\text{MAS}} \approx \sum_{i=1}^{N} K_i \cdot (S_i + C_i + H_i + O_i) + K_{\text{orch}} \cdot (S_{\text{orch}} + N \cdot R)$$

Разберём **честный числовой пример** (анализ `3` независимых микросервисов по `25k` токенов кода/диффов каждый):

- **Один агент** к 3-му шагу накапливает все `75k` токенов в окне. За `6` последовательных ходов (условно `25k -> 50k -> 75k -> 75k -> 75k -> 75k`) он прогоняет **`375k` input-токенов** (а при `6` полных ходах на `75k` — до **`450k`**).
- **Три параллельных субагента** изолируют контекст:
  - если каждый субагент делает **`1` проход чтения** (`25k` × `3` = **`75k`**) и возвращает `1k` резюме, а оркестратор делает `1` шаг синтеза (`≈3k` system prompt + `3k` резюме = `≈6k`), суммарно выходит **`≈81k` токенов**;
  - если каждый субагент делает **`3` хода** внутри своих `25k` (`25k` × `3` хода × `3` воркера = **`225k`**), итог с оркестратором составляет **`≈231k` токенов** — почти вдвое дешевле одиночного агента и втрое быстрее по wall-clock time.
- **Обратный случай (один модуль на 500 строк):** один агент тратит `≈40k` токенов, а тройка «планировщик -> кодер -> ревьюер», пересылающая код по кругу, легко сжигает **`3×–5×` токенов** без прироста качества.

Плюс умножение вероятности отказа: при $M = 5$ последовательных агентах и точности $p = 0.90$ на звено без верификации получаем:

$$P_{\text{success}} = 0.90^5 \approx 0.59 \quad (\text{потеря 41\% надёжности})$$

---

### Топологии, протокол Google A2A и инфраструктура координации

Три базовые топологии:

1. **Orchestrator-Worker (Agent-as-Tool)** — дефолтный выбор для продакшена. Воркеры изолированы и не знают друг о друге; контроль и верификация остаются в одной точке.
2. **Swarm / Handoffs** — агенты передают владение диалогом друг другу напрямую (`triage -> billing -> refund`). Удобно для саппорта, но сложнее для аудита и защиты от петель (`A -> B -> A`).
3. **Hybrid** — оркестратор держит верхний уровень, а отдельные «поды» внутри фазы общаются напрямую.

![Топологии мультиагентной оркестрации](../assets/images/05-multi-agent-patterns.png)
*Иллюстрация: сравнение `Single Agent`, `Orchestrator + Workers` (с общим `Task Ledger`) и `Swarm / Handoffs` (`Planner ↔ Coder ↔ Reviewer` через `A2A / Handoff` и `Worktree Isolation`). Топология `Hybrid` (комбинация верхнего оркестратора и локальных pod-групп) на рисунке не показана.*

Для межсервисного общения используют либо **Shared Message Board (Pub/Sub)** (как в MetaGPT — аналог Kafka), либо открытый стандарт **Google A2A (Agent2Agent)** поверх HTTP/JSON-RPC 2.0 и SSE. В отличие от MCP (агент ↔ инструмент), A2A стандартизирует общение **агент ↔ агент** через два примитива:

1. **Agent Card** по URI `https://<domain>/.well-known/agent-card.json` (RFC 8615) — имя, endpoint, модальности, auth и `skills`.
2. **Task Lifecycle** — конечный автомат асинхронной задачи:

```mermaid
stateDiagram-v2
    [*] --> submitted
    submitted --> working
    submitted --> rejected
    working --> input_required
    working --> auth_required
    input_required --> working
    auth_required --> working
    working --> completed
    working --> failed
    working --> canceled
    completed --> [*]
    failed --> [*]
    canceled --> [*]
    rejected --> [*]
```

#### Dual-Loop (Magentic-One) и изоляция через `git worktree`

В длинных задачах план «растворяется» в ленте сообщений. Microsoft **Magentic-One** делит состояние оркестратора на два явных реестра:

- **Task Ledger** (внешний цикл): факты, пробелы, гипотезы и план — правится на месте при срыве стратегии.
- **Progress Ledger** (внутренний цикл): проверка на каждом микро-шаге (*есть ли прогресс? нет ли петли? кому передать ход?*).

Для параллельного запуска coding-агентов используйте **`git worktree`** (отдельные рабочие директории поверх общей базы `.git`):

```bash
git worktree add -b feat/auth-refresh ../repo-auth main
git worktree add -b feat/billing-retry ../repo-billing main
# После мержа:
git worktree remove ../repo-auth
git worktree prune
```

> [!WARNING]
> **`git worktree` изолирует только файлы.** Для настоящей параллельности закройте ещё три слоя: (1) неотслеживаемые `.env` не копируются автоматически (нужен `.worktreeinclude`); (2) назначайте динамические порты (`PORT=3001`, `3002`), иначе `EADDRINUSE`; (3) используйте отдельные SQLite/контейнеры или DB branching, чтобы агенты не гонялись за миграциями одной PostgreSQL. Ревью всегда проводите в **свежем контексте**.

---

### Почему MAS ломаются: таксономия MAST и законы масштабирования

- **MAST (Cemri et al., NeurIPS 2025, `arXiv:2503.13657`):** анализ трасс ChatDev, MetaGPT, Magentic-One и др. показал долю сбоев **`41%–86.7%`**. Все 14 режимов отказа уложились в 3 категории:

| Категория MAST | Доля сбоев | Характерные режимы | Бэкенд-смысл |
| :--- | :---: | :--- | :--- |
| **1. System Design / Spec** | ≈41.8–44.2% | Нарушение роли, повтор шагов (`FM-1.3`), потеря истории, нет stop-условия | Нет контрактов, TTL/`max_steps` и границ сервисов |
| **2. Inter-Agent Misalignment** | ≈32.3–36.9% | Сброс диалога, отказ уточнить (`≈6.8%`), derailment (`≈7.4%`) | Рассинхрон протокола и семантический дрифт |
| **3. Verification & Termination** | ≈21.3–23.5% | Ранний стоп (`≈6.2%`), нет проверки (`≈8.2%`), ложный успех (`≈9.1%`) | Self-report вместо детерминированного теста |

- **Законы масштабирования (Kim et al., 2025, `arXiv:2512.08296`):** 180+ конфигураций (расширено до 260) по 6 бенчмаркам и 3 семействам моделей:
  - **Finance-Agent (параллелизуемая):** централизованная координация дала **до `+80.9%`** (в тексте статьи приведены оценки `80.8–80.9%`) к single-agent baseline.
  - **BrowseComp-Plus (динамический поиск):** децентрализованная дала **`+9.2%`** против `+0.2%`.
  - **PlanCraft (последовательная с общим состоянием):** любая MAS **ухудшила** результат на **`-39% … -70%`**.
  - **Error Amplification:** независимые агенты усиливают ошибки в **`17.2×`**, централизованный оркестратор с проверкой — в **`4.4×`**.
  - **Порог насыщения `≈45%`:** если одиночный агент уже решает `>45%` задачи, добавление агентов даёт убывающую или отрицательную отдачу ($\beta = -0.408, p < 0.001$). Модель сложности предсказывает оптимальную топологию в **`87%`** случаев.

---

> [!NOTE]
> **Мостик к Части B: от топологии к надёжному рантайму**
> Знать, *сколько* агентов нужно — лишь половина дела. Как только вы запускаете хотя бы один многошаговый процесс в продакшене, всплывают инфраструктурные вопросы: *как типизировать и оптимизировать LLM-шаги, как переживать `503 Service Unavailable` на середине цепочки, как ставить паузу на подтверждение человеком и где смотреть трейсы?*
>
> В Части B мы разберём этот стек на едином сквозном учебном примере из CS329Z `lecture5.ipynb` — мини-сервис **`tinycal`**, который читает входящее письмо, извлекает дату/время/название события, подбирает эмодзи и записывает встречу в календарь (с отложенным напоминанием).

---

## Часть B. Оркестрация и durable execution

### Harness-ы и «налог на обёртку» (Harness Tax)

Стек CS329Z L5 лежит на **оси контроля**: прямой LLM API -> *Workflow / Compound AI* (**DSPy**, **LangGraph**) -> *Agent Harness* (**mini-SWE-agent**, **Pi**, **OpenHands**, **OpenClaw**). Поверх всего идут **Temporal** (durable execution) и **Observability** (OpenTelemetry + Langfuse / MLflow / LangSmith).

| Harness | Инструменты | История / Память | Особенность исполнения |
| :--- | :--- | :--- | :--- |
| **mini-SWE-agent** | Только `bash` | Линейный список | ≈100 строк Python; каждый шаг — stateless `subprocess.run` |
| **Pi** | `read`, `write`, `edit`, `bash` | Дерево сообщений | System prompt `<1 000` токенов; минимум встроенных сущностей |
| **OpenHands** | Терминал, редактор, браузер | Append-only event stream | Персистентный `tmux`; стоп после 4 повторов `action+obs` |
| **OpenClaw** | Каналы чата + cron | `AGENTS.md`, `MEMORY.md` | Gateway, heartbeat каждые 30 мин, ночная консолидация |

Исследование **HarnessTax** (`arena.ai`) сравнило одинаковые модели в разных обёртках на Terminal-Bench: качество различалось слабо (обычно `±2–5 п.п.`), а **цена расходилась в `1.5×–2.1×`** (для Haiku 4.5 в CS329Z L5: `Pi` — `47.8%` при `\$0.25`, `Codex` — `31.1%` при `\$0.21`, `Claude Code` — `41.1%` при `\$0.25`). Главный виновник — раздутые системные промпты и десятки лишних схем на каждом ходе.

### Четыре ортогональных слоя продакшен-стека

- **DSPy** — типизированные контракты (`Signature`) и автооптимизация промптов (`GEPA`) по датасету и метрике. *Демо из CS329Z L5:* `Gemma 3 12B` на `tinycal` выросла с **`55.0%` до `100.0%`** после оптимизации с рефлексией от `gpt-5.4-nano`. **Важная оговорка:** выборка составляла всего **`N = 20` писем** (`11/20 -> 20/20`) — это наглядная демонстрация механики оптимизатора, а не статистически значимый продакшен-бенчмарк.
- **LangGraph** — граф состояний (`StateGraph`) с условными рёбрами на обычном Python, checkpointer-ом (time-travel debugging) и паузой `interrupt()` для human-in-the-loop.
- **Temporal** — промышленный *durable execution*: разделяет детерминированный **Workflow** (без I/O) и неидемпотентные **Activities** (LLM, API, БД). При падении воркера или `503` Temporal повторяет только упавшую Activity и восстанавливает состояние через **event replay**, не вызывая повторно уже завершённые LLM-шаги. Внешние аппрувы приходят через **Signals**.
- **Observability (OpenTelemetry `gen_ai`)** — единая трассировка модели, токенов, стоимости и tool calls *как* со стороны `Activity Worker`, *так и* со стороны `Workflow Worker` в Langfuse / MLflow / LangSmith.

```mermaid
flowchart TD
    Client["Клиент / API"] -->|"start_workflow"| Server["Temporal Server (Event History + Queues)"]
    Server -->|"Workflow Task"| WWorker["Workflow Worker (детерминированный граф)"]
    WWorker -->|"Activity Task"| AWorker["Activity Worker (DSPy / LLM / Tools)"]
    AWorker -->|"Retry при 429 / 503"| LLM["LLM API / tinycal"]
    WWorker -.->|"Checkpoint / Timer"| Server
    WWorker -.->|"OTel gen_ai spans (workflow)"| Obs["Langfuse / MLflow / LangSmith"]
    AWorker -.->|"OTel gen_ai spans (activity)"| Obs
```

---

### Паттерны кода для `tinycal`: DSPy, LangGraph и Temporal

> [!NOTE]
> Ниже — **компактные иллюстративные паттерны** из `lecture5.ipynb` (CS329Z L5) для задачи **`tinycal`**. Вспомогательные хелперы (`EventDetails`, `pick_emoji_node`, `add_to_calendar_node`, `extract_cot`, `emoji_cot`, `add_to_calendar`, `dspy_llm`, `trainset`) опущены ради читаемости.

#### 1. DSPy: сигнатура и оптимизация инструкций (`GEPA`)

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
    wrong = [f"{k}: expected {getattr(gold, k)!r}, got {getattr(pred, k)!r}"
             for k, ok in checks.items() if not ok]
    feedback = "All fields correct." if not wrong else "Wrong -> " + "; ".join(wrong)
    return dspy.Prediction(score=score, feedback=feedback)


small_lm = dspy.LM("openrouter/google/gemma-3-12b-it", max_tokens=1024, temperature=0.0)
extract_small = dspy.Predict(ExtractEvent)
extract_small.set_lm(small_lm)

gepa = dspy.GEPA(metric=event_metric, max_metric_calls=100, reflection_lm=dspy_llm, num_threads=8)
extract_optimized = gepa.compile(extract_small, trainset=trainset)
```

#### 2. LangGraph: граф состояний с детерминированным ветвлением

```python
from typing import Literal, TypedDict
from langgraph.graph import END, START, StateGraph
from langgraph.checkpoint.memory import InMemorySaver


class CalendarState(TypedDict):
    email: str
    details: EventDetails | None
    emoji: str
    status: str


def extract_node(state: CalendarState):
    return {"details": extract_llm.invoke(state["email"])}


def route(state: CalendarState) -> Literal["pick_emoji", "__end__"]:
    d = state["details"]
    return "pick_emoji" if d and d.event_name and d.date and d.start else END


builder = StateGraph(CalendarState)
builder.add_node("extract", extract_node)
builder.add_node("pick_emoji", pick_emoji_node)
builder.add_node("add_to_calendar", add_to_calendar_node)
builder.add_edge(START, "extract")
builder.add_conditional_edges("extract", route)
builder.add_edge("pick_emoji", "add_to_calendar")
builder.add_edge("add_to_calendar", END)

# В проде вместо InMemorySaver -> PostgresSaver; для approve -> interrupt()
calendar_graph = builder.compile(checkpointer=InMemorySaver())
```

#### 3. Temporal: durable workflow с ретраями и таймером

```python
from datetime import timedelta
from temporalio import activity, workflow
from temporalio.common import RetryPolicy

RETRY = RetryPolicy(initial_interval=timedelta(seconds=1), maximum_attempts=5)


@activity.defn
def extract_event(email: str) -> dict | None:
    d = extract_cot(email=email)  # Переиспользуем DSPy-модуль внутри Activity
    if d.event_name is None or d.date is None or d.start is None:
        return None
    return {"title": d.event_name, "date": str(d.date),
            "start": str(d.start)[:5], "duration_minutes": d.duration_minutes}


@activity.defn(name="select_emoji")
def flaky_select_emoji(title: str) -> str:
    if activity.info().attempt < 3:
        raise RuntimeError("503 Service Unavailable")  # Temporal сам сделает retry
    return emoji_cot(event_name=title).emoji


@workflow.defn(sandboxed=False)  # ТОЛЬКО для демо! См. предупреждение ниже
class ReminderWorkflow:
    @workflow.run
    async def run(self, email: str, delay_seconds: int) -> str:
        details = await workflow.execute_activity(
            extract_event, email,
            start_to_close_timeout=timedelta(minutes=1), retry_policy=RETRY,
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

> [!WARNING]
> **Про `@workflow.defn(sandboxed=False)`:** в демо-ноутбуке песочница Temporal отключена, чтобы не конфликтовать с недетерминированными импортами (DSPy/Jupyter). **В продакшене всегда оставляйте песочницу включённой (дефолт).** Она перехватывает случайные `datetime.now()`, `random`, сетевые вызовы и мутацию глобального состояния внутри Workflow, которые иначе ломают детерминированный `event replay` после рестарта воркера. А операции записи вроде `add_to_calendar` дополнительно защищайте ключом идемпотентности.

---

## Подводные камни, trade-offs и режимы отказа

| Подход | Сильная сторона | Главный риск | Когда выбирать |
| :--- | :--- | :--- | :--- |
| **Минимальный harness** (`mini-SWE-agent`, `Pi`) | Нулевой harness tax, полный контроль | Нет персистентности, ретраев и HITL | CLI-агенты, R&D, прототипы |
| **DSPy** | Типизированные контракты + `GEPA` | Скрывает итоговый промпт — проверяйте `inspect_history()` | Классификация, extraction, RAG-цепочки с метрикой |
| **LangGraph** | Явный граф, checkpointer, `interrupt()` | Тяжёлые зависимости | Внутренние циклы с ветвлением и паузами на человека |
| **Temporal** | Настоящий durable execution, replay, таймеры | Требует строгого детерминизма Workflow и своей инфры | Долгоживущие фоновые агенты, платёжные/внешние side effects |

> [!TIP]
> Не выбирайте «DSPy *или* LangGraph *или* Temporal» — это **ортогональные слои**: DSPy строит и оптимизирует отдельные LLM-шаги, LangGraph/Python описывает граф переходов, а Temporal гарантирует выживаемость процесса в распределённой среде.

> [!WARNING]
> **Ловушка абстракций:** чем выше фреймворк, тем дальше вы от реального HTTP-запроса. Без трейсов (`inspect_history()`, Langfuse, OTel) вы не заметите, что субагент отправляет `30k` лишних схем на каждом ходе или застрял в повторе `FM-1.3`.

---

## Шпаргалка оркестрации: симптом / задача → выбор слоя → действие

| Задача или симптом | Что проверить | Действие |
| :--- | :--- | :--- |
| Последовательная задача проседает после добавления агентов | `single-agent baseline > 45%`? Зависимое состояние? | Вернитесь к одному агенту (`-39% … -70%` потерь у MAS на PlanCraft) |
| Нужно параллельно разобрать `3+` независимых сервиса | $\text{Tokens}_{\text{MAS}}$ vs `SAS`, `error amplification` | Выберите `Orchestrator-Worker` (`4.4×` vs `17.2×` усиления ошибок у роя) |
| Агенты дрейфуют от цели или зацикливаются (`FM-1.3`) | Доля сбоев MAST (`>40%` — ошибки спецификации) | Введите `Task Ledger` + `Progress Ledger`, жёсткий `max_steps` и детерминированный тест вместо self-report |
| Параллельные coding-агенты конфликтуют на диске/портах | Файлы, `.env`, порты, миграции БД | `git worktree` + `.worktreeinclude` + динамический `PORT` + отдельные БД; ревью в свежем контексте |
| Цена выросла в `1.5×–2.1×` при той же точности | `Harness Tax` — размер `system_prompt` и схем | Проверьте HTTP-трейс (`inspect_history()` / OTel `gen_ai`), обрежьте лишние схемы |
| Падение воркера дублирует LLM-шаги или side effects | Разделены ли Workflow и Activities? Песочница Temporal? | Вынесите I/O в Activities с `RetryPolicy` и ключом идемпотентности; оставьте sandbox включённым |

**Ортогональные слои продакшен-стека:** `DSPy` / `Pydantic` (контракты и оптимизация отдельных шагов) + `Python` / `LangGraph` (граф переходов и HITL) + `Temporal` (replay, таймеры, retries) + `OpenTelemetry gen_ai` (трассировка обоих типов воркеров).

---

## Первоисточники и что почитать дальше

- [Stanford CS329Z: Engineering AI Agents (Lecture 5 & Lecture 8)](https://cs329z.stanford.edu/) — лекции о фреймворках, harness-ах, Temporal и мультиагентных системах.
- [Cemri et al., «Why Do Multi-Agent LLM Systems Fail?» (MAST, NeurIPS 2025, arXiv:2503.13657)](https://arxiv.org/abs/2503.13657) — эмпирическая таксономия из 14 режимов отказа мультиагентных систем.
- [Kim et al., «Towards a Science of Scaling Agent Systems» (arXiv:2512.08296)](https://arxiv.org/abs/2512.08296) — законы масштабирования топологий на Finance-Agent, BrowseComp-Plus, PlanCraft и Workbench.
- [Fourney et al., «Magentic-One: A Generalist Multi-Agent System» (Microsoft Research, arXiv:2411.04468)](https://arxiv.org/abs/2411.04468) — архитектура Task Ledger и Progress Ledger.
- [Google Agent2Agent (A2A) Protocol Specification](https://a2a-protocol.org/) — стандарт Agent Card (`/.well-known/agent-card.json`) и жизненный цикл задач.
- [mini-SWE-agent (GitHub)](https://github.com/SWE-agent/mini-swe-agent) — минималистичный bash-harness на ≈100 строк Python.
- [OpenHands Software Agent SDK (arXiv:2511.03690)](https://arxiv.org/abs/2511.03690) — event-stream архитектура и модульный SDK V1.
- [HarnessTax: How Much Does the Harness Matter for Coding Agents? (Arena Blog)](https://arena.ai/blog/coding-agents-harness-tax) — сравнение стоимости и точности Pi, Codex и Claude Code на Terminal-Bench.
- [DSPy Documentation](https://dspy.ai/) — сигнатуры, модули, `ReAct`, `RLM` и оптимизаторы (`GEPA`).
- [LangGraph (GitHub)](https://github.com/langchain-ai/langgraph) — графы состояний, checkpointers и human-in-the-loop.
- [Temporal Platform Documentation](https://docs.temporal.io/) — durable execution, Workflows, Activities, Task Queues и Replay.
- [OpenTelemetry GenAI Semantic Conventions](https://opentelemetry.io/docs/specs/semconv/gen-ai/) и [Langfuse Documentation](https://langfuse.com/docs) — стандартизированная трассировка LLM и агентных циклов.
