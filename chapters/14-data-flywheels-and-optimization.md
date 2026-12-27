# Глава 14. Data Flywheels и оптимизация агентов

*Как превращать продакшен-логи в измеримый рост качества: сбор и отбор траекторий (LIMA, SWE-smith), автоматическая оптимизация промптов (OPRO, MIPROv2, TextGrad, GEPA), обзор SFT/GRPO и дерево решений по ROI.*

**Источники:** CS329Z Lecture 09 (Optimization: MIPROv2, OPRO, TextGrad, GEPA, SFT, PPO, GRPO, Darwin Gödel Machine), Lecture 11 (What Data Do Agents Need?, Shankar 2024, SWE-rebench, Synatra, AgentTrek, SWE-smith, R2E-Gym), Lecture 12 (Data Selection & Quality, LIMI, Who Validates the Validators).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Проблема:** eval-метрики показывают, *где* агент падает, но не чинят его — а слепой тюнинг промптов или переход в fine-tuning сжигает бюджет.
> - **Первый шаг всегда бесплатный:** разбор 50–100 реальных трасс глазами (*error analysis*) и правка детерминированного кода дают максимальный ROI.
> - **Главный рычаг до обучения весов:** автоматические оптимизаторы промптов (`MIPROv2`, `TextGrad`, `GEPA`) улучшают агента за часы и десятки долларов.
> - **Что вы получите:** схему JSONL/OTel-трассы, Pareto-цикл в духе GEPA с однократной оценкой кандидатов и честное дерево решений «код → промпт → SFT → RL».

---

## Почему дашборд evals не чинит продакшен без Data Flywheel

Evals из Главы 13 — это телеметрия и дашборды (Prometheus + Grafana). Но сами графики не чинят продакшен. В классическом бэкенде путь простой: нашли медленный SQL в `pg_stat_statements` → открыли `EXPLAIN ANALYZE` → добавили индекс → проверили p95.

В агентной системе «медленный запрос» — это неудачная многошаговая **траектория (`trace`)**. Причин сбоя может быть сразу пять: размытый system prompt, слабый поиск (retrieval), лишний инструмент, ошибка формата tool call или потолок самой модели.

Чтобы не править наугад, строят **Data Flywheel (маховик данных)** — замкнутый конвейер, где каждый сбой в продакшене превращается в улучшение кода, промпта или датасета, а CI-гейт защищает от регрессий.

```mermaid
flowchart TD
    Prod["Продакшен-трафик"] --> Traces["Структурированные трассы (prompt, tools, diff, outcome)"]
    Traces --> Signals["Сигналы обратной связи (explicit и implicit)"]
    Signals --> Analysis["Анализ ошибок (ручной разбор и кластеризация)"]
    Analysis --> Curate["Отбор данных и пополнение eval-сьюта"]
    Curate --> Opt["Оптимизация (код -> промпты/GEPA -> SFT -> RL)"]
    Opt --> Gate{"CI-гейт (pass^k >= SLO)?"}
    Gate -->|"Да"| Prod
    Gate -->|"Нет"| Analysis
```

---

## Трассы, сигналы и ручной анализ ошибок (Error Analysis)

Шрея Шанкар (Shankar et al., 2024) формулирует жёсткое правило: **не пишите код оптимизатора, пока не прочитали глазами 50–100 реальных трасс**. В бэкенде никто не оптимизирует CPU до снятия flamegraph; в AI-инженерии траектория агента и есть ваш flamegraph.

### Что логировать в агентную трассу

Сырой переписки недостаточно. Структурированная трасса (JSONL или span в OpenTelemetry) должна фиксировать:

- **Версионирование запуска:** `trace_id`, версию `harness`, digest системного промпта и ID модели.
- **Каждый шаг агента:** цепочку `thought → tool_call(args) → tool_result`, латентность и стоимость шага.
- **Состояние среды:** снимок до/после (`git diff`, хэш БД, HTTP-код).
- **Сигналы обратной связи:** явные и неявные оценки пользователя или CI.

### Explicit против Implicit сигналов

| Тип сигнала | Примеры в продукте | Плюсы | Минусы и шум |
| :--- | :--- | :--- | :--- |
| **Explicit (явный)** | 👍/👎, рейтинг, принятый/отклонённый PR, тикет | Прямой голос пользователя | Низкий охват (`<2–5%` сессий), смещён к крайним эмоциям |
| **Implicit (неявный)** | Повторный запрос через 30 сек, ручная правка кода, отмена действия, проход CI | Почти `100%` охват трафика | Шумный (человек мог отвлечься), требует эвристик |

> [!TIP]
> **Самый ценный implicit-сигнал для coding-агентов — ручной `git diff` поверх патча.** Если агент написал 40 строк, а разработчик перед merge поправил 4 строки, вы бесплатно получили и точку отказа, и эталонный пример (`rejected → chosen`).

### Цикл Error Analysis (Open Coding → Clustering)

Перед запуском любого оптимизатора проведите ручную кластеризацию провалов (*open coding* — «открытое кодирование» без заранее заданных ярлыков):

1. **Соберите выборку:** 50–100 случайных неудачных трасс и 10–20 успешных для контроля.
2. **Опишите корневую причину одной фразой:** например, *«выдумал флаг CLI»*, *«не учёл пагинацию»*, *«забыл запустить тесты»*.
3. **Сгруппируйте в 5–8 категорий** и посчитайте частоту каждой.
4. **Автоматизируйте топ-2 категории:** сначала добавьте детерминированные проверки (JSON Schema, линтер, авто-ретрай) или новые eval-задачи — и лишь затем оптимизируйте промпт.

---

## Фильтрация трасс: почему сотни чистых примеров бьют тысячи шумных

Когда логов становится много, узким местом перестаёт быть *объём* — им становится **соотношение сигнал/шум**.

Классический результат **LIMA** (*Less Is More for Alignment*, Zhou et al., 2023) показал, что базовую модель можно выровнять под стиль и инструкции всего на **1 000 вылизанных примеров** без масштабного RLHF. Гипотеза *superficial alignment* утверждает: знания уже лежат в pre-training, а post-training задаёт лишь формат поведения.

В CS329Z Lecture 12 эта идея перенесена на агентов (**LIMI**): десятки-сотни чистых траекторий, проверенных человеком или верификатором, часто обходят тысячи зашумлённых логов, где агент метался в циклах и случайно угадал ответ.

Тот же принцип работает в оценке (**tinyBenchmarks**, Polo et al., 2024): вместо всех 14 000 вопросов MMLU можно статистически выбрать ~100 информативных вопросов и сэкономить `>99%` вычислений. В проде это превращается в **стратифицированный core eval-сьют**, покрывающий каждый класс ошибок из анализа.

**Три базовые эвристики фильтрации трасс (`Data Curation`):**

- **Удаляйте «случайные успехи»:** отбрасывайте трассы, где тест прошёл, но внутри были опасные команды или 25 повторов одной ошибки.
- **Балансируйте домены и сложность:** иначе агент выучит универсальный костыль (например, всегда начинать с `grep`).
- **Дедуплицируйте похожие задачи:** по AST-хэшу патча или эмбеддингам запроса, чтобы не переобучиться на частый шаблон.

---

## Три способа масштабировать траектории и проверяемые задачи

Живых размеченных трасс почти всегда мало, а ручной сбор дорог. В CS329Z Lecture 11 разобраны три стратегии масштабирования.

### 1. Добыча из веба (Mining + Replay)

Реальные артефакты (issues/PR, туториалы, видео) парсятся и воспроизводятся в живой среде:

- **SWE-rebench** (Badertdinov et al., 2026): полностью автоматический пайплайн добыл **21 336 верифицируемых задач** из **3 468 GitHub-репозиториев** (со сборкой окружения и проверкой тестов).
- **VideoAgentTrek** (Lu et al., 2025): модель обратной динамики (**inverse dynamics** — сравнивает два соседних кадра «до/после» и угадывает клик или клавишу) размечает **39K YouTube-туториалов**, давая **1.52M шагов взаимодействия**.

### 2. Синтез траекторий: Synatra против AgentTrek

Ключевой компромисс здесь — **цена против реализма среды** (`Instruction-first` оффлайн vs `Guided replay` в живом браузере):

| Характеристика | Synatra (оффлайн-синтез) | AgentTrek (живой replay) |
| :--- | :--- | :--- |
| **Исходные данные** | Статьи wikiHow и веб-страницы | How-to туториалы из RedPajama |
| **Как создаются шаги** | LLM пишет их оффлайн, **ничего не исполняя** | VLM-агент реально исполняет в браузере; судья отбирает успехи |
| **Наблюдения (observations)** | Синтетический текст (нет скриншотов) | Реальные скриншоты и accessibility trees |
| **Цена 1 траектории** | **`$0.031`** (~3% цены человека) | **`$0.55`** (~18× дороже) |

Альтернатива — подход *interaction-first* (**OS-Genesis**, **NNetNav**): агент сначала свободно исследует среду, а потом LLM задним числом (*hindsight labeling*) формулирует задачу, которую эта траектория решила.

### 3. Синтез проверяемых задач (Verifiable Tasks)

- **SWE-smith** (Yang et al., NeurIPS 2025): берёт **128 Python-репозиториев** с рабочими Docker-образами и тестами, намеренно **инжектирует баги**, ломающие существующие тесты, и генерирует текст issue. Результат — **50 000 верифицируемых задач** за **~20 часов ручной работы**.
- **R2E-Gym** (Jain et al., COLM 2025): превращает обычные коммиты в **8.1K исполняемых задач**, генерируя тесты и описание проблемы обратно из `git diff`.

> [!NOTE]
> Идея **SWE-smith** отлично переносится в приватный монорепозиторий: не ждите новых инцидентов — откатите или мутируйте реальные функции, убедитесь, что CI падает, и сгенерируйте тикет по `diff`.

---

## Автооптимизация промптов: OPRO, MIPROv2, TextGrad и GEPA

На уровне API веса закрытой модели недоступны, но вы управляете **инструкциями, few-shot примерами и топологией агента**. Автоматические оптимизаторы заменяют ручной подбор формулировок (CS329Z Lecture 09).

| Метод | Что оптимизирует | Как ищет решение | Обратная связь | Сильная сторона |
| :--- | :--- | :--- | :--- | :--- |
| **Bootstrapped Few-Shot** | Набор in-context примеров | Прогоняет train set и сохраняет успешные трассы как демонстрации | Бинарный грейдер | Дёшево, из коробки в DSPy |
| **OPRO** (Yang et al., 2023) | Текст системной инструкции | Кормит LLM-оптимизатору историю `(prompt, score)` | Скалярный скор | Без градиентов, прост в коде |
| **MIPROv2** (Opsahl-Ong et al., 2024) | **Инструкции + few-shot** во всех модулях | Bootstrap трасс → grounded-промпты → **байесовская оптимизация (TPE)** | Скалярная метрика (minibatch) | Промышленный стандарт в DSPy |
| **TextGrad** (Yuksekgonul et al., 2024) | Промпты и код внутри графа | **Текстовый backpropagation**: критика катится назад по узлам | Текстовая критика | Точно находит виноватый узел |
| **GEPA** (Agrawal et al., 2025/2026) | Промпты многошаговых агентов | Рефлексия по полным трассам + **Pareto-фронт** кандидатов | Трасса + текст ошибки | Высочайшая sample efficiency |

### Как устроен MIPROv2 (DSPy)

Трёхфазный цикл оптимизации составных пайплайнов:

1. **Bootstrapping Demonstrations:** программа прогоняется на обучающей выборке, для каждого модуля копятся наборы удачных трасс (`Demo Set 1..N`).
2. **Grounded Instruction Proposal:** LLM-генератор видит сводку по данным, код программы и успешные трассы, предлагая $N$ осмысленных инструкций.
3. **Байесовская оптимизация (TPE-суррогат):** вместо слепого перебора по сетке **TPE** (*Tree-structured Parzen Estimator*) строит вероятностную модель того, какие пары `(Instruction_i, Demo_Set_j)` чаще дают высокий скор на мини-батчах, и фокусируется на них.

### Как работают TextGrad и GEPA (и что такое Pareto-фронт)

- **TextGrad (аналогия с PR-ревью):** вместо числового градиента LLM пишет словесное замечание (как старший разработчик на ревью diff), которое передаётся назад к ответственному шагу цепочки и точечно правит его промпт.
- **GEPA (*Genetic Pareto Prompt Evolution*, `arXiv:2507.19457`):** обычный RL сжимает трассу из 20 шагов в одно число (`0` или `1`), теряя traceback и stderr. GEPA отдаёт **LLM-рефлектору** полный текст ошибки, чтобы та сделала адресную мутацию промпта.

Чтобы оптимизатор не скатывался в один узкий шаблон, GEPA хранит **Pareto-фронт** — множество кандидатов, среди которых нет «абсолютного лидера». *Например, промпт A блестяще пишет SQL-запросы, но путается в regex, а промпт B — наоборот; ни один не доминирует над другим, поэтому оба выживают на фронте.*

> [!TIP]
> **MIPROv2 vs GEPA vs TextGrad: что выбрать**
> - **MIPROv2 (DSPy):** берите, когда у вас **многомодульный пайплайн** (RAG → роутер → генератор) и дешёвый скалярный грейдер.
> - **GEPA:** берите для **многошаговых агентов с богатыми логами ошибок** (stderr, traceback, SQL-исключения, вердикт чек-листа) — даёт максимум прироста на минимуме запусков.
> - **TextGrad:** берите, когда нужно **точечно починить один сложный узел** (или фрагмент кода/промпта) внутри фиксированного графа вызовов, где легко написать текстовую критику.

---

## Когда пора менять веса: SFT, GRPO и дистилляция

Когда контекстная оптимизация упирается в потолок — либо длинные промпты и дорогая модель перестают укладываться в бюджет и латентность — переходят к изменению весов.

### 1. SFT (Supervised Fine-Tuning) на отобранных трассах

Самый предсказуемый шаг: берём 1 000–10 000 чистых успешных траекторий (часто от дорогой *teacher*-модели или из прода) и дообучаем быструю *student*-модель (7B–32B с LoRA). **Бэкенд-аналогия:** материализация горячего запроса — переносим дорогое рассуждение из длинного промпта прямо в веса компактной модели.

### 2. RL / RLVR (PPO и GRPO)

В задачах с **верифицируемой наградой** (компилятор, тесты, проверка БД — *RL with Verifiable Rewards*) модель сама генерирует группу попыток (*rollouts*), получает reward и сдвигает веса к успешным действиям. **GRPO** (*Group Relative Policy Optimization*) обходится без отдельной *critic/value*-модели, считая преимущество (*advantage*) внутри группы из $G$ ответов на один запрос:

$$A_i = \frac{r_i - \mathrm{mean}(r_1, \dots, r_G)}{\mathrm{std}(r_1, \dots, r_G) + \epsilon}$$

**Важный edge case GRPO (нулевой градиент):** если все $G$ попыток в группе получили одинаковую награду (все `0` — задача слишком сложна, или все `1` — слишком проста), дисперсия равна нулю, $A_i = 0$ и **модель ничему не учится**. Поэтому RLVR критически зависит от подбора задач «средней сложности» на границе возможностей модели.

### 3. On-policy Distillation

Гибрид SFT и RL: *student*-модель сама генерирует траекторию (попадая ровно в свои рабочие ошибки, в отличие от оффлайн-SFT), а сильный *teacher* оценивает вероятности токенов на этой же траектории и штрафует расхождение через KL-дивергенцию. Это резко ослабляет накопление ошибок (*compounding errors*) на длинном горизонте.

### Агенты как оптимизаторы (Darwin Gödel Machine)

На передовой R&D (CS329Z Lecture 09) coding-агенты начинают переписывать **собственный harness**. **Darwin Gödel Machine** (Zhang et al., 2025) хранит архив мутировавших версий агента и оставляет те правки исходного кода, которые поднимают скор на SWE-bench / Polyglot. Для прода это пока слишком шумно, но как инструмент ночных экспериментов уже работает.

---

## Реализация: JSONL-трасса и Pareto-цикл в духе GEPA

### Пример структурированной трассы (JSONL / OpenTelemetry span)

Именно такая запись кормит и ваш анализ ошибок, и рефлексивный шаг оптимизатора:

```json
{
  "trace_id": "tr_9f41c8e2",
  "harness_version": "agent-v2.4.1",
  "prompt_digest": "sha256:81ab3d...",
  "model": "gpt-4.1-mini",
  "task_id": "billing-refund-idempotency",
  "steps": [
    {"turn": 1, "tool": "sql_query", "args": {"q": "SELECT status FROM invoices WHERE id=42"}, "latency_ms": 18, "ok": true},
    {"turn": 2, "tool": "http_post", "args": {"path": "/v1/refunds", "invoice_id": 42}, "latency_ms": 140, "ok": false, "stderr": "400: Missing required header Idempotency-Key"}
  ],
  "env_diff": {"db_rows_changed": 0, "git_diff_lines": 0},
  "outcome": {"passed": false, "verifier_msg": "Expected refund row in DB, got 0 rows"},
  "signals": {"explicit": null, "implicit": "user_retried_within_30s"},
  "cost_usd": 0.014
}
```

### Python-каркас GEPA с однократной оценкой и диверсификацией фронта

Две инженерные детали, отличающие этот каркас от наивной реализации:
1. `reflective_prompt_step` сразу возвращает `(child, child_traces)` — без повторного вызова `evaluate_fn` для уже оценённого кандидата.
2. Выбор родителя ведётся разнообразно по Pareto-фронту (приоритет реже расширявшимся кандидатам с уникально решёнными задачами), чтобы фронт расширялся, а не застревал в одном локальном максимуме.

```python
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable


@dataclass
class TraceResult:
    task_id: str
    passed: bool
    error_feedback: str      # stderr, traceback или вердикт чек-листа — главный сигнал!
    trajectory_summary: str


@dataclass
class PromptCandidate:
    prompt: str
    scores_by_task: dict[str, bool]

    @property
    def mean_score(self) -> float:
        return sum(self.scores_by_task.values()) / max(len(self.scores_by_task), 1)


def is_pareto_dominated(candidate: PromptCandidate, population: list[PromptCandidate]) -> bool:
    """Кандидат доминирован, если другой не хуже ни на одной задаче и строго лучше хотя бы на одной."""
    for other in population:
        if other is candidate:
            continue
        all_geq = all(
            int(other.scores_by_task[t]) >= int(candidate.scores_by_task[t])
            for t in candidate.scores_by_task
        )
        any_gt = any(
            int(other.scores_by_task[t]) > int(candidate.scores_by_task[t])
            for t in candidate.scores_by_task
        )
        if all_geq and any_gt:
            return True
    return False


def select_diverse_parent(
    frontier: list[PromptCandidate],
    expand_counts: dict[str, int],
) -> PromptCandidate:
    """Выбирает родителя с Pareto-фронта с балансом исследования и качества.

    Вместо жадного max(mean_score) (который теряет сильных 'специалистов'),
    отдаём приоритет реже расширявшимся кандидатам с уникально решёнными задачами.
    """
    task_ids = next(iter(frontier)).scores_by_task.keys()
    # Сколько кандидатов на фронте решает каждую задачу (чем реже — тем ценнее)
    rarity = {
        t: max(sum(1 for c in frontier if c.scores_by_task.get(t, False)), 1)
        for t in task_ids
    }

    def priority(c: PromptCandidate) -> tuple[int, float, float]:
        uniqueness_score = sum(1.0 / rarity[t] for t, ok in c.scores_by_task.items() if ok)
        # Сначала наименее использованные родители, затем редкое покрытие, затем средний скор
        return (-expand_counts.get(c.prompt, 0), uniqueness_score, c.mean_score)

    return max(frontier, key=priority)


def reflective_prompt_step(
    current: PromptCandidate,
    traces: list[TraceResult],
    reflect_llm: Callable[[str], str],
    evaluate_fn: Callable[[str], tuple[dict[str, bool], list[TraceResult]]],
) -> tuple[PromptCandidate, list[TraceResult]]:
    """Один шаг рефлексивной мутации промпта (возвращает и скоры, и трассы за 1 прогон)."""
    failures = [t for t in traces if not t.passed][:5]
    if not failures:
        return current, traces

    diagnostics = "\n---\n".join(
        f"Task: {f.task_id}\nError: {f.error_feedback}\nSteps: {f.trajectory_summary}"
        for f in failures
    )
    meta_prompt = (
        "Ты оптимизируешь системный промпт агента.\n"
        f"Текущий промпт:\n{current.prompt}\n\n"
        f"Агент провалился на следующих задачах:\n{diagnostics}\n\n"
        "Предложи ОДНО точечное изменение промпта, устраняющее корневую причину ошибок "
        "без ухудшения общих правил. Верни только новый текст промпта."
    )
    mutated_prompt = reflect_llm(meta_prompt).strip()
    scores, child_traces = evaluate_fn(mutated_prompt)
    return PromptCandidate(prompt=mutated_prompt, scores_by_task=scores), child_traces


def run_gepa_style_loop(
    seed_prompt: str,
    iterations: int,
    reflect_llm: Callable[[str], str],
    evaluate_fn: Callable[[str], tuple[dict[str, bool], list[TraceResult]]],
) -> PromptCandidate:
    init_scores, init_traces = evaluate_fn(seed_prompt)
    frontier: list[PromptCandidate] = [PromptCandidate(seed_prompt, init_scores)]
    traces_cache: dict[str, list[TraceResult]] = {seed_prompt: init_traces}
    expand_counts: dict[str, int] = {seed_prompt: 0}

    for _ in range(iterations):
        parent = select_diverse_parent(frontier, expand_counts)
        expand_counts[parent.prompt] = expand_counts.get(parent.prompt, 0) + 1

        # Оценка выполняется ровно один раз внутри reflective_prompt_step!
        child, child_traces = reflective_prompt_step(
            parent, traces_cache[parent.prompt], reflect_llm, evaluate_fn
        )
        if child.prompt in traces_cache:
            continue

        frontier.append(child)
        frontier = [c for c in frontier if not is_pareto_dominated(c, frontier)]
        if child in frontier:
            traces_cache[child.prompt] = child_traces
            expand_counts[child.prompt] = 0

    return max(frontier, key=lambda c: c.mean_score)
```

---

## Дерево решений по ROI: код → промпт → SFT → RL

Самая дорогая ошибка — **полезть в SFT или RL там, где проблема решалась 2 часами чтения трасс и правкой инструмента**. Используйте это дерево решений:

```mermaid
flowchart TD
    Start["Низкий eval-скор или высокая цена"] --> Q1{"Разобрали 50–100 трасс глазами?"}
    Q1 -->|"Нет"| DoEA["Стоп: сначала ручной error analysis"]
    Q1 -->|"Да"| Q2{"Баг в инструменте, схеме или harness?"}
    Q2 -->|"Да"| FixCode["Чините код (максимальный ROI)"]
    Q2 -->|"Нет"| Q3{"Промпт и few-shot уже на потолке?"}
    Q3 -->|"Нет"| GEPA["MIPROv2 / GEPA (часы, 10–200 USD)"]
    Q3 -->|"Да"| Q4{"Нужно снизить цену или латентность?"}
    Q4 -->|"Да"| Q4b{"Есть 500–10K чистых трасс?"}
    Q4b -->|"Да"| SFT["LoRA / SFT дистилляция (дни, 200–5K USD)"]
    Q4b -->|"Нет"| Collect["Сначала соберите трассы (teacher / prod)"]
    Q4 -->|"Нет"| Q5{"Есть быстрый верификатор и большой бюджет?"}
    Q5 -->|"Да"| RL["RLVR / GRPO (недели, большой compute)"]
    Q5 -->|"Нет"| Upgrade["Пересмотрите workflow или дождитесь новой модели"]
```

| Подход | Порог данных | Бюджет / время | Когда оправдан в бэкенде | Главный риск |
| :--- | :--- | :--- | :--- | :--- |
| **Error Analysis + правки кода** | 50–100 трасс | Часы / `~$0` | Всегда шаг №1: схемы, ретраи, retrieval | Локальные костыли без regression eval |
| **MIPROv2 / GEPA** | 50–500 eval-задач | Часы–день / `$10–$200` | Многошаговые агенты, роутинг, поддержка | Переобучение промпта на малый train set |
| **LoRA / SFT дистилляция** | 500–10K чистых трасс | Дни / `$200–$5K` | Удешевление в 5–20×, снижение латентности | Зубрёжка стиля, падение на новых запросах |
| **RLVR / GRPO** | Тысячи задач + быстрый верификатор | Недели / `$5K–$100K+` | Свои coding/math/SQL-модели на кластере | Reward hacking, нулевой градиент, цена rollouts |

> [!WARNING]
> **Переобучение промптов (`Prompt Overfitting`):** оптимизаторы вроде MIPROv2 и GEPA настолько хорошо подгоняются под train-сет, что способны вставить в промпт абсурдные правила вроде *«если не угадаешь вид ириса, он вымрет»* (кейс из CS329Z Lecture 09). Всегда делите задачи на `train` / `val` / **замороженный `test` (holdout)** и меряйте итог только на `test`.

> [!IMPORTANT]
> **Закон Гудхарта в Data Flywheel:** прежде чем собирать 10 000 синтетических примеров, проверьте **валидатор**. Любой оптимизатор — промптовый (GEPA) или весовой (GRPO) — безжалостно взломает дыру в грейдере (*«когда мера становится целью, она перестаёт быть хорошей мерой»*).

---

## Шпаргалка оптимизации: симптом → причина → следующий шаг

| Симптом | Вероятная причина | Следующий шаг |
| :--- | :--- | :--- |
| Низкий скор, трассы ещё не читали | Слепая оптимизация вслепую | Разберите 50–100 неудачных трасс и сгруппируйте в 5–8 категорий |
| Ошибки формата tool call / пустой поиск | Баг инструмента, схемы или retry-логики | Почините код и harness (до любых промпт-оптимизаторов) |
| Многошаговый агент теряет детали stderr | Скалярный скор отбрасывает причину падения | Запустите `GEPA` с полным текстом ошибок и Pareto-фронтом |
| Многомодульный пайплайн (RAG → роутер) | Несогласованные инструкции и few-shot | Прогоните `MIPROv2` (DSPy) с `train` / `val` / frozen `test` |
| Нужна цена в 5–20× ниже при готовом качестве | Тяжёлая teacher-модель и длинные промпты | Дистиллируйте 500–10K чистых трасс через `LoRA`/`SFT` |
| Нулевой градиент при `GRPO` | Все $G$ попыток в группе получили `0` или `1` | Переберите сложность батча так, чтобы задача была на границе $p \approx 0.3\text{–}0.7$ |

**Первый шаг на 10 минут:** откройте 20 последних неудачных сессий из продакшена, добавьте поля `harness_version`, `prompt_digest` и `env_diff` в логгер — без них цикл улучшений не воспроизводим.

---

## Первоисточники и что почитать дальше

- [Shankar et al. — Who Validates the Validators? Aligning LLM-Assisted Evaluation of LLM Outputs with Human Preferences (2024)](https://arxiv.org/abs/2404.12272) — итеративный анализ ошибок и data flywheel.
- [LIMA: Less Is More for Alignment (Zhou et al., 2023)](https://arxiv.org/abs/2305.11206) — гипотеза superficial alignment и приоритет качества над объёмом.
- [SWE-smith: Scaling Data for Software Engineering Agents (Yang et al., NeurIPS 2025)](https://arxiv.org/abs/2504.21798) — синтез 50K верифицируемых задач из 128 репозиториев.
- [R2E-Gym: Procedural Environments and Hybrid Verifiers (Jain et al., COLM 2025)](https://arxiv.org/abs/2504.07164) — генерация исполняемых задач из обычных коммитов.
- [Synatra (Ou et al., NeurIPS 2024)](https://arxiv.org/abs/2409.15637) и [AgentTrek (Xu et al., ICLR 2025)](https://arxiv.org/abs/2412.09605) — сравнение оффлайн-синтеза и живого replay.
- [Optimizing Instructions and Demonstrations for Multi-Stage Language Model Programs / MIPROv2 (Opsahl-Ong et al., 2024)](https://arxiv.org/abs/2406.11695) — основа оптимизатора DSPy.
- [TextGrad: Automatic «Differentiation» via Text (Yuksekgonul et al., 2024)](https://arxiv.org/abs/2406.07496) — текстовый backpropagation.
- [GEPA: Reflective Prompt Evolution Can Outperform Reinforcement Learning (Agrawal et al., 2025)](https://arxiv.org/abs/2507.19457) — эволюция промптов с Pareto-фронтом.
- [Darwin Gödel Machine (Zhang et al., 2025)](https://arxiv.org/abs/2505.22954) — самомодифицирующиеся coding-агенты.
- [tinyBenchmarks (Polo et al., 2024)](https://arxiv.org/abs/2402.14992) — компактные репрезентативные eval-наборы.
