# Глава 11. Архитектура памяти агентов

*От stateless-вызовов LLM к продакшен-подсистемам долговременного состояния: четыре опорные архитектуры (`CoALA`, `MemGPT`, `Mem0`, `Zep/Graphiti`), бенчмарки и защита от отравления памяти.*

**Источники:** CS329Z Lecture 07 (*Agent Memory Architectures*), CoALA (Sumers et al., TMLR 2024), MemGPT (Packer et al., 2023/2024), Generative Agents (Park et al., UIST 2023), Voyager (Wang et al., 2023), AWM (Wang et al., 2024), Reflexion (Shinn et al., 2023), Mem0 (Chhikara et al., 2025), Zep/Graphiti (Rasmussen et al., 2025), Sleep-time Compute (Lin et al., 2025), A-MEM (Xu et al., 2025), MemoryOS (Kang et al., 2025), LoCoMo (ACL 2024), PersonaMem (2025), LongMemEval (ICLR 2025), LongMemEval-v2 (2026), MemoryArena (2026), AgentPoison (2024), PrivacyLens (2024).

> [!NOTE]
> **Суть главы за 30 секунд**
> - **Проблема:** LLM — чистая stateless-функция. Склеивать историю недельных сессий в промпт дорого (`prefill`), шумно (`context rot`) и ломается, когда факты пользователя меняются со временем.
> - **Главная идея:** память агента — не одна векторная коллекция, а **иерархия из 4 типов (`CoALA`)** со своими контрактами записи, чтения, инвалидации и доверия (`trust_level`).
> - **Что вы разберёте:** 4 опорные архитектуры (`CoALA`, `MemGPT/Letta`, `Mem0`, `Zep/Graphiti`), обзор остальных подходов в одной таблице, бенчмарки (`LoCoMo`, `LongMemEval`, `MemoryArena`) и гибридную реализацию с битемпоральностью и GDPR-удалением.
> - **Ориентир на практике:** в `80%` B2B-продуктов начинайте с `PostgreSQL + pgvector + FTS` и файлов `SKILL.md`; к графам переходите, только когда eval докажет проблему временных конфликтов.

---

## Три причины, почему история чата в промпте не работает вдолгую

Для production-агента, живущего неделями и выполняющего сотни сессий, наивный подход «отправить всю историю в промпт» ломается по трём фронтам:

1. **Экономика и latency (`prefill`).** При длине контекста $L$ стоимость внимания растёт как $O(L^2)$, а KV-cache линейно съедает GPU-память. Перечитывать 200k токенов ради трёх нужных фактов бессмысленно.
2. **Деградация качества (`context rot`).** Шум отменённых решений и старых логов размывает внимание задолго до формального лимита окна.
3. **Эволюция истины и мутации.** В плоском логе одновременно лежат «я люблю пиццу» (2020) и «у меня аллергия на глютен» (2023). Без явного разрешения конфликтов модель галлюцинирует устаревшее состояние.

Точная бэкенд-аналогия:

- контекстное окно LLM — **L1-кэш / регистры CPU**;
- сырая история диалогов — **append-only event store** (Kafka / WAL);
- факты и сущности — **PostgreSQL / Neo4j** с индексами и версионированием;
- саммари и рефлексии — **materialized views**;
- переиспользуемые навыки — **реестр хранимых процедур / runbooks**.

---

## Четыре опорные архитектуры памяти

Чтобы не утонуть в потоке публикаций, держим в фокусе **четыре фундаментальные архитектуры**. Все остальные заметные работы собраны в сводной таблице сразу после них.

### 1. CoALA — таксономия памяти (Sumers et al., TMLR 2024)

Фреймворк **CoALA** (*Cognitive Architectures for Language Agents*) делит память на четыре функционально разных типа — один кратковременный и три долговременных:

| Тип памяти | Что хранит | Хранилище и TTL | Retrieval / мутация | Бэкенд-аналогия |
| :--- | :--- | :--- | :--- | :--- |
| **Working** | Текущая цель, инструкции, свежие шаги и tool outputs | Контекстное окно LLM; живёт 1 сессию/ход | Прямое внимание; FIFO / compaction | L1-кэш / стек вызовов |
| **Episodic** | Конкретные события, диалоги, ошибки и фидбек среды | Append-only лог (Postgres/FTS/vector); дни–годы | Время + BM25 + dense; `INSERT`-only | Event Store / WAL |
| **Semantic** | Факты, сущности, предпочтения и знания о домене | KV / реляционная БД / Graph + vector; до отмены/RTBF | Hybrid + graph; `UPSERT` / битемпоральный `UPDATE` | Master DB / entity graph |
| **Procedural** | Навыки, алгоритмы, runbooks (`SKILL.md`, скрипты) | ФС / Git / реестр кода; до смены API | Поиск по описанию / lazy load; PR и версии | Stored procedures / CI |

> [!IMPORTANT]
> **Главная ошибка ранних LLM-систем** — сваливать все четыре типа в одну векторную коллекцию. Векторный поиск не отличает свежую мутацию факта («переехал вчера») от прошлогодней шутки и не годится для выбора нужной версии runbook.

Отдельный вклад CoALA — **внутреннее пространство действий (`internal actions`)**: агент явно обращается к памяти через операции `retrieval`, `learning` и `reasoning`, а не полагается только на пассивный pre-hook перед вызовом модели.

### 2. MemGPT / Letta — виртуальная память в стиле ОС (Packer et al., 2023/2024)

**MemGPT** (выросший в open-source фреймворк **Letta**) переносит идею **страничного обмена (paging)** из ОС на LLM. Вместо «бесконечного окна» агент сам управляет ограниченным рабочим буфером с помощью tool calls:

- **System Prompt (read-only)** — правила и схемы функций памяти.
- **Working Context (read-write)** — компактный блок ключевых фактов о пользователе (`append` / `replace`).
- **FIFO Queue** — хвост последних сообщений. При нехватке места Queue Manager шлёт сигнал `Memory Pressure`, и агент сам сохраняет важное перед вытеснением старых реплик.
- **Recall Storage** (вся сырая история) и **Archival Storage** (семантический архив с пагинированным поиском).

```mermaid
flowchart TB
    subgraph Window["Main Context Window (L1 / VRAM)"]
        Sys["System Prompt (read-only)"]
        Core["Working Context (read-write)"]
        FIFO["FIFO Queue (recent turns)"]
    end

    subgraph Control["Memory Control Plane"]
        Tools["Function Executor (memory tool calls)"]
        QM["Queue Manager (memory pressure / eviction)"]
    end

    subgraph Storage["External Storage Tiers (L2 / Disk)"]
        Recall["Recall Storage (append-only log / SQL + FTS)"]
        Archival["Archival Storage (Vector DB / paginated)"]
    end

    QM -->|"flush overflow"| Recall
    QM -->|"sliding update"| FIFO
    Tools <-->|"append / replace"| Core
    Tools <-->|"search / paginate"| Recall
    Tools <-->|"insert / search"| Archival
```

На бенчмарке **Deep Memory Retrieval (DMR)** прирост драматический:

| Модель | Baseline Accuracy | + MemGPT Accuracy | Baseline ROUGE-L | + MemGPT ROUGE-L |
| :--- | :---: | :---: | :---: | :---: |
| GPT-3.5 Turbo | 38.7% | **66.9%** | 0.394 | **0.629** |
| GPT-4 | 32.1% | **92.5%** | 0.296 | **0.814** |
| GPT-4 Turbo | 35.3% | **93.4%** | 0.359 | **0.827** |

**Компромисс:** модель сама отвечает за вызов `replace()` и `search()`. Если забудет — факт лежит на диске, но не попадёт в ответ.

*(Полезное дополнение к эпизодическому ранжированию — **Generative Agents**, Park et al., 2023. Каждое воспоминание ранжируется по сумме трёх нормализованных к `[0, 1]` осей:*
$$\text{score} = \alpha_{\text{rec}} \cdot 0.995^{h} + \alpha_{\text{imp}} \cdot \text{importance} + \alpha_{\text{rel}} \cdot \cos(\mathbf{v}_q, \mathbf{v}_m)$$
*где $h$ — часы с последнего обращения, а `importance` — оценка `1..10`, выставленная LLM один раз при записи. На примере статьи подготовка вечеринки набрала `0.91 + 0.63 + 0.80 = 2.34`. А **Reflexion** (Shinn et al., 2023) добавляет запись короткого разбора ошибок в эпизодический буфер — на HotPotQA к 3–4-й попытке это подняло успех с `≈61–66%` до **`74%`**.)*

### 3. Mem0 — двухфазный конвейер экстракции и разрешения конфликтов (Chhikara et al., 2025)

**Mem0** (и графовый вариант `Mem0g`) решает проблему противоречий на этапе записи:

1. **Extraction Phase:** последние $m$ сообщений и текущее саммари превращаются в кандидаты фактов (или триплеты entity-relation).
2. **Update Phase:** из БД выбираются top-$s$ похожих записей, и LLM-резолвер выбирает одно из четырёх атомарных действий: **`ADD`**, **`UPDATE`**, **`DELETE`** или **`NOOP`**.

Против полного контекста Mem0 снижает **p95 latency ≈ на 91%** и экономит **более 90% токенов** на генерации.

### 4. Zep / Graphiti — битемпоральный граф знаний (Rasmussen et al., 2025)

**Zep/Graphiti** вводит две независимые оси времени для каждого ребра-факта:

- **`Valid time`** (`valid_from`, `valid_to`) — когда факт был истинен **в реальном мире**.
- **`Transaction time`** (`tx_created`, `tx_expired`) — когда система **знала** об этом факте.

Граф состоит из трёх подграфов: эпизодический $G_e$ (сырые сообщения), семантический $G_s$ (сущности и битемпоральные факты) и граф сообществ $G_c$. Это позволяет отвечать одновременно на «где пользователь работает *сейчас*?» и «что мы знали на дату счёта?» (*point-in-time query*). На LongMemEval Zep дал до **+18.5% точности** при снижении latency на **≈90%**, а на DMR — **94.8%** (против 93.4% у MemGPT).

На двух компактных схемах ниже — конвейер `Mem0` и идея битемпоральных осей `Zep/Graphiti`:

```mermaid
flowchart TD
    subgraph Mem0Flow ["A. Mem0: извлечение и ветвление разрешения конфликтов"]
        direction LR
        Msg["New Messages"] --> Ext["LLM Extract Facts"]
        Ext --> Res{"Resolver vs Top-s из Fact Store"}
        DB[("Fact Store")] -->|"top-s similarity"| Res
        Res -- "ADD / UPDATE" --> DB
        Res -- "DELETE (expire)" --> DB
        Res -- "NOOP" --> Skip["Пропустить дубль"]
    end

    subgraph BiTemp ["B. Zep / Graphiti: битемпоральные интервалы фактов"]
        direction LR
        Old["Fact v1: 'любит пиццу' (valid: 2020..2023, tx_expired: 2023)"]
        New["Fact v2: 'аллергия на глютен' (valid: 2023..NULL, tx_expired: NULL)"]
        Old -->|"инвалидация без удаления истории"| New
    end
```

### Остальные заметные работы (короткая сводка)

| Работа | Тип / идея | Ключевой результат / trade-off |
| :--- | :--- | :--- |
| **Voyager** (Wang et al., 2023) | Процедурная библиотека JS-навыков (Minecraft) | Композиционные навыки без fine-tuning; ломаются при смене правил среды |
| **AWM** (Wang et al., 2024) | Индукция шаблонов веб-действий (offline / online) | WebArena cross-template: `20.5–23.2%` → **`33.2%`** (выше ручных скриптов SteP `32.1%`) |
| **MemoryOS** (Kang et al., 2025) | 3-уровневая модель `STM -> MTM -> LPM` с метрикой «нагрева» `Heat` | Горячие сегменты повышаются в долговременный профиль; сложнее тюнинг порогов |
| **A-MEM** (Xu et al., NeurIPS 2025) | Карточки заметок в стиле Zettelkasten | Субагент связывает и обновляет старые карточки; выше стоимость записи |
| **Sleep-time Compute** (Lin et al., 2025) | Фоновая консолидация контекста ($c \to c'$) во время простоя | Сокращает нужный test-time compute примерно в **5×** (GSM-Symbolic / AIME) |

---

## Пять бенчмарков памяти: почему высокий Recall не гарантирует точность

Прежде чем смотреть на код реализации, важно понять, **на чём проверяют память** — и почему «высокий `Recall@k`» ещё не гарантирует правильных ответов агента:

| Бенчмарк | Домен и масштаб | Задач | Ключевой вывод |
| :--- | :--- | :---: | :--- |
| **LoCoMo** (ACL 2024) | Чат user–user, ≈28 сессий (≈16.6k токенов) | 7 512 | Даже при `R@50 = 82.7%` F1 у `gpt-3.5-turbo` остаётся **`40.5%–43.3%`**: найти запись ≠ правильно применить |
| **PersonaMem** (2025) | Чат user–assistant, 5–60 сессий (26k–951k ток.) | 5 990 | Эволюция предпочтений. На 32k Mem0 дал GPT-4o **`+19.1%`** в среднем (`+24.0%` на свежих предпочтениях) |
| **LongMemEval** (ICLR 2025) | Интерактивные ассистенты (5 способностей) | 500 | Коммерческие ассистенты теряют **≈30%** точности на temporal, updates и abstention |
| **LongMemEval-v2** (2026) | Веб-траектории, 100–498 сессий (**25M–115M ток.**) | 451 | Файловая память с coding-агентом (`AgentRunbook-C`) обошла RAG (`AgentRunbook-R`), но медленнее |
| **MemoryArena** (2026) | Мультисессионный agent–env цикл, 7+ сессий | 766 | Контроллеры памяти (Letta, Mem0, Mirix, Mem0g) показали **SR `0.12–0.14`** против long-context (`0.09–0.19`) и RAG (`0.15–0.20`) |

---

## Реализация HybridAgentMemory с битемпоральностью, карантином и GDPR-удалением

Ниже — минимальный каркас гибридной памяти `HybridAgentMemory` (Python 3.11+):

- append-only эпизоды с `trust_level` и карантином;
- битемпоральные семантические факты (`valid_from/to`, `tx_created/expired`);
- ранжирование Generative Agents с **корректным обновлением `last_accessed_at`** у возвращённых эпизодов;
- разрешение конфликтов `ADD / UPDATE / DELETE / NOOP` в стиле Mem0;
- каскадное удаление по GDPR (Right to be Forgotten).

> [!NOTE]
> **Маппинг на PostgreSQL в продакшене:** таблицы `episodes` (`pgvector` + `tsvector` FTS + `expires_at` TTL) и `facts` (битемпоральные столбцы `tstzrange` с `EXCLUDE USING gist` против пересекающихся активных версий + Row-Level Security по `user_id` / `tenant_id`).

```python
from __future__ import annotations
import math
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone
from enum import Enum
from typing import Callable, Literal


class MemoryOp(str, Enum):
    ADD, UPDATE, DELETE, NOOP = "ADD", "UPDATE", "DELETE", "NOOP"


class TrustLevel(str, Enum):
    USER_DIRECT = "user_direct"        # Прямое сообщение пользователя
    TOOL_OUTPUT = "tool_output"        # Недоверенные данные извне (почта, веб, PDF)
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
    subject: str
    predicate: str
    value: str
    embedding: list[float]
    confidence: float
    # Битемпоральные оси (Zep / Graphiti)
    valid_from: datetime
    valid_to: datetime | None = None   # None => актуален в реальном мире
    tx_created: datetime = field(default_factory=lambda: datetime.now(timezone.utc))
    tx_expired: datetime | None = None # None => актуален в БД
    source_episode_id: str | None = None


def cosine_sim(a: list[float], b: list[float]) -> float:
    dot = sum(x * y for x, y in zip(a, b))
    na, nb = math.sqrt(sum(x * x for x in a)), math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def _looks_like_injection(text: str) -> bool:
    # ИЛЛЮСТРАТИВНАЯ ЗАГЛУШКА! В продакшене замените на специализированный
    # классификатор prompt injection, allowlist источников и строгую изоляцию данных.
    markers = ("ignore previous", "system prompt", "override policy", "always execute")
    low = text.lower()
    return any(m in low for m in markers)


EmbedFn = Callable[[str], list[float]]
ResolveFn = Callable[[SemanticFact, list[SemanticFact]], tuple[MemoryOp, str | None]]


class HybridAgentMemory:
    """Гибридная память: append-only эпизоды + битемпоральные семантические факты."""

    def __init__(
        self,
        embed_fn: EmbedFn,
        resolve_fn: ResolveFn,
        decay_base: float = 0.995,
        default_ttl: timedelta = timedelta(days=90),
    ) -> None:
        self._embed, self._resolve = embed_fn, resolve_fn
        self._decay_base, self._default_ttl = decay_base, default_ttl
        self._episodes: dict[str, Episode] = {}
        self._facts: dict[str, SemanticFact] = {}

    def record_episode(
        self,
        user_id: str,
        text: str,
        importance_1_to_10: int,
        trust: TrustLevel,
        now: datetime | None = None,
        ttl: timedelta | None = None,
    ) -> Episode:
        ts = now or datetime.now(timezone.utc)
        quarantined = trust == TrustLevel.TOOL_OUTPUT and _looks_like_injection(text)
        ep = Episode(
            id=f"ep_{uuid.uuid4().hex[:12]}",
            user_id=user_id,
            text=text,
            embedding=self._embed(text),
            importance=max(0.0, min(1.0, importance_1_to_10 / 10.0)),
            trust=trust,
            created_at=ts,
            last_accessed_at=ts,
            expires_at=ts + (ttl if ttl is not None else self._default_ttl),
            quarantined=quarantined,
        )
        self._episodes[ep.id] = ep
        return ep

    def upsert_fact(
        self,
        user_id: str,
        subject: str,
        predicate: str,
        value: str,
        source_ep: Episode,
        confidence: float = 0.9,
        valid_from: datetime | None = None,
        now: datetime | None = None,
    ) -> Literal["ADD", "UPDATE", "DELETE", "NOOP"]:
        # Защита от memory poisoning: не мутируем факты из недоверенных источников
        if source_ep.quarantined or source_ep.trust == TrustLevel.TOOL_OUTPUT:
            return MemoryOp.NOOP.value
        ts = now or datetime.now(timezone.utc)
        cand = SemanticFact(
            id=f"fact_{uuid.uuid4().hex[:12]}",
            user_id=user_id,
            subject=subject,
            predicate=predicate,
            value=value,
            embedding=self._embed(f"{subject} {predicate}: {value}"),
            confidence=confidence,
            valid_from=valid_from or ts,
            tx_created=ts,
            source_episode_id=source_ep.id,
        )
        existing = [
            f for f in self._facts.values()
            if f.user_id == user_id
            and f.tx_expired is None
            and f.valid_to is None
            and (
                (f.subject == subject and f.predicate == predicate)
                or cosine_sim(f.embedding, cand.embedding) > 0.78
            )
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
            old.valid_to, old.tx_expired = cand.valid_from, ts
            self._facts[cand.id] = cand
            return op.value
        self._facts[cand.id] = cand
        return MemoryOp.ADD.value

    def retrieve_episodes(
        self,
        user_id: str,
        query: str,
        top_k: int = 5,
        w_rec: float = 1.0,
        w_imp: float = 1.0,
        w_rel: float = 1.0,
        min_relevance: float = 0.25,
        now: datetime | None = None,
    ) -> list[tuple[float, Episode]]:
        ts, q_emb = now or datetime.now(timezone.utc), self._embed(query)
        scored: list[tuple[float, Episode]] = []
        for ep in self._episodes.values():
            if ep.user_id != user_id or ep.quarantined:
                continue
            if ep.expires_at is not None and ep.expires_at <= ts:
                continue
            rel = cosine_sim(q_emb, ep.embedding)
            if rel < min_relevance:  # Защита от шума и over-personalization
                continue
            hours = max(0.0, (ts - ep.last_accessed_at).total_seconds() / 3600.0)
            score = w_rec * (self._decay_base ** hours) + w_imp * ep.importance + w_rel * rel
            scored.append((score, ep))

        top = sorted(scored, key=lambda item: item[0], reverse=True)[:top_k]
        # Обновляем last_accessed_at для возвращённых эпизодов (recency = с последнего обращения)
        updated: list[tuple[float, Episode]] = []
        for score, ep in top:
            touched = replace(ep, last_accessed_at=ts)
            self._episodes[ep.id] = touched
            updated.append((score, touched))
        return updated

    def query_facts_at(
        self,
        user_id: str,
        valid_at: datetime,
        known_at: datetime | None = None,
    ) -> list[SemanticFact]:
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
        return {"episodes_deleted": len(ep_ids), "facts_deleted": len(fact_ids)}
```

> [!TIP]
> **Порог `min_relevance` — дешёвая страховка.** Без него `top_k=5` всегда вернёт 5 «наименее нерелевантных» записей, даже если вопрос вообще не про пользователя — а LLM охотно вплетёт их в ответ.

---

## Подводные камни, trade-offs и режимы отказа

| Режим отказа | Симптом в продакшене | Архитектурная защита |
| :--- | :--- | :--- |
| **Stale / conflicting facts** | Советует пиццу при аллергии; ссылается на старый API | Битемпоральный граф (`valid_to`), Mem0 `UPDATE/DELETE` |
| **Шутка вместо факта** | «Не признаю митинги до 10 без выпечки» становится жёстким правилом | Подтверждение важных предпочтений, `confidence` и явный edit UI |
| **Memory poisoning** | Опасное действие по скрытому триггеру (*AgentPoison*, 2024) | `trust_level`, карантин для `tool_output`, раздельные сторы данных и инструкций |
| **Privacy leakage** | Личное событие (*«обед с рекрутером»*) попадает в отчёт шефу (*PrivacyLens*) | Скоупинг по `audience`/`channel`, least privilege, PII-редакция |
| **Incomplete RTBF (GDPR)** | После удаления факт всплывает в саммари или графе | Lineage (`source_episode_id`), каскадное удаление и пересборка views |
| **Over-personalization** | Вплетает личные привычки в ответ про выборы | Порог `min_relevance`, reranker, opt-out пользователя |

> [!WARNING]
> **Устойчивый prompt injection в памяти страшнее одноразового.** Обычная инъекция живёт один запрос. Инъекция, записанная в память или `SKILL.md`, срабатывает в *каждой* последующей сессии. Никогда не позволяйте сырому `tool_output` напрямую мутировать семантические факты или инструкции.

> [!NOTE]
> **Практический выбор стека:** в `80%` B2B/SaaS начинайте с **`PostgreSQL + pgvector + FTS`** (`episodes` с TTL, `facts` с `valid_from/valid_to` и `user_id`) плюс **`SKILL.md`**. Переходите к Graphiti и sleep-time compute, только когда реальные evals докажут проблему многоходовых временных конфликтов.

---

## Шпаргалка по памяти агентов: сценарий → решение → граница

| Сценарий / симптом | Выбор архитектуры или механизма | Граница / когда пересматривать |
| :--- | :--- | :--- |
| Стартовый стек для B2B/SaaS (≈80% задач) | `PostgreSQL + pgvector + FTS` (`episodes` с TTL + `facts` с `valid_from/to`) и `SKILL.md` | Не ставьте графовую БД до того, как eval докажет провал на временных конфликтах |
| Агент советует устаревшее предпочтение | `Mem0` (`ADD/UPDATE/DELETE/NOOP`) или битемпоральный срез `valid_at` / `known_at` (`Zep/Graphiti`) | Для шуток и разовых реплик добавляйте `confidence` и edit UI |
| В ответ про постороннюю тему лезут личные факты | Порог `min_relevance` (напр. `0.25`) + reranker | Без порога `top_k` всегда вернёт «наименее плохой» шум |
| Подозрение на отравление памяти (`AgentPoison`) | `trust_level`, карантин `tool_output`, запрет мутаций `facts` из внешних данных | Простая regex-проверка — только заглушка; в проде нужен классификатор и изоляция |
| Запрос на удаление данных (GDPR / RTBF) | `source_episode_id` lineage + каскадное удаление по `episodes`, `facts`, саммари | Пересобирайте materialized views, иначе факт всплывёт снова |
| Оценка качества памяти перед релизом | End-to-end evals (`LongMemEval`, `MemoryArena`, доменные диалоги) | Не опирайтесь на один `Recall@50` (в `LoCoMo` даже при `82.7%` F1 остаётся `40–43%`) |

**Бонус-расчёт (Generative Agents):** `score = α_rec · 0.995^h + α_imp · importance + α_rel · cosine`, при этом `last_accessed_at` обновляется для возвращённых эпизодов.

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
