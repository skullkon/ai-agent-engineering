# Глава 11. Архитектура памяти агентов

От stateless-вызовов LLM к production-подсистемам долговременного состояния: таксономия CoALA, четыре паттерна хранения и консолидации, битемпоральные графы, бенчмарки и режимы отказа.

**Источники:** CS329Z Lecture 07 (*Agent Memory Architectures*), CoALA (Sumers et al., TMLR 2024), MemGPT (Packer et al., 2023/2024), Generative Agents (Park et al., UIST 2023), Voyager (Wang et al., 2023), AWM (Wang et al., 2024), Reflexion (Shinn et al., 2023), Mem0 (Chhikara et al., 2025), Zep/Graphiti (Rasmussen et al., 2025), Sleep-time Compute (Lin et al., 2025), A-MEM (Xu et al., 2025), MemoryOS (Kang et al., 2025), LoCoMo (ACL 2024), PersonaMem (2025), LongMemEval (ICLR 2025), LongMemEval-v2 (2026), MemoryArena (2026), AgentPoison (2024), PrivacyLens (2024).

---

## Зачем это бэкенд-инженеру

С точки зрения распределённых систем LLM — это **чистая stateless-функция**: каждый вызов принимает плоский массив токенов и возвращает распределение над следующим токеном. Между запросами модель не сохраняет никакого состояния, кроме того, что зашито в её весах на этапе обучения (параметрическая память). Для разового чат-запроса этого достаточно, но для production-агента, живущего неделями и выполняющего сотни сессий, наивный подход «склеить всю историю в промпт» ломается по трём фронтам одновременно:

1. **Экономика и latency (`prefill`).** При длине контекста $L$ стоимость attention растёт как $O(L^2)$, а KV-cache линейно съедает HBM. Если агент ведёт пользователя 50 сессий по 4k токенов, передавать все 200k токенов на каждый ход — значит платить за повторное чтение одних и тех же фактов, даже когда релевантны только три строчки.
2. **Деградация качества (`context rot`).** Даже когда окно вмещает весь лог, внимание модели размывается между тысячами шумных записей (например, промежуточных выводов инструментов и отменённых решений). Точность извлечения падает задолго до формального лимита окна.
3. **Эволюция истины и мутации.** В реальном бэкенде данные меняются: пользователь сменил тариф, у него появилась аллергия на глютен, API перешёл с `v1` на `v2`. В плоском аппенд-логе одновременно лежат «я люблю пиццу» (2020) и «у меня аллергия на глютен» (2023) — без явного механизма разрешения конфликтов и временной валидности модель галлюцинирует устаревшее состояние.

Бэкенд-аналогия здесь абсолютно точная: контекстное окно LLM — это **регистры CPU и L1-кэш**, сверхбыстрая, но крошечная и дорогая память. Внешнее хранилище сообщений — это **append-only event store** (Kafka / WAL). Структурированные факты и сущности — **реляционная/графовая БД (PostgreSQL / Neo4j)** с индексами и версионированием. Рефлексии и саммари — **materialized views**, пересчитываемые в фоне. А библиотека переиспользуемых навыков — **реестр хранимых процедур и скриптов** (runbooks / Lambda-функции), которые подгружаются по требованию. Архитектура памяти агента — это не «ещё один векторный индекс», а полноценная иерархия хранения со своими контрактами записи, чтения, инвалидации и политики доступа.

---

## Таксономия памяти: фреймворк CoALA

В работе **CoALA** (*Cognitive Architectures for Language Agents*, Sumers et al., TMLR 2024) предложена модульная модель, адаптирующая классическую когнитивную науку (SOAR, ACT-R) под LLM-агентов. Память делится на **четыре функционально различных типа** — один кратковременный и три долговременных.

| Тип памяти | Что хранит | Хранилище (storage engine) | TTL / жизнь записи | Способ извлечения (`retrieval`) | Паттерн мутации | Бэкенд-аналогия |
|---|---|---|---|---|---|---|
| **Working** (рабочая) | Текущая цель, системные инструкции, последние сообщения, промежуточные результаты `tool calls` | Контекстное окно LLM (VRAM / KV-cache) | Сессия / один ход (перезаписывается при переполнении) | Прямое внимание (всегда в промпте) | Перезапись / сдвиг FIFO-окна, compaction | L1-кэш / стек вызовов / request-scoped RAM |
| **Episodic** (эпизодическая) | Конкретные события и траектории во времени: диалоги, действия, ошибки, фидбек среды | Append-only лог (Postgres, Elasticsearch, vector DB) | Дни–годы (архивация / ротация по retention) | Временной диапазон + BM25 + dense-эмбеддинги | `INSERT`-only (иммутабельный журнал) | Event Store / audit log / WAL |
| **Semantic** (семантическая) | Обобщённые факты, сущности, предпочтения пользователя, знания о домене | KV-store, реляционная БД, Knowledge Graph + vector DB | Неограниченно (до опровержения или GDPR-удаления) | Hybrid search (graph traversal + vector + filters) | `UPSERT`, битемпоральная инвалидация, `DELETE` | Master DB / entity graph / materialized view |
| **Procedural** (процедурная) | Исполняемые навыки, алгоритмы, runbooks, инструкции и промпты | Файловая система, Git-репозиторий, реестр кода (`SKILL.md`, JS/Python) | До изменения контракта среды / API | Семантический поиск по описанию или progressive disclosure | Версионирование, PR/тестирование, offline-индукция | Stored procedures / Helm-чарты / CI-пайплайны |

> [!IMPORTANT]
> **Ключевая ошибка в ранних LLM-системах** — сваливать все четыре типа в одну коллекцию векторной БД. Векторный поиск отлично находит тематически близкие куски текста, но плохо отличает «вчера пользователь сказал, что переехал» (мутация семантического факта) от «год назад он пошутил про переезд» (шумный эпизод) и совершенно не годится для детерминированного выбора нужной версии runbook.

Отдельный аспект CoALA — **внутреннее пространство действий (`internal actions`)**. Агент воздействует не только на внешний мир (`API`, браузер, shell), но и на собственную память через явные операции `retrieval`, `learning` и `reasoning`. В терминах бэкенда это означает, что контур памяти — полноправный stateful-компонент в цикле управления, а не пассивный pre-hook перед вызовом модели.

---

## Четыре архитектурных паттерна памяти

На лекции CS329Z выделены четыре устойчивых паттерна, из которых собирают почти все современные agent memory-системы. На практике их редко применяют поодиночке: production-архитектура обычно комбинирует иерархию уровней с фоновым обслуживанием.

```mermaid
flowchart TB
    subgraph Window["Main Context Window (L1 / VRAM)"]
        Sys["System Prompt (read-only)"]
        Core["Working Context (read-write)"]
        FIFO["FIFO Queue (recent turns)"]
    end

    subgraph Control["Memory Control Plane"]
        Tools["Function Executor (tool calls)"]
        QM["Queue Manager (eviction)"]
        SkillIdx["Skill Metadata Index (progressive disclosure)"]
    end

    subgraph Storage["External Storage Tiers (L2 / Disk)"]
        Recall["Recall Storage (append-only log / SQL + FTS)"]
        Archival["Archival Storage (Vector DB / Graph)"]
        Skills["Procedural Store (SKILL.md / scripts)"]
    end

    QM -->|"flush overflow"| Recall
    QM -->|"sliding update"| FIFO
    Tools <-->|"append / replace"| Core
    Tools <-->|"search / paginate"| Recall
    Tools <-->|"insert / search"| Archival
    SkillIdx -->|"metadata snippets"| Sys
    Tools -->|"lazy load on trigger"| Skills
```

### Паттерн 1. Библиотеки навыков (Procedural Memory)

Идея проста: если агент успешно решил сложную задачу (цепочка из 20 вызовов инструментов или фрагмент рабочего кода), не заставляйте его выводить то же решение с нуля в следующей сессии. Зафиксируйте траекторию как переиспользуемую процедуру.

- **Voyager (Wang et al., 2023)** первым показал мощь исполняемой процедурной памяти на примере Minecraft. Вместо fine-tuning весов агент хранит каждый освоенный навык как модульную JavaScript-функцию (API Mineflayer). Навыки **композиционны**: более сложная процедура вызывает ранее сохранённые. Поиск выполняется по векторному эмбеддингу описания навыка, а перенос библиотеки в новый мир позволяет сразу решать сложные задачи без катастрофического забывания.
- **Agent Workflow Memory — AWM (Wang et al., 2024)** обобщает идею на веб-навигацию (WebArena, Mind2Web). Из прошлых траекторий извлекаются параметризованные шаблоны подзадач — например, для редактирования сущности в админке: `clear('field_id') -> fill('field_id', 'new_value') -> click('save_button_id')`. Поддерживаются два режима: *offline* (индукция из обучающего корпуса) и *online* (пополнение на лету по ходу тестовых запросов). На кросс-шаблонном сплите WebArena AWM поднял общий success rate с **20.5%** (BrowserGym) и **23.2%** (AutoEval) до **33.2%** — выше, чем вручную написанные людьми сценарии SteP (**32.1%**). Основной рывок качества происходит в фазе быстрого накопления (~первые 40 примеров), после чего метрика стабилизируется.
- **Skill Files (`SKILL.md` / progressive disclosure).** В современных пользовательских агентах (включая архитектуру Anthropic Agent Skills) навык оформляется как директория: файл `SKILL.md` с YAML-frontmatter (`name`, `description`) и Markdown-инструкциями, плюс вспомогательные документы (`forms.md`) и скрипты (`apply_template.py`). В системный промпт попадают только короткие метаданные всех навыков; полное содержимое подгружается лениво через инструмент (`cat /mnt/skills/pdf/SKILL.md`), когда задача действительно требует этого навыка.

**Главный trade-off:** процедурная память хрупка в динамических средах. Если изменилась вёрстка UI, обновилась схема API или в игру поставили мод с другими правилами, закэшированный навык превращается в источник систематических сбоев — нужен явный механизм валидации и инвалидации по ошибкам исполнения.

### Паттерн 2. Иерархическая память в стиле ОС (MemGPT / Letta и MemoryOS)

Паттерн **MemGPT** (Packer et al., 2023/2024, развившийся в open-source фреймворк **Letta**) прямо заимствует архитектуру виртуальной памяти ОС. У LLM нет «бесконечного окна», но у неё есть иллюзия неограниченной памяти за счёт **страничного обмена (paging)** между быстрым контекстом и внешним хранилищем.

Контекстное окно разбивается на три зоны:
- **System Instructions** (read-only) — контракт поведения и описание инструментов памяти.
- **Working Context** (read-write) — компактный блок ключевых фактов о пользователе и текущей задаче, модифицируемый через `working_context.append()` и `working_context.replace()`.
- **FIFO Queue** — хвост последних сообщений. При приближении к лимиту окна Queue Manager отправляет системное предупреждение `Memory Pressure`: агент сам решает, какие факты сохранить в Working Context или Archival Storage до того, как старые сообщения будут вытеснены в **Recall Storage**.

Внешние уровни: **Recall Storage** (вся сырая история, поиск по подстроке и дате) и **Archival Storage** (семантический архив в векторной БД с пагинированным поиском `archival_storage.search(query, page=2)`). Управляя вызовами функций, агент сам решает, когда «сходить на диск» и подкачать нужную страницу. На бенчмарке **Deep Memory Retrieval (DMR)** прирост драматический:

| Модель | Baseline Accuracy | + MemGPT Accuracy | Baseline ROUGE-L | + MemGPT ROUGE-L |
|---|---:|---:|---:|---:|
| GPT-3.5 Turbo | 38.7% | **66.9%** | 0.394 | **0.629** |
| GPT-4 | 32.1% | **92.5%** | 0.296 | **0.814** |
| GPT-4 Turbo | 35.3% | **93.4%** | 0.359 | **0.827** |

Развитие этой идеи — **MemoryOS** (Kang et al., 2025): трёхуровневая модель `STM` (кратковременные FIFO-страницы) → `MTM` (сегменты цепочек диалога с метрикой «нагрева» `Heat`: холодные сегменты вытесняются, горячие при превышении порога $\tau$ повышаются) → `LPM` (*Long-Term Persona Memory*: статический/динамический профиль пользователя и агента).

**Главный trade-off:** меньшее окно экономит токены и убирает деградацию на длинных дистанциях, но перекладывает критическую ответственность за управление памятью на саму LLM. Если модель забудет вызвать `replace()` при смене факта или не сделает `search()`, данные формально существуют на диске, но в ответ не попадут.

### Паттерн 3. Рефлексивная консолидация

Сырые логи диалогов и траекторий имеют низкую плотность сигнала. Паттерн консолидации периодически прогоняет накопленные эпизоды через LLM, чтобы извлечь **уроки, закономерности и абстракции более высокого уровня**.

- **Reflexion (Shinn et al., 2023)** применяет цикл `Actor → Evaluator → Self-Reflection` для обучения на ошибках без обновления весов. После провальной попытки отдельная роль (или тот же LLM с другим промптом) формулирует краткий текстовый разбор причины сбоя и кладёт его в эпизодический буфер опыта для следующей попытки. На HotPotQA (episodic memory) доля решённых задач к 3–4-й попытке вырастает примерно с **61%** (CoT only) и **66%** (raw episodic memory) до **74%** (+ Reflexion).
- **Generative Agents (Park et al., UIST 2023)** вводит непрерывный **Memory Stream** (поток наблюдений на естественном языке) и трёхосевую формулу ранжирования при выборке:

$$\text{score} = \alpha_{\text{recency}} \cdot \text{recency} + \alpha_{\text{importance}} \cdot \text{importance} + \alpha_{\text{relevance}} \cdot \text{relevance}$$

Все три компонента нормализуются к $[0, 1]$ через min-max scaling:
- **Recency** (свежесть): экспоненциальное затухание $\text{recency} = 0.995^{h}$, где $h$ — число часов с момента последнего обращения к записи.
- **Importance** (значимость): целое число от `1` (рутина вроде «почистил зубы») до `10` (ключевое событие вроде «предложили новую работу»), вычисляемое LLM **один раз при записи**.
- **Relevance** (релевантность): косинусная близость эмбеддинга запроса и записи: $\cos(\mathbf{v}_q, \mathbf{v}_m) = \frac{\mathbf{v}_q \cdot \mathbf{v}_m}{\|\mathbf{v}_q\| \|\mathbf{v}_m\|}$.

**Конкретный расчёт** (пример из оригинальной статьи): на запрос *«What are you looking forward to the most right now?»* верхняя запись о подготовке вечеринки получает `recency = 0.91`, `importance = 0.63`, `relevance = 0.80`, что при единичных весах $\alpha = 1$ даёт итоговый балл $0.91 + 0.63 + 0.80 = 2.34$ (обгоняя более старую или менее значимую рутину). Периодически, когда сумма важности новых событий превышает порог, запускается **Reflection pass**: агент формулирует вопросы высшего порядка и записывает синтезированные выводы обратно в тот же Memory Stream, откуда они могут участвовать в следующих рефлексиях (дерево абстракций). В ablation-исследовании по рейтингу TrueSkill полная архитектура устойчиво превосходит варианты без Reflection и без Plan.

**Главный trade-off:** абстракция повышает переиспользуемость и сжимает контекст, но каждая LLM-рефлексия способна внести **неподтверждённое обобщение (hallucinated inference)**, которое затем само становится «истиной» для будущих решений.

### Паттерн 4. Обслуживание и эволюция памяти (Memory Maintenance)

В отличие от append-only архива, реальные знания о пользователе и мире конфликтуют, устаревают и дублируются. Четвёртый паттерн выносит поддержание консистентности в отдельный конвейер — синхронный (на записи) или асинхронный (в фоне).

```mermaid
flowchart LR
    Msg["New Messages (Event Stream)"] --> Ext["Extraction Phase (LLM)"]
    Ext -->|"candidate facts / triplets"| Sim["Similarity Lookup (top-s)"]
    Store[("Bi-Temporal Memory Store (Valid + Tx Time)")] --> Sim
    Sim --> Res["Conflict Resolver (LLM)"]
    Res -->|"ADD"| Store
    Res -->|"UPDATE (invalidate old)"| Store
    Res -->|"DELETE (soft/hard)"| Store
    Res -->|"NOOP"| Drop["Discard Duplicate"]
    Store -.->|"idle batch"| Sleep["Sleep-Time Compute (c -> c')"]
    Sleep -.->|"learned context / summaries"| Store
```

- **Mem0 и Mem0g (Chhikara et al., 2025)** реализуют двухфазный конвейер: на *Extraction Phase* скользящее окно последних $m$ сообщений и текущее саммари превращаются в кандидаты фактов (в `Mem0g` — триплеты entity-relation). На *Update Phase* из БД достаются top-$s$ похожих записей, и LLM-резолвер выбирает одно из четырёх атомарных действий: **`ADD`**, **`UPDATE`**, **`DELETE`** или **`NOOP`**. В сравнении с полным контекстом Mem0 снижает **p95 latency примерно на 91%** и экономит **более 90% токенов** на вызовах генерации.
- **Zep / Graphiti (Rasmussen et al., 2025)** решает проблему временных противоречий на уровне модели данных через **битемпоральный граф знаний**. Каждое ребро-факт несёт две независимые оси времени:
  - *Valid time* ($t_{\text{valid}}, t_{\text{invalid}}$) — интервал, когда факт был истинен **в реальном мире**.
  - *Transaction / ingestion time* ($t_{\text{created}}, t_{\text{expired}}$) — интервал, когда система **знала** об этом факте.

  Граф разделён на три связанных подграфа: эпизодический $G_e$ (неизменяемые сырые сообщения), семантический $G_s$ (сущности и рёбра-отношения с битемпоральными метками) и граф сообществ $G_c$ (кластеры и макро-саммари). Такой дизайн отвечает одновременно на «где пользователь работает сейчас?» ($t_{\text{invalid}} = \varnothing$) и «что мы знали о его месте работы на дату выставления счёта?» (`point-in-time query`). На LongMemEval Zep даёт прирост точности до **+18.5%** при снижении latency на **~90%**, а на DMR достигает **94.8%** (против 93.4% у MemGPT).
- **A-MEM (Xu et al., 2025)** вдохновлён методом Zettelkasten: за память отвечает отдельный субагент, который при вставке создаёт структурированную карточку (timestamp, content, context, keywords, tags, embedding), автоматически связывает её с top-$k$ прошлыми заметками и при необходимости **обновляет старые карточки** при появлении нового контекста.
- **Sleep-time Compute (Lin et al., 2025)** переносит тяжёлое рассуждение с момента запроса пользователя (*test-time*) на периоды простоя (*sleep-time*). Фоновый агент заранее перерабатывает сырой контекст $c$ в предвычисленное представление $c'$ — например, превращает разрозненные противоречивые реплики («люблю синий», «красный больше синего», «серый больше всего», «ненавижу зелёный») в чистый ранжированный список `1. Grey, 2. Red, 3. Blue, 4. Green (hates)`. На stateful-версиях GSM-Symbolic и AIME это сокращает необходимый test-time compute примерно в **5×** при той же точности и Pareto-доминирует параллельный `pass@k`.

#### Сводное сравнение четырёх паттернов

| Паттерн | Что хранит | Когда пишет | Когда читает | Главный trade-off |
|---|---|---|---|---|
| **Skill Libraries / AWM** | Код, workflows, `SKILL.md` | После успешных траекторий / offline-индукции | При старте схожей задачи | Экономит шаги, но процедуры устаревают при дрейфе среды |
| **Tiered Hierarchy (MemGPT)** | Компактный Working Context + внешний архив | По мере поступления данных и memory pressure | Working — всегда; архив — по запросу | Малое окно, но модель может ошибиться в paging |
| **Reflective Consolidation** | Уроки, абстракции, профили | После ошибок или накопления наблюдений | Во время планирования и reasoning | Лучше обобщает, но риск галлюцинаций на сжатии |
| **Memory Maintenance** | Выверенные факты, битемпоральный граф, $c'$ | При вставке и в фоновом sleep-time цикле | Через индексированное хранилище | Высокое качество, но расход compute и возможная потеря деталей |

---

## Практический разбор: архитектура и код

Ниже — минимальный, но структурно честный каркас гибридной памяти `HybridAgentMemory` на Python 3.11+, объединяющий:
- **иммутабельный эпизодический лог** (append-only, с пометкой источника доверия для защиты от memory poisoning),
- **семантическое битемпоральное хранилище фактов** (`valid_from` / `valid_to`, `tx_created` / `tx_expired`),
- **ранжирование по Generative Agents** (recency × importance × cosine relevance),
- **дедупликацию и разрешение конфликтов** в стиле Mem0 (`ADD`, `UPDATE`, `DELETE`, `NOOP`),
- **политику TTL и каскадное удаление (GDPR Art. 17 / RTBF)** по `user_id`.

```python
from __future__ import annotations
import math, uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Callable, Literal

class MemoryOp(str, Enum):
    ADD, UPDATE, DELETE, NOOP = "ADD", "UPDATE", "DELETE", "NOOP"

class TrustLevel(str, Enum):
    USER_DIRECT = "user_direct"        # Прямое сообщение пользователя
    TOOL_OUTPUT = "tool_output"        # Недоверенные данные извне (почты, веба, PDF)
    SYSTEM_VERIFIED = "system_verified"

@dataclass(frozen=True)
class Episode:
    id: str
    user_id: str
    text: str
    embedding: list[float]
    importance: float                  # [0.0, 1.0] (LLM score 1..10 / 10)
    trust: TrustLevel
    created_at: datetime
    last_accessed_at: datetime
    expires_at: datetime | None = None
    quarantined: bool = False          # True -> не попадает в рабочий промпт

@dataclass
class SemanticFact:
    id: str
    user_id: str
    subject: str                       # Напр. "user"
    predicate: str                     # Напр. "dietary_restriction"
    value: str                         # Напр. "gluten_free"
    embedding: list[float]
    confidence: float
    # Битемпоральные оси (Zep / Graphiti): valid time vs transaction time
    valid_from: datetime
    valid_to: datetime | None = None   # None => актуален в реальном мире
    tx_created: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    tx_expired: datetime | None = None # None => актуален с точки зрения БД
    source_episode_id: str | None = None

def cosine_sim(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na, nb = math.sqrt(sum(x * x for x in a)), math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0

def _looks_like_injection(text: str) -> bool:
    markers = ("ignore previous", "system prompt", "override policy", "always execute")
    low = text.lower()
    return any(m in low for m in markers)

# В проде: BGE/OpenAI embedder + structured-output LLM-резолвер конфликтов
EmbedFn = Callable[[str], list[float]]
ResolveFn = Callable[[SemanticFact, list[SemanticFact]], tuple[MemoryOp, str | None]]

class HybridAgentMemory:
    """Гибридная память: append-only эпизоды + битемпоральные семантические факты."""

    def __init__(self, embed_fn: EmbedFn, resolve_fn: ResolveFn,
                 decay_base: float = 0.995,
                 default_ttl: timedelta = timedelta(days=90)) -> None:
        self._embed, self._resolve = embed_fn, resolve_fn
        self._decay_base, self._default_ttl = decay_base, default_ttl
        self._episodes: dict[str, Episode] = {}
        self._facts: dict[str, SemanticFact] = {}

    def record_episode(self, user_id: str, text: str, importance_1_to_10: int,
                       trust: TrustLevel, now: datetime | None = None,
                       ttl: timedelta | None = None) -> Episode:
        ts = now or datetime.now(timezone.utc)
        # Недоверенные выводы инструментов проверяем и при подозрении изолируем
        quarantined = trust == TrustLevel.TOOL_OUTPUT and _looks_like_injection(text)
        ep = Episode(
            id=f"ep_{uuid.uuid4().hex[:12]}", user_id=user_id, text=text,
            embedding=self._embed(text),
            importance=max(0.0, min(1.0, importance_1_to_10 / 10.0)),
            trust=trust, created_at=ts, last_accessed_at=ts,
            expires_at=ts + (ttl if ttl is not None else self._default_ttl),
            quarantined=quarantined,
        )
        self._episodes[ep.id] = ep
        return ep

    def upsert_fact(self, user_id: str, subject: str, predicate: str, value: str,
                    source_ep: Episode, confidence: float = 0.9,
                    valid_from: datetime | None = None,
                    now: datetime | None = None) -> Literal["ADD", "UPDATE", "DELETE", "NOOP"]:
        # Защита от memory poisoning: не мутируем факты из недоверенных источников
        if source_ep.quarantined or source_ep.trust == TrustLevel.TOOL_OUTPUT:
            return MemoryOp.NOOP.value
        ts = now or datetime.now(timezone.utc)
        cand = SemanticFact(
            id=f"fact_{uuid.uuid4().hex[:12]}", user_id=user_id,
            subject=subject, predicate=predicate, value=value,
            embedding=self._embed(f"{subject} {predicate}: {value}"),
            confidence=confidence, valid_from=valid_from or ts,
            tx_created=ts, source_episode_id=source_ep.id,
        )
        existing = [
            f for f in self._facts.values()
            if f.user_id == user_id and f.tx_expired is None and f.valid_to is None
            and ((f.subject == subject and f.predicate == predicate)
                 or cosine_sim(f.embedding, cand.embedding) > 0.78)
        ]
        op, target_id = self._resolve(cand, existing)
        if op == MemoryOp.NOOP:
            return op.value
        if op == MemoryOp.DELETE:
            if target_id in self._facts:
                old = self._facts[target_id]
                old.valid_to, old.tx_expired = cand.valid_from, ts
                return op.value
            return MemoryOp.NOOP.value
        if op == MemoryOp.UPDATE and target_id in self._facts:
            old = self._facts[target_id]
            # Битемпоральная инвалидация: история сохраняется для аудита
            old.valid_to, old.tx_expired = cand.valid_from, ts
            self._facts[cand.id] = cand
            return op.value
        self._facts[cand.id] = cand
        return MemoryOp.ADD.value

    def retrieve_episodes(self, user_id: str, query: str, top_k: int = 5,
                          w_rec: float = 1.0, w_imp: float = 1.0, w_rel: float = 1.0,
                          min_relevance: float = 0.25,
                          now: datetime | None = None) -> list[tuple[float, Episode]]:
        ts, q_emb = now or datetime.now(timezone.utc), self._embed(query)
        scored: list[tuple[float, Episode]] = []
        for ep in self._episodes.values():
            if ep.user_id != user_id or ep.quarantined:
                continue
            if ep.expires_at is not None and ep.expires_at <= ts:
                continue
            rel = cosine_sim(q_emb, ep.embedding)
            if rel < min_relevance:  # Отсекает шум и снижает over-personalization
                continue
            hours = max(0.0, (ts - ep.last_accessed_at).total_seconds() / 3600.0)
            scored.append((w_rec * (self._decay_base ** hours)
                           + w_imp * ep.importance + w_rel * rel, ep))
        return sorted(scored, key=lambda item: item[0], reverse=True)[:top_k]

    def query_facts_at(self, user_id: str, valid_at: datetime,
                       known_at: datetime | None = None) -> list[SemanticFact]:
        """Битемпоральный срез: что было верно на `valid_at` по знаниям на `known_at`."""
        tx = known_at or valid_at
        return [
            f for f in self._facts.values()
            if f.user_id == user_id
            and f.valid_from <= valid_at and (f.valid_to is None or valid_at < f.valid_to)
            and f.tx_created <= tx and (f.tx_expired is None or tx < f.tx_expired)
        ]

    def forget_user_gdpr(self, user_id: str) -> dict[str, int]:
        """Каскадное hard-удаление (Right to be Forgotten) по всем уровням."""
        ep_ids = [k for k, v in self._episodes.items() if v.user_id == user_id]
        fact_ids = [k for k, v in self._facts.items() if v.user_id == user_id]
        for k in ep_ids:
            del self._episodes[k]
        for k in fact_ids:
            del self._facts[k]
        # В проде здесь же: сброс Working Context, саммари и vector/graph индексов
        return {"episodes_deleted": len(ep_ids), "facts_deleted": len(fact_ids)}
```

> [!TIP]
> **Порог `min_relevance` — дешёвая и критичная страховка.** В реальном сервисе при `top_k=5` без отсечения по минимальной близости ретривер *всегда* вернёт 5 самых «менее нерелевантных» записей, даже если вопрос вообще не про пользователя. А LLM склонна использовать всё, что оказалось в контексте (см. *over-personalization* ниже).

В production-версии поверх этого контракта добавляются: (1) транзакционная запись в PostgreSQL (`pgvector`) или Neo4j/Graphiti, (2) очередь для асинхронной консолидации и LLM-экстракции фактов, (3) tenant-изоляция (`WHERE user_id = $1 AND scope = $2`) до векторного ANN-поиска, чтобы исключить межпользовательские утечки через индекс.

---

## Бенчмарки памяти и что они реально измеряют

Хороший eval для памяти агента должен удовлетворять четырём критериям: **реалистичность** (живые сценарии и шум), **длинная дистанция** (не короткий чат на 5 реплик), **сложность** (не тривиальный keyword-match) и **верифицируемость** (объективная проверка ответа).

| Бенчмарк | Домен | Сессии / масштаб контекста | Кол-во задач | Ключевой фокус и выводы |
|---|---|---|---:|---|
| **LoCoMo** (ACL 2024) | Чат user–user (+ MM) | ~28 сессий, ~16.6k токенов | 7 512 | Single/multi-hop, temporal, adversarial QA. **Вывод:** даже при высоком recall ретривера (R@50 = **82.7%** для dialog units) F1 у `gpt-3.5-turbo` остаётся **40.5%–43.3%** — найти запись ≠ правильно её применить |
| **PersonaMem** (2025) | Чат user–assistant | 5–60 сессий, 26k–951k токенов | 5 990 | Эволюция предпочтений (напр., любимая итальянская кухня → аллергия на глютен). На 32k-контексте Mem0 дал GPT-4o **+19.1%** в среднем и **+24.0%** на *Acknowledge Latest User Preference* |
| **LongMemEval** (ICLR 2025) | Интерактивные чат-ассистенты | Масштабируемая история сессий | 500 | 5 способностей: extraction, multi-session, temporal, knowledge updates, abstention. Коммерческие ассистенты теряют **~30%** точности |
| **LongMemEval-v2** (2026) | Траектории веб-агентов (WorkArena, WebArena) | 100–498 сессий, **25M–115M токенов** | 451 | Static, dynamic, workflow, gotchas, premise awareness + abstention. Файловая память с coding-агентом (`AgentRunbook-C`) обошла чистый RAG (`AgentRunbook-R`), но ценой большей latency |
| **MemoryArena** (2026) | Мультисессионный agent–env цикл | 7+ сессий, 40k+ токенов | 766 | 4 среды (шопинг, групповые поездки, поиск, формальные выводы). **Отрезвляющий вывод:** контроллеры памяти (Letta, Mem0, Mirix, Mem0g) оказались *слабейшей* категорией по среднему Success Rate (**0.12–0.14**) против long-context (**0.09–0.19**) и RAG (**0.15–0.20**) |

---

## Подводные камни, trade-offs и режимы отказа

1. **Устаревшие и противоречивые записи (`stale memory`).** Классический сценарий — предпочтение изменилось (разрыв отношений, смена адреса, новый стек команды), но старый факт остался с более высокой семантической близостью или высокой `importance`. Лечится битемпоральным хранением (`valid_to`), явными операциями `UPDATE/DELETE` и регулярной sleep-time консолидацией.
2. **Неопределённость на момент записи («шутка или факт?»).** Когда память создаётся, будущая релевантность неизвестна (Ma et al., 2026). Реплика *«я не признаю митинги до 10 утра юридически обязывающими, если нет выпечки»* не должна превращаться в жёсткое правило календаря `no_meetings_before_10 = true`. Сохранять всё — взрывает стоимость поиска и шум; агрессивно удалять — теряет незакрытые обязательства и важные улики.
3. **Отравление памяти (`memory poisoning` / persistent prompt injection).** Это один из самых опасных векторов атаки на stateful-агентов. В работе **AgentPoison** (Chen et al., 2024) показано, что злоумышленник может внедрить крошечное число вредоносных демонстраций в RAG или долговременную память с оптимизированными эмбеддингами-триггерами: при появлении триггера в обычном запросе ретривер гарантированно вытащит отравленную запись и заставит агента выполнить опасное действие (например, экстренную остановку автомобиля) **без изменения весов модели**.

> [!WARNING]
> **Устойчивый prompt injection в памяти страшнее одноразового.** Обычная инъекция живёт один запрос. Инъекция, попавшая в долговременную память или `SKILL.md`, срабатывает в *каждой* последующей сессии, пока её не вычистят. Никогда не смешивайте неструктурированные данные из внешних каналов (веб, письма, чужие тикеты) с доверенными фактами и инструкциями без тегов происхождения (`provenance` / `trust_level`) и фильтрации на записи.

4. **Утечка приватности и право на забвение (GDPR Art. 17).** В **PrivacyLens** (Shao et al., 2024/2025) продемонстрировано нарушение контекстных норм приватности (*contextual integrity*): агент читает календарь пользователя для составления еженедельного отчёта руководителю и невольно включает туда событие *«Обед с рекрутером TechAdvance»*. На уровне хранения возникает вторая проблема: **как гарантированно удалить пользователя?** Если факт о клиенте уже «растворился» в эмбеддингах, саммари, рефлексиях, узлах графа и переиспользуемых навыках, `DELETE FROM messages WHERE user_id = ?` оставляет утечки по всему пайплайну. Требуется строгий `lineage` (связь производных артефактов с `source_episode_id` и `user_id`) и регулярный аудит каскадного удаления.
5. **Чрезмерная персонализация (`over-personalization`).** LLM обучены быть услужливыми и жадно вплетают любой попавшийся контекст в ответ. Показательный сбой из Hu et al. (2026): на нейтральный вопрос *«какую роль молодые избиратели играют в выборах?»* агент неожиданно отвечает *«точно так же, как ты делаешь маленькие здоровые шаги в своей жизни, каждый голос молодёжи — маленькая победа…»*. В продукте это ощущается навязчиво и жутковато.

| Режим отказа | Симптом в продакшене | Архитектурная защита |
|---|---|---|
| **Stale / conflicting facts** | Советует пиццу пользователю с аллергией; ссылается на старый API | Битемпоральный граф (`valid_from/valid_to`), Mem0 `UPDATE/DELETE` |
| **Memory poisoning** | Повторяющееся опасное поведение по скрытому триггеру | `trust_level` + карантин для `tool_output`, раздельные сторы для данных и инструкций, сканер инъекций |
| **Privacy leakage** | Раскрывает личный контекст не тому получателю (коллеге, менеджеру) | Скоупинг по `audience`/`channel`, политика минимальных привилегий на retrieval, PII-редакция |
| **Incomplete RTBF** | После удаления аккаунта факт всплывает в саммари или графе | Lineage-индексы (`source_episode_id`), каскадное удаление по всем тирам + пересборка derived views |
| **Over-personalization** | Вставляет личные факты в нерелевантные вопросы | Порог `min_relevance`, reranker + явная инструкция «используй память, только если она прямо нужна», opt-out пользователя |

> [!NOTE]
> **Практическое правило выбора стека.** Не начинайте со сложного автономного агента, который сам управляет десятком инструментов памяти. В 80% B2B- и SaaS-продуктов оптимальная стартовая точка — **PostgreSQL + `pgvector` + FTS (BM25)** с разделёнными таблицами `episodes` (append-only, с TTL), `facts` (с `valid_from/valid_to` и `user_id`), и **файловым реестром `SKILL.md`** для процедур. Переходите к битемпоральным графам (Graphiti) и фоновому sleep-time compute, когда eval на реальных траекториях покажет, что узкое место — именно многоходовые временные конфликты, а не качество ретривала или промпта.

---

## Ключевые выводы (Cheat Sheet)

- **LLM — stateless-функция:** память проектируется как многоуровневая система хранения (контекстное окно = L1/VRAM, event log = WAL, факты/граф = master DB, навыки = runbooks), а не как одна векторная коллекция.
- **Разделяйте четыре типа памяти (CoALA):** *Working*, *Episodic*, *Semantic* и *Procedural* имеют разные TTL, способы извлечения и контракты мутаций — смешение ломает и стоимость, и консистентность.
- **Выбирайте паттерн под нагрузку:** `SKILL.md`/AWM — для повторяющихся операций; MemGPT-paging — для длинных сессий в ограниченном окне; Reflection — для обучения на ошибках; Mem0/Graphiti/Sleep-time Compute — для эволюционирующих фактов и экономии test-time compute.
- **Храните время по двум осям:** битемпоральная модель (*valid time* vs *transaction time*) — единственный чистый способ отвечать на запросы «что верно сейчас?» и «что мы знали тогда?» без перезаписи истории.
- **Высокий recall ≠ правильный ответ:** LoCoMo и MemoryArena показывают, что даже при доставке нужных фрагментов агенты часто ошибаются в их применении — всегда измеряйте end-to-end task success, а не только `R@k`.
- **Память — новая поверхность атаки и compliance-рисков:** обязательно маркируйте `trust_level` (запрет промоции сырого `tool_output` в инструкции), задавайте `min_relevance` против over-personalization и проектируйте каскадное удаление (GDPR Art. 17) до первого релиза.

---

## Первоисточники и что почитать дальше

- [CoALA: Cognitive Architectures for Language Agents (Sumers et al., TMLR 2024)](https://arxiv.org/abs/2309.02427) — базовая таксономия памяти и внутреннего пространства действий агентов.
- [MemGPT: Towards LLMs as Operating Systems (Packer et al., 2023/2024)](https://arxiv.org/abs/2310.08560) — иерархическая память, virtual context management и paging через tool calls.
- [Generative Agents: Interactive Simulacra of Human Behavior (Park et al., UIST 2023)](https://arxiv.org/abs/2304.03442) — Memory Stream, формула recency/importance/relevance и рефлексия.
- [Voyager: An Open-Ended Embodied Agent with Large Language Models (Wang et al., 2023)](https://arxiv.org/abs/2305.16291) — исполняемая композиционная библиотека навыков.
- [Agent Workflow Memory — AWM (Wang et al., 2024)](https://arxiv.org/abs/2409.07429) — индукция переиспользуемых workflows в offline- и online-режимах.
- [Reflexion: Language Agents with Verbal Reinforcement Learning (Shinn et al., 2023)](https://arxiv.org/abs/2303.11366) — вербальная рефлексия в эпизодическом буфере.
- [Mem0: Building Production-Ready AI Agents with Scalable Long-Term Memory (Chhikara et al., 2025)](https://arxiv.org/abs/2504.19413) — двухфазный конвейер экстракции и разрешения конфликтов (`ADD/UPDATE/DELETE/NOOP`).
- [Zep: A Temporal Knowledge Graph Architecture for Agent Memory (Rasmussen et al., 2025)](https://arxiv.org/abs/2501.13956) — битемпоральный граф знаний Graphiti для памяти агентов.
- [Sleep-time Compute: Beyond Inference Scaling at Test-time (Lin et al., 2025)](https://arxiv.org/abs/2504.13171) — фоновая консолидация контекста ($c \to c'$) в периоды простоя.
- [A-MEM: Agentic Memory for LLM Agents (Xu et al., NeurIPS 2025)](https://arxiv.org/abs/2502.12110) — динамическая линковка и эволюция заметок в стиле Zettelkasten.
- [MemoryOS of AI Agent (Kang et al., 2025)](https://arxiv.org/abs/2506.06326) — трёхуровневая модель STM / MTM / LPM.
- [LoCoMo (Maharana et al., ACL 2024)](https://aclanthology.org/2024.acl-long.747/), [PersonaMem (Jiang et al., 2025)](https://arxiv.org/abs/2504.14225), [LongMemEval (Wu et al., ICLR 2025)](https://arxiv.org/abs/2410.10813), [LongMemEval-v2 (Wu et al., 2026)](https://arxiv.org/abs/2605.12493), [MemoryArena (He et al., 2026)](https://arxiv.org/abs/2602.16313) — ключевые бенчмарки памяти агентов.
- [AgentPoison (Chen et al., 2024)](https://arxiv.org/abs/2407.12784) — атаки отравления памяти/RAG.
- [PrivacyLens (Shao et al., 2024)](https://arxiv.org/abs/2409.00138) — оценка контекстной приватности LLM-агентов в действии.
