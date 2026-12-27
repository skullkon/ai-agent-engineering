# Глава 10. Context Engineering и паттерны агентных систем

*Почему управление контекстом вытеснило «промпт-инжиниринг», как выбрать между ReAct, CodeAct, ReWOO и LLMCompiler, и как не сжечь бюджет на «Context Tax» в долгоживущих агентах.*

**Источники:** CS329Z Lecture 6 (Agent Design Patterns, Context Management, Pi Harness), CS146S 9-29-26 (Advanced Prompting, RePPIT, Spec-Driven Engineering), CS146S F25 W3A (AI IDE & AGENTS.md).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Проблема:** в многошаговых агентах сырые ответы инструментов (`≈84%` контекста) быстро вызывают *context rot* и квадратично раздувают счёт (*Context Tax*).
> - **Главная идея:** отделите неизменяемый журнал событий (*append-only Event Log*) от компактного рабочего окна (*projection*), сохраняя побайтово стабильный префикс ради `KV-cache`.
> - **Что вы разберёте:** как устроен `KV-cache` префикса, 5 паттернов рассуждения (`ReAct`, `Reflexion`, `CodeAct`, `ReWOO`, `LLMCompiler`), параллельные стратегии сжатия контекста и production-реализацию `ContextManager`.
> - **Ориентир на практике:** прежде чем строить сложную LLM-суммаризацию, включите пакетное *Observation Masking* — оно бесплатно снижает расходы вдвое.

> [!TIP]
> **Как работает `KV-cache` префикса (за 3 строки)**
> Во время чтения промпта (`prefill`) модель вычисляет и кэширует промежуточные векторы ключей и значений (*KV-cache*) для каждого токена префикса `0..N`.
> Провайдер переиспользует этот кэш между шагами агента со скидкой **≈90%** — *но только пока префикс совпадает побайтово*.
> Изменение **хотя бы одного байта на позиции `i`** инвалидирует кэш всего хвоста `i..N` и заставляет пересчитывать его с нуля.

---

## Почему контекстное окно — это дорогой L1-кэш, а не диск

В многошаговых агентах на 20–100 шагов системный промпт занимает крошечную долю входа. Качество и стоимость определяет **Context Engineering** — управление содержимым ограниченного, дорогого и *зашумляемого* рабочего буфера модели:

- **Контекстное окно — это L1-кэш, а не диск.** Несмотря на рекламный лимит «1 млн токенов», качество внимания падает с ростом длины (*context rot*, эффект потери «иголки в стоге сена»). По опыту CS146S, надёжная зона (*smart tokens*) обычно ограничивается первыми **≈250k–500k токенами**.
- **Стабильность префикса = Cache Hit Rate.** Пересортировка списка инструментов или тикающий timestamp в начале системного промпта обнуляют `KV-cache`.
- **Накопительный счёт (*Context Tax*).** LLM не хранит состояние между запросами, поэтому каждый ход заново отправляет всю историю. Раздувание окна вдвое удваивает стоимость *каждого следующего шага*.

В лекции CS329Z (Lecture 6) всё сводится к двум правилам:

1. **Focus the Context:** держите в окне только то, что нужно для *текущей* подзадачи; остальное — шум (*context bloat*).
2. **Preserve Continuity:** при очистке сохраняйте цели, ограничения, достигнутый прогресс и стабильность `KV-cache`.

Правила организации проектной навигации **`AGENTS.md` / `CLAUDE.md`** (команды сборки, инварианты архитектуры, запреты — ≈25 строк) и ленивых процедур **`SKILL.md`** (прогрессивное раскрытие по триггеру) разобраны в Главах 07, 09 и подробно в **Главе 17**. Отметим лишь один инженерный факт для IDE: современные AI-редакторы вроде Cursor синхронизируют семантический индекс кода через **деревья Меркла (Merkle trees)**, переиндексируя только изменённые файлы.

---

## Паттерны рассуждения и действия (Reasoning & Acting)

Выбор цикла управления напрямую определяет точность, число LLM round-trips и счёт за токены.

1. **ReAct (`Thought -> Action -> Observation`, Yao et al., 2023).** Базовый цикл, подробно разобранный в Главе 07. Плюс — максимальная гибкость (каждый шаг реагирует на живой ответ среды). Минус — строгая последовательность: на каждом шаге вся растущая история снова прогоняется через модель.
2. **Reflexion (Shinn et al., 2023) и CRITIC (2024).** «Вербальный RL»: после неудачи агент получает **внешний сигнал** (упавшие тесты, ошибка компилятора), формулирует краткий разбор и сохраняет его на следующую попытку. Важная оговорка (Huang et al., 2023): *самопроверка без внешнего верификатора часто ухудшает результат*.
3. **CodeAct (Wang et al., 2024, `arXiv:2402.01030`).** Вместо жёстких JSON tool calls модель пишет **исполняемый Python-код** (циклы, переменные, композиция функций). На API-Bank и $M^3\text{ToolEval}$ (17 LLM) это дало **до +20% к success rate** и меньше шагов. Плата — обязательная **изолированная песочница** (microVM / контейнер).
4. **ReWOO (Xu et al., 2023).** Отделяет планирование от исполнения: *Planner* за один вызов строит план с плейсхолдерами (`#E1 = Search[...]`, `#E2 = Lookup[#E1]`), *Worker* выполняет вызовы, *Solver* собирает ответ. На HotpotQA это дало **5× лучшую token efficiency** и **+4% точности** против ReAct.
5. **LLMCompiler (Kim et al., 2024, `arXiv:2312.04511`).** Развивает ReWOO: планировщик строит **DAG зависимостей**, а независимые вызовы запускаются **параллельно** (как `asyncio.gather`) с возможностью динамического перепланирования. Результат против ReAct: до **3.7× быстрее по latency**, **6.7× дешевле по токенам** и до **+9% точности**.

Сравните JSON-шаги и CodeAct на задаче из CS329Z L6 (*«в какой стране дешевле купить CodeAct1?»*):

```python
# ReAct (JSON tool calls): 4–8 LLM round-trips с промежуточными ответами в контексте
# {"name": "get_price", "args": {"model": "CodeAct1", "country": "USA"}} -> 999 USD ...

# CodeAct: 1 ход генерации Python + детерминированный расчёт в sandbox
countries = ["USA", "Japan", "Germany", "India"]
prices_usd = {c: to_usd(get_price("CodeAct1", c)) for c in countries}
best = min(prices_usd.items(), key=lambda kv: kv[1])
print(f"Best: {best[0]} ({best[1]:.2f} USD)")  # -> Best: Japan (904.00 USD)
```

Ниже — вертикальное сравнение потоков исполнения `ReAct` и `ReWOO / LLMCompiler`:

```mermaid
flowchart TB
    subgraph ReActLoop ["ReAct — последовательный цикл (дорогая история)"]
        direction TB
        T1["Thought 1"] --> A1["Action 1"] --> O1["Obs 1 (в контекст)"]
        O1 --> T2["Thought 2 (перечитывает весь лог)"] --> A2["Action 2"] --> O2["Obs 2 (в контекст)"]
    end

    subgraph DAGPattern ["ReWOO / LLMCompiler — план и параллельный DAG"]
        direction TB
        P["Planner (строит DAG один раз)"]
        P --> W1["Worker 1 (#E1)"]
        P --> W2["Worker 2 (#E2)"]
        W1 --> W3["Worker 3 (#E3 <- #E1, #E2)"]
        W2 --> W3
        W3 --> S["Solver (финальный ответ)"]
    end
```

### Сравнение паттернов рассуждения и действия

| Паттерн | Формат действия | Latency | Расход токенов | Нужен sandbox? | Когда применять в проде |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **ReAct** | JSON tool call (по 1 шагу) | Высокая (серийные RTT) | Высокий | Нет | Исследовательские задачи с неизвестным ветвлением |
| **Reflexion / CRITIC** | Генерация + внешний оракул | Высокая (ретраи) | Средний/высокий | Для кода/тестов | Есть чёткая проверка (тесты, компилятор, SQL-валидатор) |
| **CodeAct** | Python-скрипт | Низкая (меньше ходов) | Низкий/средний | **Да, обязательно** | Аналитика, склейка API, обработка массивов |
| **ReWOO** | Линейный план `#E1..#En` | Средняя | Очень низкий (**5×** экономии) | Нет | Предсказуемые multi-hop пайплайны |
| **LLMCompiler** | DAG + parallel calls | Минимальная (**3.7×** быстрее) | Очень низкий (**6.7×** экономии) | Нет | Независимые I/O-вызовы (через native parallel tool calls) |

---

## Параллельные стратегии управления контекстом

В реальных системах применяют не один линейный конвейер, а **комбинацию параллельных стратегий** поверх единого `append-only` журнала событий (таксономия CS329Z L6):

```mermaid
flowchart TD
    E["Persistent Event Log (append-only, источник истины)"]

    subgraph Parallel ["Три независимые стратегии снижения шума (можно комбинировать)"]
        direction LR
        M["Observation Masking (пакетное скрытие старых дампов)"]
        Off["Memory Offloading (выгрузка фактов в файлы / БД)"]
        Sub["Context Isolation (субагент возвращает только summary)"]
    end

    E --> M
    E --> Off
    E --> Sub

    M --> Guard{"Окно превысило порог сжатия?"}
    Off --> Guard
    Sub --> Guard

    Guard -- "Нет" --> Cache["Сборка промпта (стабильный KV-cache префикс)"]
    Guard -- "Да" --> Cmp["Compaction (сжатие хвоста, сохраняя is_pinned)"]
    Cmp --> Cache
```

### 1. Persistent Event Log (OpenHands)
Неизменяемый журнал всех событий — полный аналог **Event Sourcing / CQRS**. Вход для каждого LLM-вызова *реконструируется* чистой функцией `build_messages(events)`. Это даёт трассируемость, воспроизводимость багов и возможность менять политику сжатия задним числом.

### 2. Memory Offloading (MemGPT)
Промежуточные находки, схемы БД и чек-листы явно выносятся на диск или в БД (как вытеснение страниц из RAM на диск). После этого сырые чтения файлов можно безопасно убрать из окна.

### 3. Observation Masking и «Ловушка сложности» (`arXiv:2508.21433`)
В исследовании JetBrains Research и TU Munich (*The Complexity Trap*, 2025) измерили контекст SWE-agent: **сырые выводы инструментов занимают ≈84% всех токенов**.

Простое скользящее **observation masking** (замена старых ответов инструментов на заглушку `[masked output: 4 120 chars]`, оставляя рассуждения и вызовы) сравнивали с дорогой LLM-суммаризацией:

- masking **вдвое снижает стоимость инференса** относительно полного лога;
- на SWE-bench Verified **не уступает (а иногда обходит)** LLM-суммаризацию;
- **эффект удлинения траектории (*trajectory elongation*):** LLM-суммаризатор «сглаживает» острые ошибки и падения тестов, из-за чего агент теряет сигнал тупика и дольше блуждает.

### 4. Compaction и «Context Tax»
Когда даже с маскированием диалог разрастается, запускается **compaction** — сжатие старых ходов в структурированное резюме (цель, решения, изменённые файлы, ошибки, следующие шаги).

**Выбор порога компактизации:** единого числа нет — оно зависит от **нагрузки и экономики сессии**:

- По анализу трасс LangWatch (*The Context Tax*, 2026), для типичной длинной сессии с большим хвостом вызовов оптимум лежит в диапазоне **`250k–450k` токенов** (а *не* у потолка в 1M).
- В тяжёлых coding-харнесах с 1M-окном и высоким cache hit rate (например, упомянутый в Главе 07 Claude Code) порог иногда поднимают до **`≈500k → ≈150k`**, когда важнее не потерять сырые фрагменты кода, чем сэкономить пару центов на коротком хвосте.

*Пример расчёта хвоста из 25 и 50 шагов* при накопленных `500k` токенов (оценка в эквиваленте *full-input* токенов, цена cache-read = `0.1×` от full prefill, с учётом разового сброса кэша при маскировании/сжатии):

| Стратегия | Контекст на шаге | 25 шагов (full-input экв.) | 50 шагов (full-input экв.) |
| :--- | :--- | :--- | :--- |
| **Без кэша и без сжатия** | ≈500k | **12.50M** (`1.00x`) | **25.00M** (`1.00x`) |
| **Только Prompt Caching (100% hit)** | ≈500k | **1.25M** (1 промах = `+0.45M` сверху) | **2.50M** |
| **Observation Masking (≈50% среза)** | ≈250k | **0.85M** (`0.25M + 24×0.025M`) | **1.48M** (`0.25M + 49×0.025M`) |
| **Compaction до 60k на шаге 1** | ≈60k | **0.70M** (`0.50M + 0.06M + 24×0.006M`) | **0.85M** (`0.56M + 49×0.006M`) |

*(Иллюстрация без учёта output-токенов самого резюме — обычно 2–5k токенов.)*

### 5. Context Isolation через субагентов
Чтобы прочесать 40 файлов, запустите дочернего субагента в изолированном окне: он сожжёт свои 80k токенов, а родителю вернёт лишь **1–2k токенов чистого вывода**. Кэш родительской сессии при этом не ломается вообще.

---

## Кейс: минималистичный Pi Harness (`pi.dev`, CS329Z L6)

Open-source терминальный агент от Марио Цекнера (`badlogic`) доводит минимализм до предела:

- **Всего 4 инструмента:** `read`, `write`, `edit`, `bash`. Системный промпт — `< 1 000` токенов.
- **Чего нет в ядре:** встроенных субагентов, plan mode, to-do списков и confirmation popups («always on auto-mode»). Всё добавляется расширениями и `SKILL.md`.
- **Контекст:** event log -> проекция сообщений, встроенная compaction и **древовидная история сессии** (можно откатиться к любому узлу и пойти по альтернативной ветке).
- **Компромисс:** без confirmation popups Pi обязательно запускают в контейнере / VM / devcontainer.

> [!NOTE]
> **Сайдбар: RePPIT — spec-driven сброс контекста (подробно в Главе 17)**
> Для средних и крупных изменений (5–15 файлов) наивный *vibe coding* рассыпается. Фреймворк **RePPIT** (CS146S 9-29-26) делит работу на 5 фаз с файловыми артефактами:
> **R**esearch (как устроен код сейчас) -> **P**ropose (2 варианта с trade-offs; выбор человека) -> **P**lan (файлы, тесты, `Out-of-Scope`) -> **I**mplement (можно быстрой моделью) -> **T**est & Review.
>
> **Главное правило контекста:** после выбора варианта на фазе *Propose* **сбросьте сессию** — передайте дальше только research-док и *выбранный* план. Отвергнутый вариант не должен загрязнять внимание модели. (Для правок в 1 файл RePPIT не нужен; для 2–5 файлов достаточно `Plan Mode`.)

---

## Реализация ContextManager с пакетным маскированием и pinned-инвариантами

Ниже — production-ориентированный Python-модуль `ContextManager`. Три критичные детали по сравнению с наивными реализациями:

1. **`maybe_compact()` гарантированно сохраняет `is_pinned` сообщения** (выносит их в `pinned_events` и не теряет при сдвиге `compacted_up_to_idx`).
2. **Честный `tool_call_id` для `role="tool"`** (совместимость с wire-контрактами OpenAI / Anthropic).
3. **Пакетное маскирование (`mask_batch_size` + `masked_up_to_idx`)**, чтобы граница маскирования сдвигалась *пачками* и не ломала `KV-cache` на каждом одиночном ходе.

```python
from dataclasses import dataclass, field
from typing import Callable, Literal

Role = Literal["user", "assistant", "tool"]


@dataclass(frozen=True)
class Event:
    event_id: int
    role: Role
    content: str
    tool_name: str | None = None
    tool_call_id: str | None = None  # Обязателен для role == "tool" в API провайдеров
    is_error: bool = False
    is_pinned: bool = False          # Критичные факты/ограничения: не маскируются и не сжимаются

    def est_tokens(self) -> int:
        # Быстрая эвристика; в проде замените на токенизатор провайдера
        return max(1, len(self.content) // 4)


@dataclass
class ContextManager:
    system_prompt: str
    tool_schemas_tokens: int
    keep_recent_observations: int = 4        # Минимум свежих незамаскированных tool outputs
    mask_batch_size: int = 8                 # Сдвигаем границу маскирования пачками ради KV-cache!
    mask_threshold_chars: int = 600          # Короткие ответы не трогаем
    compaction_trigger_tokens: int = 280_000 # Порог (ориентир 250k–450k; тюнится под нагрузку)
    hard_limit_tokens: int = 380_000

    events: list[Event] = field(default_factory=list)
    pinned_events: list[Event] = field(default_factory=list)
    compacted_summary: str | None = None
    compacted_up_to_idx: int = 0
    masked_up_to_idx: int = 0                # Курсор пакетного маскирования (абсолютный индекс)

    def append(self, role: Role, content: str, **kwargs) -> Event:
        if role == "tool" and not kwargs.get("tool_call_id"):
            raise ValueError("role='tool' requires tool_call_id for API wire compatibility.")
        ev = Event(event_id=len(self.events), role=role, content=content, **kwargs)
        self.events.append(ev)  # строго append-only
        return ev

    def _mask_observation(self, ev: Event) -> str:
        # Для ошибок оставляем префикс traceback против trajectory elongation
        head = ev.content[:240].replace("\n", " ")
        if ev.is_error:
            return f"[masked error tool={ev.tool_name} chars={len(ev.content)} head='{head}...']"
        return f"[masked output tool={ev.tool_name} chars={len(ev.content)}; re-run if needed]"

    def _advance_mask_cursor(self) -> None:
        """Сдвигает masked_up_to_idx только целыми пачками по mask_batch_size tool-событий."""
        tool_abs_indices = [
            idx for idx in range(self.compacted_up_to_idx, len(self.events))
            if self.events[idx].role == "tool"
        ]
        maskable_count = max(0, len(tool_abs_indices) - self.keep_recent_observations)
        if maskable_count == 0:
            return
        # Округляем границу вниз до кратности mask_batch_size
        batch_count = (maskable_count // self.mask_batch_size) * self.mask_batch_size
        if batch_count > 0:
            new_cursor = tool_abs_indices[batch_count - 1] + 1
            if new_cursor > self.masked_up_to_idx:
                self.masked_up_to_idx = new_cursor

    def build_messages(self) -> tuple[list[dict], int]:
        """Строит проекцию: стабильный префикс + pinned + batch-masked хвост."""
        self._advance_mask_cursor()
        messages: list[dict] = [{"role": "system", "content": self.system_prompt}]
        total_tokens = len(self.system_prompt) // 4 + self.tool_schemas_tokens

        if self.compacted_summary:
            summary_msg = f"## Сжатая история предыдущих шагов\n{self.compacted_summary}"
            messages.append({"role": "user", "content": summary_msg})
            total_tokens += len(summary_msg) // 4

        if self.pinned_events:
            pinned_body = "\n".join(f"- [{e.role}] {e.content}" for e in self.pinned_events)
            pinned_msg = f"## Зафиксированные инварианты и требования\n{pinned_body}"
            messages.append({"role": "user", "content": pinned_msg})
            total_tokens += len(pinned_msg) // 4

        for idx in range(self.compacted_up_to_idx, len(self.events)):
            ev = self.events[idx]
            text = ev.content
            should_mask = (
                ev.role == "tool"
                and not ev.is_pinned
                and idx < self.masked_up_to_idx
                and len(text) > self.mask_threshold_chars
            )
            if should_mask:
                text = self._mask_observation(ev)

            msg: dict[str, str] = {"role": ev.role, "content": text}
            if ev.role == "tool" and ev.tool_call_id:
                msg["tool_call_id"] = ev.tool_call_id
            messages.append(msg)
            total_tokens += max(1, len(text) // 4)

        return messages, total_tokens

    def maybe_compact(self, summarize_fn: Callable[[str], str]) -> bool:
        """Сжимает старый хвост, гарантированно сохраняя is_pinned события дословно."""
        _, current_tokens = self.build_messages()
        if current_tokens < self.compaction_trigger_tokens:
            return False

        keep_tail = self.keep_recent_observations * 2
        cut_idx = max(self.compacted_up_to_idx, len(self.events) - keep_tail)
        if cut_idx <= self.compacted_up_to_idx:
            return False

        chunk = self.events[self.compacted_up_to_idx:cut_idx]
        # Сохраняем все pinned события из сжимаемого диапазона перед сдвигом курсора!
        for ev in chunk:
            if ev.is_pinned:
                self.pinned_events.append(ev)

        non_pinned = [e for e in chunk if not e.is_pinned]
        rendered = "\n".join(
            f"[{e.role}{':' + e.tool_name if e.tool_name else ''}] {e.content[:2000]}"
            for e in non_pinned
        )
        prev = f"Предыдущее резюме:\n{self.compacted_summary}\n\n" if self.compacted_summary else ""
        # Промпт суммаризатора обязан требовать раздел "What we tried and failed (DO NOT REPEAT)"
        self.compacted_summary = summarize_fn(prev + rendered)
        self.compacted_up_to_idx = cut_idx
        self.masked_up_to_idx = max(self.masked_up_to_idx, cut_idx)

        _, after_tokens = self.build_messages()
        if after_tokens > self.hard_limit_tokens:
            raise RuntimeError(
                f"Context overflow after compaction ({after_tokens} > {self.hard_limit_tokens}). "
                "Offload state to disk and start a fresh session."
            )
        return True
```

---

## Подводные камни, trade-offs и режимы отказа

| Стратегия | Плюсы | Минусы / риски | Влияние на KV-cache |
| :--- | :--- | :--- | :--- |
| **Сырой append-only** | Нулевые потери деталей | Взрыв цены (Context Tax) и context rot | Максимальный hit rate до переполнения |
| **Observation Masking** | Бесплатно, **≈50%** экономии, нет галлюцинаций | При нужде агент перечитает файл заново | При пакетном сдвиге — редкие контролируемые сбросы |
| **LLM Compaction** | Сжимает весь ранний диалог в 1–3k токенов | Потеря нюансов, просадка на 10–15 шагов | Однократный сброс кэша в момент сжатия |
| **Сброс через артефакт (RePPIT)** | Ноль шума и отвергнутых вариантов | Требует дисциплины шаблонов | Холодный, но минимальный префикс |
| **Context Isolation (субагенты)** | Родительский контекст кристально чист | Доп. старт воркера и риск потери деталей | Кэш родителя не ломается вообще |

> [!WARNING]
> **Тонкий баг KV-cache при скользящем маскировании:** сдвиг границы маскирования ровно на 1 сообщение на каждом ходе меняет префикс с позиции самого старого замаскированного ответа — и вы платите за повторный `prefill` всего хвоста. Всегда маскируйте **пачками** (`mask_batch_size`), как в коде выше.

> [!IMPORTANT]
> **Обязательный раздел при компактизации:** требуйте от суммаризатора блок *«What we tried and failed (DO NOT REPEAT)»*. Без него после сжатия агент заново наступает на те же грабли.

> [!NOTE]
> **Динамический timestamp — убийца кэша:** строка `Current time: 2026-12-26 19:50:12` в начале `system_prompt` даёт **0% cache hit rate**. Передавайте волатильные метаданные в хвосте последнего user-сообщения.

---

## Шпаргалка Context Engineering: симптом → причина / метрика → действие

| Симптом / задача | Что проверить | Действие |
| :--- | :--- | :--- |
| Cache hit rate упал почти до `0%` | Меняется ли начало `system_prompt` / порядок схем? | Вынесите timestamp и волатильные поля в хвост последнего user-сообщения; отсортируйте схемы детерминированно |
| Входной счёт растёт, `80%+` окна — дампы тулов | Доля `role="tool"` в токенах (`≈84%` в SWE-agent) | Включите пакетное `Observation Masking` (`mask_batch_size=8`), оставляя префикс `traceback` для ошибок |
| После сжатия агент повторяет старые тупики | Есть ли секция неудачных попыток в резюме? | Добавьте в промпт суммаризатора обязательный блок *«What we tried and failed (DO NOT REPEAT)»* и храните `is_pinned` отдельно |
| На шаге 15+ потерялись исходные требования | Сжатие съело ограничения пользователя | Проекция поверх `append-only` журнала; переносите `is_pinned` до сдвига `compacted_up_to_idx` |
| Нужно ускорить многошаговый I/O пайплайн | Число последовательных RTT vs независимых вызовов | Перейдите с `ReAct` на `ReWOO` (`5×` экономия) / `LLMCompiler` (`3.7×` быстрее, `6.7×` экономия) |
| После обсуждения 2 вариантов модель путает код | В окне остался отвергнутый план | Сбросьте сессию после выбора в *Propose* (`RePPIT`) и передайте только research + выбранный план |

**Границы применимости:** `CodeAct` запускают только в изолированной microVM/контейнере; самопроверка (`Reflexion`) без внешнего детерминированного верификатора (тесты, компилятор) часто ухудшает результат; `RePPIT` избыточен для правок в 1 файл.

---

## Первоисточники и что почитать дальше

- Yao et al. (2022), *ReAct: Synergizing Reasoning and Acting in Language Models* — [arXiv:2210.03629](https://arxiv.org/abs/2210.03629)
- Shinn et al. (2023), *Reflexion: Language Agents with Verbal Reinforcement Learning* — [arXiv:2303.11366](https://arxiv.org/abs/2303.11366)
- Huang et al. (2023), *Large Language Models Cannot Self-Correct Reasoning Yet* — [arXiv:2310.01798](https://arxiv.org/abs/2310.01798) и Gou et al. (2024), *CRITIC* — [arXiv:2305.11738](https://arxiv.org/abs/2305.11738)
- Wang et al. (2024), *Executable Code Actions Elicit Better LLM Agents (CodeAct)* — [arXiv:2402.01030](https://arxiv.org/abs/2402.01030)
- Xu et al. (2023), *ReWOO: Decoupling Reasoning from Observations* — [arXiv:2305.18323](https://arxiv.org/abs/2305.18323)
- Kim et al. (2024), *An LLM Compiler for Parallel Function Calling* — [arXiv:2312.04511](https://arxiv.org/abs/2312.04511)
- JetBrains Research & TUM (2025), *The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization* — [arXiv:2508.21433](https://arxiv.org/abs/2508.21433)
- Anthropic Engineering — [Building Effective Agents](https://www.anthropic.com/engineering/building-effective-agents) и [Effective Context Engineering for AI Agents](https://www.anthropic.com/engineering/effective-context-engineering-for-ai-agents)
- LangChain Blog — [Context Engineering for Agents](https://www.langchain.com/blog/context-engineering-for-agents)
- LangWatch (2026) — [The Context Tax: When to Compact Your Coding Agent](https://langwatch.ai/blog/the-context-tax-when-to-compact-your-coding-agent)
- OpenHands — [Event Stream Architecture](https://docs.openhands.dev/sdk/arch/events) и Packer et al. (2023), *MemGPT* — [arXiv:2310.08560](https://arxiv.org/abs/2310.08560)
- Pi Minimalist Harness — [pi.dev docs (tools)](https://pi.dev/docs/latest/cli#tools), [compaction](https://pi.dev/docs/latest/compaction) и OpenAI Codex — [`AGENTS.md`](https://github.com/openai/codex/blob/main/AGENTS.md)
